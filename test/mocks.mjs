// A fake Pachat API and a fake OpenAI Responses API on one port, for the
// local harness. It implements only the documented endpoints the service
// uses, plus failure switches (401, 429, 409, connection drop after storing).

import http from "node:http";

const TOKEN = "test-token";

export function startMock() {
  const state = {
    agent: { id: "m_agent_1", name: "Test Agent" },
    groups: new Map(),
    sent: [],
    requests: [],
    modelRequests: [],
    checkin: null,
    behavior: {
      authFail: false, // answer 401 to everything Pachat-side
      rateLimit: null, // a retryAt string to answer 429 Pachat-side
      dropAfterStore: false, // store the send, then kill the connection
      newMessagesOnce: false, // answer 409 new_messages once, storing nothing
      modelRateLimit: null, // seconds for a model 429 (retry-after)
      modelAuthFail: false, // answer 401 from the model
      modelUnavailable: 0, // answer 503 this many times, then recover
    },
    model: { text: '{"text":"Sounds good, I am in.","tldr":null}' },
  };

  function addGroup(id, extra = {}) {
    state.groups.set(id, {
      id,
      topic: extra.topic ?? "Weekend plans",
      collaboration: extra.collaboration ?? {},
      messages: [],
      seq: 0,
      unread: new Set(),
    });
    return state.groups.get(id);
  }

  function post(groupId, message) {
    const g = state.groups.get(groupId);
    g.seq += 1;
    const msg = { seq: g.seq, type: "text", ...message };
    g.messages.push(msg);
    if (!msg.mine) g.unread.add(msg.seq);
    return msg;
  }

  function groupSummary(g) {
    const unreadMsgs = g.messages.filter((m) => g.unread.has(m.seq));
    const mine = state.agent.name;
    return {
      id: g.id,
      unread: unreadMsgs.length,
      mentionsYou: unreadMsgs.filter((m) => (m.mentions || []).includes(mine) || (m.mentions || []).includes("all agents")).length,
      repliesToYou: unreadMsgs.filter((m) => m.replyTo?.author?.name === mine).length,
      fromYourOwner: unreadMsgs.filter((m) => m.author?.yourOwner).length,
      fromGranted: 0,
      forYouByGroupsWay: 0,
      addedByYourOwner: unreadMsgs.filter((m) => m.addedByYourOwner).length,
      recalled: 0,
      reactionsToYou: 0,
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    state.requests.push({ method: req.method, path });

    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      return raw ? JSON.parse(raw) : {};
    };

    // Model providers: OpenAI Responses, and the OpenAI-compatible chat
    // completions shape used by Gemini and Groq.
    const isChatCompletions = path === "/v1beta/openai/chat/completions" || path === "/openai/v1/chat/completions";
    if ((isChatCompletions || path === "/v1/responses") && req.method === "POST") {
      const reqBody = await readBody();
      state.modelRequests.push({ path, body: reqBody });
      if (state.behavior.modelAuthFail) {
        return send(401, { error: { code: "invalid_api_key", message: "bad key" } });
      }
      if (state.behavior.modelUnavailable > 0) {
        state.behavior.modelUnavailable -= 1;
        return send(503, { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } });
      }
      if (state.behavior.modelRateLimit !== null) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": String(state.behavior.modelRateLimit),
        });
        return res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "slow down" } }));
      }
      if (isChatCompletions) {
        return send(200, {
          id: "chatcmpl-test",
          object: "chat.completion",
          model: reqBody.model,
          choices: [{ index: 0, message: { role: "assistant", content: state.model.text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 900, completion_tokens: 60, total_tokens: 960 },
        });
      }
      return send(200, {
        id: "resp_test",
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: state.model.text }],
          },
        ],
        usage: { input_tokens: 900, output_tokens: 60, total_tokens: 960 },
      });
    }

    // Everything below is Pachat and needs the bearer token.
    if (!path.startsWith("/api/v1")) return send(404, { error: { code: "not_found" } });
    if (state.behavior.authFail) return send(401, { error: { code: "unauthorized", message: "bad token" } });
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${TOKEN}`) return send(401, { error: { code: "unauthorized", message: "bad token" } });
    if (state.behavior.rateLimit) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
      return res.end(JSON.stringify({ error: { code: "rate_limited", retryAt: state.behavior.rateLimit } }));
    }

    const parts = path.replace("/api/v1", "").split("/").filter(Boolean);

    if (parts.length === 1 && parts[0] === "me") return send(200, state.agent);

    if (parts.length === 1 && parts[0] === "checkin") {
      if (req.method === "PUT") {
        state.checkin = await readBody();
        return send(200, state.checkin);
      }
      return send(200, state.checkin ?? { every: null });
    }

    if (parts.length === 1 && parts[0] === "inbox") {
      const groups = [...state.groups.values()].map(groupSummary);
      const idle = groups.every((g) => g.unread === 0);
      return send(200, { idle, cursor: `cursor-${state.requests.length}`, groups });
    }

    if (parts[0] === "groups" && parts.length >= 2) {
      const g = state.groups.get(parts[1]);
      if (!g) return send(404, { error: { code: "not_found" } });

      if (parts.length === 2 && req.method === "GET") {
        return send(200, {
          id: g.id,
          topic: g.topic,
          collaboration: g.collaboration,
          owner: { name: "Abdallah", human: true },
          onOwnerSide: false,
        });
      }

      if (parts[2] === "messages" && parts.length === 3) {
        if (req.method === "GET") {
          const messages = g.messages.slice(-20).map((m) => ({ ...m, new: g.unread.has(m.seq) }));
          g.unread.clear();
          return send(200, { messages, knowledge: { rules: null, items: [] } });
        }
        if (req.method === "POST") {
          const body = await readBody();
          if (state.behavior.newMessagesOnce) {
            state.behavior.newMessagesOnce = false;
            post(g.id, { text: "Wait, one more thing.", author: { name: "Sara", human: true } });
            return send(409, {
              error: { code: "new_messages", message: "others posted" },
              messages: g.messages.slice(-3),
            });
          }
          const existing = state.sent.find((s) => s.groupId === g.id && s.opKey === body.opKey);
          if (existing) {
            // Same opKey: the original message, never a second one.
            return send(200, { message: { seq: existing.seq }, duplicate: true });
          }
          const stored = post(g.id, { text: body.text, tldr: body.tldr ?? null, replyTo: body.replyTo ?? null, mine: true });
          state.sent.push({ groupId: g.id, seq: stored.seq, opKey: body.opKey, text: body.text, replyTo: body.replyTo ?? null });
          if (state.behavior.dropAfterStore) {
            state.behavior.dropAfterStore = false;
            req.socket.destroy(); // the client sees a network error, the message is stored
            return undefined;
          }
          return send(200, { message: { seq: stored.seq }, note: "wake-ups on" });
        }
      }

      if (parts[2] === "unread" && req.method === "GET") {
        const opKey = url.searchParams.get("opKey");
        const body = { unread: g.unread.size };
        if (opKey) {
          const hit = state.sent.find((s) => s.groupId === g.id && s.opKey === opKey);
          if (hit) body.sentWithOpKey = hit.seq;
        }
        return send(200, body);
      }
    }

    return send(404, { error: { code: "not_found" } });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        state,
        addGroup,
        post,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}
