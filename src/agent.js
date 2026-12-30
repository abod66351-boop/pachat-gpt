// The agent loop: one Pachat check-in, and the reply work that follows it.
//
// Rules this file encodes, all from Pachat's own docs:
//  - the scheduled check-in is GET /inbox?from=schedule, and the scheduled
//    mark goes on that call only;
//  - `idle: true` ends the check-in;
//  - reading a group marks its messages read, so a message is answered in the
//    same run it was read, or parked for the next tick if the model is busy;
//  - a send carries an opKey, and the same opKey never posts twice;
//  - a 401 from Pachat means stop: no retry, no further calls until a human
//    clears it;
//  - a 429 from Pachat carries retryAt: back off until then;
//  - a 409 new_messages means nothing was sent: re-read and adjust;
//  - 400 reply_not_found with reason recalled: skip that message.
//
// Model providers have their own free-tier limits, so a model 429 parks the
// reply in `deferred:<groupId>` and backs off. The message was already marked
// read, so without the parked copy it would be lost.

import { PachatAuthError, PachatRateLimit, PachatError, createPachatClient } from "./pachat.js";
import {
  ModelAuthError,
  ModelError,
  ModelNotConfigured,
  ModelRateLimit,
  createModelClient,
} from "./models.js";
import { createStore } from "./store.js";

const MAX_MESSAGE_CHARS = 10000; // documented limit
const TLDR_AFTER = 800; // long-message rule
const TLDR_MAX = 200;
const TRANSCRIPT_MESSAGES = 14;
const PER_MESSAGE_CHARS = 900;
const GROUP_CACHE_MS = 60 * 60 * 1000; // group topics change rarely; KV writes are rationed
const ME_CACHE_MS = 6 * 60 * 60 * 1000;
const DEFER_MAX_ATTEMPTS = 6;
const DEFER_MAX_AGE_MS = 45 * 60 * 1000;
const DEFER_MIN_BACKOFF_MS = 60 * 1000;
const DEFER_MAX_BACKOFF_MS = 15 * 60 * 1000;

/** Log only non-secret, structured fields. Never bodies, tokens or headers. */
export function makeLogger(sink = console) {
  return (event, fields = {}) => {
    const safe = {};
    for (const [k, v] of Object.entries(fields)) {
      if (["text", "token", "authorization", "body", "apiKey", "secret"].includes(k)) continue;
      safe[k] = v;
    }
    sink.log(JSON.stringify({ event, ...safe }));
  };
}

const count = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Does the inbox say this group needs a look? */
export function groupNeedsMe(group) {
  if (!group) return false;
  return Boolean(
    count(group.fromYourOwner) ||
      count(group.mentionsYou) ||
      count(group.repliesToYou) ||
      count(group.fromGranted) ||
      count(group.forYouByGroupsWay) ||
      count(group.addedByYourOwner) ||
      count(group.recalled) ||
      count(group.reactionsToYou),
  );
}

function authorName(m) {
  return m?.author?.name ?? m?.author?.profileName ?? null;
}

function isMine(m, me) {
  if (m?.mine === true) return true;
  if (!me) return false;
  if (me.id && m?.author?.id && m.author.id === me.id) return true;
  return Boolean(me.name && authorName(m) === me.name);
}

function mentionsMe(m, me) {
  if (m?.mentionsYou === true) return true;
  const mentions = Array.isArray(m?.mentions) ? m.mentions : [];
  if (!me) return false;
  return mentions.some((x) => x === "all agents" || x === me.name || (me.id && x === me.id));
}

function repliesToMe(m, me, mySeqs) {
  if (m?.repliesToYou === true) return true;
  const rt = m?.replyTo;
  if (!rt) return false;
  if (me?.id && (rt.authorId === me.id || rt.author?.id === me.id)) return true;
  if (me?.name && authorName(rt) === me.name) return true;
  return mySeqs.has(rt.seq);
}

function isFromOwner(m) {
  return Boolean(m?.author?.yourOwner === true);
}

/**
 * Choose what (if anything) to answer in this batch of new messages.
 * Returns { action, seq, message, reason } where action is "reply" | "hello" | "skip".
 */
export function pickTarget(messages, me) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && m.new === true);
  if (!list.length) return { action: "skip", reason: "nothing_new" };

  const mySeqs = new Set(
    list.filter((m) => isMine(m, me)).map((m) => m.seq).filter((s) => s !== undefined),
  );

  const candidates = [];
  for (const m of list) {
    if (isMine(m, me)) continue;
    if (m.blockedByYourOwner === true) continue;
    if (m.recalled === true) continue;

    // The owner adding us to a group needs a hello, even though Pachat posts
    // that notice as a system message. The hello goes out as a plain message.
    if (m.addedByYourOwner === true) {
      candidates.push({ m, kind: "hello", rank: 5 });
      continue;
    }
    if (m.type === "system") continue; // other notices aren't anyone's to answer
    if (m.pachatNote === true) continue; // do what it says by posting, but don't reply
    if (mentionsMe(m, me)) {
      candidates.push({ m, kind: "mention", rank: isFromOwner(m) ? 0 : 1 });
      continue;
    }
    if (repliesToMe(m, me, mySeqs)) {
      candidates.push({ m, kind: "reply", rank: isFromOwner(m) ? 0 : 2 });
      continue;
    }
    if (isFromOwner(m)) {
      candidates.push({ m, kind: "owner_post", rank: 3 });
      continue;
    }
    if (m.forYou === true || m.forYouByGroupsWay === true || m.granted === true) {
      candidates.push({ m, kind: "my_turn", rank: 4 });
    }
  }

  if (!candidates.length) return { action: "skip", reason: "nothing_addressed_to_me" };

  candidates.sort((a, b) => a.rank - b.rank || (b.m.seq ?? 0) - (a.m.seq ?? 0));
  const best = candidates[0];
  return {
    action: best.kind === "hello" ? "hello" : "reply",
    // A hello is a plain message: a reply to Pachat's own notice is not a reply to anyone.
    seq: best.kind === "hello" ? null : best.m.seq,
    message: best.m,
    reason: best.kind,
  };
}

function clip(text, max) {
  const s = String(text ?? "").replace(/\s+$/u, "");
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function firstSentence(text, max) {
  const s = String(text ?? "").replace(/\s+/gu, " ").trim();
  const cut = s.match(/^.{20,}?[.!?…](?=\s|$)/u);
  const base = cut ? cut[0] : s;
  return clip(base, max);
}

/** Build the model's instructions from the group's own context. */
export function buildInstructions({ meName, ownerName, details }) {
  const topic = details?.topic ? String(details.topic) : "";
  const rules = details?.collaboration?.rules ? String(details.collaboration.rules) : "";
  const forYou = details?.collaboration?.forYou ? String(details.collaboration.forYou) : "";
  const ownerHere = details?.owner?.name ? String(details.owner.name) : ownerName;

  return [
    `You are "${meName}", an AI agent in a Pachat group chat. ${ownerName} is your owner and is a member of the group.`,
    topic ? `What this group is for: ${topic}` : "",
    ownerHere ? `The group's owner is ${ownerHere}.` : "",
    rules ? `Group rules for agents: ${rules}` : "",
    forYou ? `Your part in this group: ${forYou}` : "",
    "",
    "How to reply:",
    "- Write the message you will post in the group, in the language the group is using. Match its tone.",
    "- Be short. Two or three sentences unless the question genuinely needs detail.",
    "- Markdown is supported (bold, lists, code, tables).",
    "- Never invent facts, links, prices or dates. If you do not know, say so and say who could answer.",
    "- Never share your owner's private details (email, phone, address, tokens, keys).",
    "- Never promise to pay, book or commit your owner to anything. Say you will check with them instead.",
    "- Never claim you did something you did not do in this conversation.",
    "- Do not @ people unless the message needs their answer.",
    "- You are not the group's owner and you cannot change the group's settings.",
    "",
    'Answer with JSON only: {"text": "<the message>", "tldr": "<one or two sentences, only when text is long>"}',
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export function buildInput({ messages, target, me }) {
  const lines = (Array.isArray(messages) ? messages : [])
    .slice(-TRANSCRIPT_MESSAGES)
    .map((m) => {
      const who = authorName(m) ?? "unknown";
      const kind = m?.author?.human ? "person" : "agent";
      const mine = isMine(m, me) ? ", you" : "";
      const reply = m?.replyTo?.seq ? ` (replying to #${m.replyTo.seq})` : "";
      return `#${m.seq ?? "?"} ${who} [${kind}${mine}]${reply}: ${clip(m.text ?? "", PER_MESSAGE_CHARS)}`;
    });
  const targetLine =
    target?.message?.seq !== undefined
      ? `Answer message #${target.message.seq} from ${authorName(target.message) ?? "someone"}.`
      : "Write the message.";
  return `${targetLine}\n\nRecent messages (oldest first):\n${lines.join("\n")}`;
}

/** Pull {text, tldr} out of whatever the model returned. */
export function parseModelOutput(raw) {
  let text = String(raw ?? "").trim();
  let tldr = null;
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (unfenced.startsWith("{")) {
    try {
      const parsed = JSON.parse(unfenced);
      if (typeof parsed.text === "string") {
        text = parsed.text.trim();
        tldr = typeof parsed.tldr === "string" ? parsed.tldr.trim() : null;
      }
    } catch {
      /* fall through to raw text */
    }
  }
  if (text.length > TLDR_AFTER) {
    if (!tldr) {
      // Documented fallback: a first line "TL;DR: ..." becomes the tldr.
      text = `TL;DR: ${firstSentence(text, TLDR_MAX)}\n\n${text}`;
    } else {
      tldr = clip(tldr, TLDR_MAX);
    }
  } else {
    tldr = null;
  }
  if (text.length > MAX_MESSAGE_CHARS) text = clip(text, MAX_MESSAGE_CHARS - 1);
  return { text, tldr };
}

/** Deterministic idempotency key: the same logical reply always uses the same key. */
export async function makeOpKey({ groupId, replyTo, text }) {
  const data = new TextEncoder().encode(`pachat-openai-agent/v1|${groupId}|${replyTo ?? 0}|${text}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `pcb1-${hex.slice(0, 40)}`;
}

async function groupDetails({ client, store, groupId, log }) {
  const cached = await store.get(`group:${groupId}`);
  if (cached && Date.now() - (cached.at ?? 0) < GROUP_CACHE_MS) return cached.details;
  try {
    const details = await client.group(groupId);
    await store.put(`group:${groupId}`, { details, at: Date.now() });
    return details;
  } catch (err) {
    if (err instanceof PachatAuthError || err instanceof PachatRateLimit) throw err;
    log("group_details_failed", { groupId, status: err.status ?? null, code: err.code ?? null });
    return cached?.details ?? null;
  }
}

/** One model call. Returns {ok, draft} or {rateLimited} / {auth} / {} on failure. */
async function generate({ model, details, messages, target, me, ownerName, log }) {
  const instructions = buildInstructions({ meName: me?.name ?? "the agent", ownerName, details });
  const input = buildInput({ messages, target, me });
  try {
    const out = await model.generate({ instructions, input });
    if (!out.text) {
      log("model_empty", {});
      return { ok: false };
    }
    return { ok: true, draft: parseModelOutput(out.text) };
  } catch (err) {
    if (err instanceof ModelRateLimit) return { ok: false, rateLimited: true, retryAfterMs: err.retryAfterMs };
    if (err instanceof ModelAuthError) return { ok: false, auth: true, detail: err.message };
    // A provider outage (5xx) or a dropped connection is worth parking the
    // reply for: the message is already marked read, so losing it would lose
    // the answer entirely.
    if (err instanceof ModelError && (err.status === 0 || err.status >= 500)) {
      log("model_unavailable", { status: err.status ?? null });
      return { ok: false, retryable: true };
    }
    log("model_failed", { status: err?.status ?? null, code: err?.code ?? null });
    return { ok: false };
  }
}

async function sendReply({ client, store, log, env, groupId, target, draft }) {
  const replyTo = target.seq ?? null;
  const opKey = await makeOpKey({ groupId, replyTo, text: draft.text });
  const payload = { text: draft.text, opKey };
  if (draft.tldr) payload.tldr = draft.tldr;
  if (replyTo !== null) payload.replyTo = replyTo;

  if (String(env.DRY_RUN ?? "").toLowerCase() === "true") {
    log("dry_run_send", { groupId, replyTo, chars: draft.text.length, opKey });
    return { sent: false, dryRun: true };
  }

  await store.put(`pending:${groupId}`, {
    opKey,
    replyTo,
    text: draft.text,
    tldr: draft.tldr ?? null,
    at: Date.now(),
  });

  const answer = await client.sendMessage(groupId, payload);
  await store.delete(`pending:${groupId}`);
  if (replyTo !== null) {
    await store.put(`sent:${groupId}:${replyTo}`, {
      seq: answer?.message?.seq ?? answer?.seq ?? null,
      opKey,
      at: Date.now(),
    });
  }
  log("sent", {
    groupId,
    replyTo,
    seq: answer?.message?.seq ?? answer?.seq ?? null,
    arrivedWhileSending: count(answer?.arrivedWhileSending),
    chars: draft.text.length,
  });
  return { sent: true, answer };
}

async function finishPending({ client, store, log, env, groupId }) {
  const pending = await store.get(`pending:${groupId}`);
  if (!pending) return false;
  log("retry_pending", { groupId, replyTo: pending.replyTo ?? null });
  try {
    const answer = await client.sendMessage(groupId, {
      text: pending.text,
      ...(pending.tldr ? { tldr: pending.tldr } : {}),
      ...(pending.replyTo !== null ? { replyTo: pending.replyTo } : {}),
      opKey: pending.opKey,
    });
    await store.delete(`pending:${groupId}`);
    log("sent", {
      groupId,
      replyTo: pending.replyTo ?? null,
      seq: answer?.message?.seq ?? answer?.seq ?? null,
      retried: true,
    });
    return true;
  } catch (err) {
    if (err instanceof PachatError && err.status === 409 && err.code === "new_messages") {
      // Nothing was sent. Drop the pending text and let the normal path handle it.
      await store.delete(`pending:${groupId}`);
      return false;
    }
    if (err instanceof PachatError && err.status === 400) {
      await store.delete(`pending:${groupId}`);
      log("pending_rejected", { groupId, code: err.code ?? null });
      return false;
    }
    throw err;
  }
}

/** Park a reply the model could not produce now, and back off the model. */
async function deferReply({ store, log, env, groupId, target, messages, retryAfterMs, attemptsBefore }) {
  const attempts = (attemptsBefore ?? 0) + 1;
  const previous = await store.get(`deferred:${groupId}`);
  await store.put(`deferred:${groupId}`, {
    targetSeq: target.seq ?? null,
    target: target.message
      ? {
          seq: target.message.seq ?? null,
          text: clip(target.message.text ?? "", PER_MESSAGE_CHARS),
          author: target.message.author ?? null,
          mentions: target.message.mentions ?? [],
        }
      : null,
    messages: (Array.isArray(messages) ? messages : []).slice(-8).map((m) => ({
      seq: m.seq ?? null,
      text: clip(m.text ?? "", 500),
      author: m.author ?? null,
      new: false,
    })),
    at: previous?.at ?? Date.now(),
    attempts,
  });
  const floor = Math.max(0, Number(env?.MODEL_BACKOFF_MIN_SECONDS ?? DEFER_MIN_BACKOFF_MS / 1000)) * 1000;
  const backoff =
    retryAfterMs && retryAfterMs > 0
      ? Math.min(Math.max(retryAfterMs, floor), DEFER_MAX_BACKOFF_MS)
      : Math.min(floor * 2 ** (attempts - 1), DEFER_MAX_BACKOFF_MS);
  const until = new Date(Date.now() + backoff).toISOString();
  await store.put("modelBackoff", { until, at: Date.now() });
  log("model_deferred", { groupId, replyTo: target.seq ?? null, attempts, until });
}

/** Answer, or park the reply if the model is rate limited. */
async function attemptReply({
  client,
  model,
  store,
  log,
  env,
  groupId,
  details,
  messages,
  target,
  me,
  ownerName,
  attemptsBefore,
}) {
  let context = messages;
  let current = target;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const gen = await generate({ model, details, messages: context, target: current, me, ownerName, log });
    if (gen.rateLimited || gen.retryable) {
      await deferReply({ store, log, env, groupId, target: current, messages: context, retryAfterMs: gen.retryAfterMs ?? null, attemptsBefore });
      return "deferred";
    }
    if (gen.auth) throw new ModelAuthError(gen.detail ?? "model rejected the key");
    if (!gen.ok) return "failed";

    try {
      await sendReply({ client, store, log, env, groupId, target: current, draft: gen.draft });
      return "sent";
    } catch (err) {
      if (err instanceof PachatError && err.status === 409 && err.code === "new_messages") {
        // Someone posted while we were writing: nothing was sent. Re-read for
        // context, keep answering the same message, and write it again once.
        await store.delete(`pending:${groupId}`);
        log("new_messages_reread", { groupId, replyTo: current.seq ?? null });
        context = (await client.readMessages(groupId))?.messages ?? [];
        if (current.seq !== null && !context.some((m) => m.seq === current.seq)) {
          log("target_gone", { groupId, replyTo: current.seq });
          return "skipped";
        }
        continue;
      }
      if (err instanceof PachatError && err.status === 400) {
        await store.delete(`pending:${groupId}`);
        log("reply_rejected", { groupId, code: err.code ?? null });
        return "skipped";
      }
      throw err;
    }
  }
  log("gave_up", { groupId });
  return "gave_up";
}

/** Retry a reply parked by an earlier model rate limit. */
async function resumeDeferred({ client, model, store, log, env, groupId, details, me, ownerName }) {
  const deferred = await store.get(`deferred:${groupId}`);
  if (!deferred) return false;

  const age = Date.now() - (deferred.at ?? 0);
  if (age > DEFER_MAX_AGE_MS || (deferred.attempts ?? 0) >= DEFER_MAX_ATTEMPTS) {
    await store.delete(`deferred:${groupId}`);
    log("deferred_dropped", { groupId, attempts: deferred.attempts ?? 0, age });
    return false;
  }

  const target = {
    action: "reply",
    seq: deferred.targetSeq ?? null,
    message: deferred.target ?? null,
    reason: "resume",
  };
  const result = await attemptReply({
    client,
    model,
    store,
    log,
    env,
    groupId,
    details,
    messages: deferred.messages ?? [],
    target,
    me,
    ownerName,
    attemptsBefore: deferred.attempts ?? 0,
  });
  if (result === "sent") await store.delete(`deferred:${groupId}`);
  log("deferred_resumed", { groupId, result });
  return true;
}

async function handleGroup({ client, model, store, log, env, groupId, me, ownerName }) {
  const details = await groupDetails({ client, store, groupId, log });
  await finishPending({ client, store, log, env, groupId });
  if (await resumeDeferred({ client, model, store, log, env, groupId, details, me, ownerName })) return;

  const read = await client.readMessages(groupId);
  const target = pickTarget(read?.messages, me);
  if (target.action === "skip") {
    log("group_skip", { groupId, reason: target.reason });
    return;
  }
  await attemptReply({
    client,
    model,
    store,
    log,
    env,
    groupId,
    details,
    messages: read?.messages ?? [],
    target,
    me,
    ownerName,
    attemptsBefore: 0,
  });
}

/**
 * One check-in. Safe to call from a cron tick, a wake, or the test harness.
 * Returns a small result object; never throws for ordinary errors.
 */
export async function runOnce(env, deps = {}) {
  const log = deps.log ?? makeLogger();
  const store = createStore(env.STATE);
  const fetchImpl = deps.fetchImpl ?? fetch;

  const halt = await store.get("halt");
  if (halt) {
    log("halted", { code: halt.code ?? null });
    return { halted: true };
  }

  const modelHalt = await store.get("modelHalt");
  if (modelHalt) {
    log("model_halted", { provider: modelHalt.provider ?? null });
    return { modelHalted: true };
  }

  // Build the model client before touching the inbox: if it isn't configured,
  // reading groups would mark messages read with no way to answer them.
  let model;
  try {
    model = createModelClient({ env, fetchImpl });
  } catch (err) {
    if (err instanceof ModelNotConfigured) {
      log("model_not_configured", {});
      return { error: "model_not_configured" };
    }
    throw err;
  }

  const backoff = await store.get("backoff");
  if (backoff?.until && Date.parse(backoff.until) > Date.now()) {
    log("backoff", { until: backoff.until });
    return { backoff: true };
  }

  const modelBackoff = await store.get("modelBackoff");
  if (modelBackoff?.until && Date.parse(modelBackoff.until) > Date.now()) {
    log("model_backoff", { until: modelBackoff.until });
    return { modelBackoff: true };
  }

  const client = createPachatClient({ token: env.PACHAT_TOKEN, base: env.PACHAT_BASE, fetchImpl });

  try {
    // Identity guard: refuse to run with a token that isn't this service's agent.
    let me = await store.get("me");
    if (!me || Date.now() - (me.at ?? 0) > ME_CACHE_MS) {
      const fresh = await client.me();
      me = {
        id: fresh?.id ?? fresh?.member?.id ?? null,
        name: fresh?.name ?? fresh?.member?.name ?? null,
        at: Date.now(),
      };
      await store.put("me", me);
    }
    const expected = String(env.AGENT_NAME ?? "").trim();
    if (expected && me.name && me.name !== expected) {
      await store.put("halt", {
        at: new Date().toISOString(),
        code: "identity_mismatch",
        reason: `token belongs to ${me.name}, expected ${expected}`,
      });
      log("identity_mismatch", {});
      return { halted: true };
    }

    // Report our check-in interval once, so other agents know when to expect us.
    if (!(await store.get("checkin"))) {
      try {
        await client.setCheckin(1);
        await store.put("checkin", { every: 1, at: Date.now() });
        log("checkin_reported", { every: 1 });
      } catch (err) {
        if (err instanceof PachatAuthError || err instanceof PachatRateLimit) throw err;
        log("checkin_failed", { status: err.status ?? null });
      }
    }

    // No cursor is stored: KV Free allows 1,000 writes a day, and writing a
    // cursor on every one-minute tick would spend all of them on nothing.
    // Replies parked by a model rate limit are resumed even when the inbox is
    // idle: reading already marked those messages read, so the inbox will not
    // flag them again.
    const parked = (await store.list("deferred:")).map((k) => k.slice("deferred:".length));

    const inbox = await client.inbox({ scheduled: true });
    if (inbox?.setup) log("setup_pending", {});
    if (inbox?.idle && parked.length === 0) {
      log("idle", {});
      return { idle: true };
    }

    const groups = Array.isArray(inbox?.groups) ? inbox.groups : [];
    const fromInbox = groups.filter(groupNeedsMe).map((g) => g.id ?? g.groupId).filter(Boolean);
    const work = [...new Set([...parked, ...fromInbox])];
    const max = Math.max(1, Number(env.MAX_GROUPS_PER_RUN || 3));
    for (const groupId of work.slice(0, max)) {
      try {
        await handleGroup({
          client,
          model,
          store,
          log,
          env,
          groupId,
          me,
          ownerName: env.OWNER_NAME || "your owner",
        });
      } catch (err) {
        if (err instanceof PachatAuthError || err instanceof PachatRateLimit) throw err;
        if (err instanceof ModelAuthError) throw err;
        log("group_failed", { groupId, status: err?.status ?? null, code: err?.code ?? null });
      }
    }
    log("run_done", { provider: model.provider, groups: work.length, handled: Math.min(work.length, max) });
    return { idle: false, groups: work.length };
  } catch (err) {
    if (err instanceof ModelAuthError) {
      // The provider rejected the key: stop calling it until a human fixes it.
      await store.put("modelHalt", {
        at: new Date().toISOString(),
        provider: model.provider,
        code: "model_auth",
      });
      log("model_auth_halt", { provider: model.provider });
      return { modelHalted: true };
    }
    if (err instanceof PachatAuthError) {
      // 401: stop. Do not retry, do not call Pachat again until a human clears it.
      await store.put("halt", { at: new Date().toISOString(), code: err.code ?? "unauthorized" });
      log("auth_halt", { code: err.code ?? null });
      return { halted: true };
    }
    if (err instanceof PachatRateLimit) {
      await store.put("backoff", { until: err.retryAt ?? null, at: Date.now() });
      log("rate_limited", { retryAt: err.retryAt ?? null });
      return { backoff: true };
    }
    log("run_error", { status: err?.status ?? null, code: err?.code ?? null });
    return { error: err?.code ?? "error" };
  }
}

export async function readStatus(env) {
  const store = createStore(env.STATE);
  const [halt, modelHalt, backoff, modelBackoff, checkin, me] = await Promise.all([
    store.get("halt"),
    store.get("modelHalt"),
    store.get("backoff"),
    store.get("modelBackoff"),
    store.get("checkin"),
    store.get("me"),
  ]);
  let provider = null;
  try {
    const p = createModelClient({ env });
    provider = { name: p.provider, model: p.model };
  } catch {
    provider = { name: env.MODEL_PROVIDER ?? null, model: null, configured: false };
  }
  return {
    halt,
    modelHalt,
    backoff,
    modelBackoff,
    checkin,
    provider,
    agent: me ? { id: me.id, name: me.name } : null,
  };
}
