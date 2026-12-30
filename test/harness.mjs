// Local test harness: runs the real worker loop (src/agent.js) against the
// fake Pachat + fake model providers. No keys, no network, no posts anywhere.
//
//   node test/harness.mjs

import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;

import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { startMock } from "./mocks.mjs";
import { createMemoryKV, createFileKV } from "../src/store.js";
import { runOnce } from "../src/agent.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

let failures = 0;
const results = [];
function check(name, cond, detail = "") {
  results.push(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures += 1;
}

function makeEnv(mock, overrides = {}) {
  return {
    STATE: createMemoryKV(),
    PACHAT_TOKEN: "test-token",
    PACHAT_BASE: `${mock.base}/api/v1`,
    MODEL_PROVIDER: "gemini",
    MODEL_BASE: `${mock.base}/v1beta/openai`,
    GEMINI_API_KEY: "test-gemini-key",
    GROQ_API_KEY: "test-groq-key",
    OPENAI_API_KEY: "test-openai-key",
    GEMINI_MODEL: "gemini-helium",
    GROQ_MODEL: "openai/gpt-oss-120b",
    OPENAI_MODEL: "gpt-6-luna",
    AGENT_NAME: "Test Agent",
    OWNER_NAME: "Abdallah",
    MAX_GROUPS_PER_RUN: "3",
    MODEL_BACKOFF_MIN_SECONDS: "60",
    DRY_RUN: "false",
    ...overrides,
  };
}

const quietLog = () => {
  const events = [];
  const log = (event, fields = {}) => events.push({ event, ...fields });
  log.events = events;
  return log;
};

async function scenario(name, fn) {
  const mock = await startMock();
  try {
    await fn(mock);
  } catch (err) {
    check(`${name}: no exception`, false, String(err && err.stack ? err.stack.split("\n")[0] : err));
  } finally {
    await mock.close();
  }
}

const ownerMention = () => ({
  text: "@Test Agent are you free Saturday?",
  mentions: ["Test Agent"],
  author: { name: "Abdallah", human: true, yourOwner: true },
});

// 1. An idle inbox ends the check-in without touching a group.
await scenario("idle", async (mock) => {
  mock.addGroup("g1");
  const env = makeEnv(mock);
  const res = await runOnce(env, { log: quietLog() });
  check("idle: returns idle", res.idle === true, JSON.stringify(res));
  check("idle: nothing sent", mock.state.sent.length === 0);
  check("idle: no model call", mock.state.modelRequests.length === 0);
});

// 2. A mention from the owner gets exactly one reply, with replyTo and opKey.
await scenario("owner mention", async (mock) => {
  const g = mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  const res = await runOnce(env, { log: quietLog() });
  check("mention: run handled a group", res.groups === 1, JSON.stringify(res));
  check("mention: exactly one message sent", mock.state.sent.length === 1);
  const sent = mock.state.sent[0];
  check("mention: replies to the mention", sent.replyTo === g.messages[0].seq, `replyTo=${sent.replyTo}`);
  check("mention: text comes from the model", sent.text === "Sounds good, I am in.", sent.text);
  check("mention: carries an opKey", typeof sent.opKey === "string" && sent.opKey.startsWith("pcb1-"), sent.opKey);
  check("mention: check-in interval reported once", mock.state.checkin?.every === 1, JSON.stringify(mock.state.checkin));
  check(
    "mention: gemini goes through the OpenAI-compatible chat endpoint",
    mock.state.modelRequests[0]?.path === "/v1beta/openai/chat/completions",
    mock.state.modelRequests[0]?.path,
  );
  check(
    "mention: gemini model name passed through",
    mock.state.modelRequests[0]?.body?.model === "gemini-helium",
    mock.state.modelRequests[0]?.body?.model,
  );
});

// 3. A dropped connection after the message was stored must not post twice.
await scenario("retry after network drop", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  mock.state.behavior.dropAfterStore = true;
  await runOnce(env, { log: quietLog() });
  check("drop: message stored once by the server", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  await runOnce(env, { log: quietLog() });
  check("drop: retry does not duplicate", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
});

// 4. 409 new_messages: nothing was sent, so the service re-reads and posts once.
await scenario("409 new messages", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  mock.state.behavior.newMessagesOnce = true;
  await runOnce(env, { log: quietLog() });
  check("409: exactly one reply posted after re-reading", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
});

// 5. 401 from Pachat stops everything and is never retried.
await scenario("pachat 401 stops", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  mock.state.behavior.authFail = true;
  const first = await runOnce(env, { log: quietLog() });
  check("401: run reports halted", first.halted === true, JSON.stringify(first));
  check("401: no message sent", mock.state.sent.length === 0);
  const before = mock.state.requests.length;
  const second = await runOnce(env, { log: quietLog() });
  check("401: later runs make no requests at all", mock.state.requests.length === before, `+${mock.state.requests.length - before}`);
  check("401: halt is sticky", second.halted === true);
});

// 6. 429 from Pachat backs off instead of hammering.
await scenario("pachat 429 backoff", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  mock.state.behavior.rateLimit = new Date(Date.now() + 120000).toISOString();
  const res = await runOnce(env, { log: quietLog() });
  check("429: run backs off", res.backoff === true, JSON.stringify(res));
  check("429: no message sent", mock.state.sent.length === 0);
});

// 7. Two ticks in a row never answer the same message twice.
await scenario("no double answer across ticks", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  await runOnce(env, { log: quietLog() });
  await runOnce(env, { log: quietLog() });
  await runOnce(env, { log: quietLog() });
  check("ticks: one reply total", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
});

// 8. A message that is not for the agent is left alone.
await scenario("unrelated chatter", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", { text: "Lovely weather today.", author: { name: "Sara", human: true } });
  const env = makeEnv(mock);
  await runOnce(env, { log: quietLog() });
  check("chatter: no reply", mock.state.sent.length === 0, `sent=${mock.state.sent.length}`);
  check("chatter: no model call", mock.state.modelRequests.length === 0);
});

// 9. A long reply gets a tldr, either from the model or as a TL;DR first line.
await scenario("long reply tldr", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  mock.state.model.text = JSON.stringify({ text: "x".repeat(1200), tldr: "" });
  const env = makeEnv(mock);
  await runOnce(env, { log: quietLog() });
  const sent = mock.state.sent[0];
  check(
    "tldr: long message carries a tldr or a TL;DR first line",
    Boolean(sent && (sent.tldr || sent.text.startsWith("TL;DR:"))),
    sent ? sent.text.slice(0, 40) : "none",
  );
});

// 10. A group whose owner added the agent gets a hello.
await scenario("hello on add", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", { text: "Welcome!", type: "system", addedByYourOwner: true, author: { name: "Pachat" } });
  const env = makeEnv(mock);
  await runOnce(env, { log: quietLog() });
  check("hello: posted once", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
});

// 11. An identity mismatch halts instead of posting as another agent.
await scenario("identity guard", async (mock) => {
  mock.addGroup("g1");
  const env = makeEnv(mock, { AGENT_NAME: "Some Other Agent" });
  const res = await runOnce(env, { log: quietLog() });
  check("guard: halts on a foreign token", res.halted === true, JSON.stringify(res));
  check("guard: nothing sent", mock.state.sent.length === 0);
});

// 12. Groq provider uses its own base URL and chat completions shape.
await scenario("groq provider", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock, {
    MODEL_PROVIDER: "groq",
    MODEL_BASE: `${mock.base}/openai/v1`,
  });
  await runOnce(env, { log: quietLog() });
  check("groq: one reply", mock.state.sent.length === 1);
  check(
    "groq: hits the groq chat completions path",
    mock.state.modelRequests[0]?.path === "/openai/v1/chat/completions",
    mock.state.modelRequests[0]?.path,
  );
  check("groq: model passed through", mock.state.modelRequests[0]?.body?.model === "openai/gpt-oss-120b", mock.state.modelRequests[0]?.body?.model);
});

// 13. OpenAI stays available for the day there is a key.
await scenario("openai provider", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock, {
    MODEL_PROVIDER: "openai",
    MODEL_BASE: `${mock.base}/v1`,
  });
  await runOnce(env, { log: quietLog() });
  check("openai: one reply", mock.state.sent.length === 1);
  check("openai: hits the responses path", mock.state.modelRequests[0]?.path === "/v1/responses", mock.state.modelRequests[0]?.path);
});

// 14. A model 429 parks the reply and does not post; the next tick answers it once.
await scenario("model 429 defers", async (mock) => {
  const g = mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock, { MODEL_BACKOFF_MIN_SECONDS: "0" });
  mock.state.behavior.modelRateLimit = 0; // retry-after: 0 seconds
  const first = await runOnce(env, { log: quietLog() });
  check("model 429: no message sent", mock.state.sent.length === 0, `sent=${mock.state.sent.length}`);
  check("model 429: run did not stop the loop", first.idle === false, JSON.stringify(first));
  check("model 429: reply is parked", Boolean((await env.STATE.get("deferred:g1", "json"))), "deferred record");

  mock.state.behavior.modelRateLimit = null;
  const second = await runOnce(env, { log: quietLog() });
  check("model 429: parked reply is sent on the next tick", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  check(
    "model 429: it still answers the original message",
    mock.state.sent[0]?.replyTo === g.messages[0].seq,
    `replyTo=${mock.state.sent[0]?.replyTo}`,
  );
  await runOnce(env, { log: quietLog() });
  check("model 429: no duplicate afterwards", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  check("model 429: parked reply is cleared", !(await env.STATE.get("deferred:g1", "json")));
});

// 14b. A model 503 (provider overload) parks the reply instead of losing it.
await scenario("model 503 defers", async (mock) => {
  const g = mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock, { MODEL_BACKOFF_MIN_SECONDS: "0" });
  mock.state.behavior.modelUnavailable = 1;
  await runOnce(env, { log: quietLog() });
  check("model 503: nothing sent on the failing tick", mock.state.sent.length === 0, `sent=${mock.state.sent.length}`);
  check("model 503: reply parked", Boolean(await env.STATE.get("deferred:g1", "json")));
  await runOnce(env, { log: quietLog() });
  check("model 503: answered once the provider recovers", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  check("model 503: still the original message", mock.state.sent[0]?.replyTo === g.messages[0].seq);
  await runOnce(env, { log: quietLog() });
  check("model 503: no duplicate", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
});

// 15. A model 401 stops the model path until a human fixes the key.
await scenario("model 401 halts", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock);
  mock.state.behavior.modelAuthFail = true;
  const first = await runOnce(env, { log: quietLog() });
  check("model 401: reports model halted", first.modelHalted === true, JSON.stringify(first));
  check("model 401: nothing sent", mock.state.sent.length === 0);
  const before = mock.state.requests.length;
  await runOnce(env, { log: quietLog() });
  check("model 401: no further requests", mock.state.requests.length === before, `+${mock.state.requests.length - before}`);
});

// 16. No model key means no inbox call: nothing is read, so nothing is lost.
await scenario("no model configured", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const env = makeEnv(mock, { GEMINI_API_KEY: undefined });
  const res = await runOnce(env, { log: quietLog() });
  check("no key: reports not configured", res.error === "model_not_configured", JSON.stringify(res));
  check("no key: makes no Pachat requests", mock.state.requests.length === 0, `${mock.state.requests.length}`);
});

// 17. The file-backed store keeps what it is given, and reloads it.
await scenario("file store", async () => {
  const path = `/tmp/pachat-store-test-${Date.now()}.json`;
  const kv = createFileKV(path, fs);
  await kv.put("checkin", JSON.stringify({ every: 1 }));
  await kv.put("deferred:g1", JSON.stringify({ targetSeq: 4 }));
  check("file store: lists keys by prefix", (await kv.list("deferred:")).join(",") === "deferred:g1", (await kv.list("deferred:")).join(","));
  check("file store: save writes the file", kv.save() === true);
  check("file store: a clean store does not rewrite", kv.save() === false);
  const reloaded = createFileKV(path, fs);
  check("file store: values survive a reload", (await reloaded.get("checkin", "json"))?.every === 1);
  check("file store: json values parse", (await reloaded.get("deferred:g1", "json"))?.targetSeq === 4);
  fs.unlinkSync(path);
});

// 18. The GitHub Actions entrypoint runs the same loop and keeps state in a file.
await scenario("actions entrypoint", async (mock) => {
  mock.addGroup("g1");
  mock.post("g1", ownerMention());
  const stateFile = `/tmp/pachat-run-test-${Date.now()}.json`;
  const childEnv = {
    ...process.env,
    PACHAT_TOKEN: "test-token",
    PACHAT_BASE: `${mock.base}/api/v1`,
    MODEL_PROVIDER: "gemini",
    MODEL_BASE: `${mock.base}/v1beta/openai`,
    GEMINI_API_KEY: "test-gemini-key",
    GEMINI_MODEL: "gemini-helium",
    AGENT_NAME: "Test Agent",
    OWNER_NAME: "Abdallah",
    STATE_FILE: stateFile,
    MODEL_BACKOFF_MIN_SECONDS: "0",
    DRY_RUN: "false",
  };
  const tick = () =>
    new Promise((resolve) => {
      execFile(process.execPath, ["src/run.mjs"], { cwd: repoRoot, env: childEnv }, (err, stdout, stderr) =>
        resolve({ code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }),
      );
    });

  const first = await tick();
  check("actions: tick exits 0", first.code === 0, first.stderr.slice(0, 200));
  check("actions: one reply posted", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  check("actions: state file written", fs.existsSync(stateFile));
  const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  check("actions: state keeps the check-in report", Boolean(saved.checkin), Object.keys(saved).join(","));
  check("actions: no token in the state file", !JSON.stringify(saved).includes("test-token"));

  const second = await tick();
  check("actions: second tick exits 0", second.code === 0, second.stderr.slice(0, 200));
  check("actions: second tick does not duplicate", mock.state.sent.length === 1, `sent=${mock.state.sent.length}`);
  check("actions: state survived the second tick", Boolean(JSON.parse(fs.readFileSync(stateFile, "utf8")).checkin));
  fs.unlinkSync(stateFile);
});

console.log(results.join("\n"));
console.log(failures === 0 ? `\nAll ${results.length} checks passed.` : `\n${failures} of ${results.length} checks failed.`);
process.exit(failures === 0 ? 0 : 1);
