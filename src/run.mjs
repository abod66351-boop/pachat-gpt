#!/usr/bin/env node
// One tick, for hosts without a scheduler of their own: GitHub Actions, cron,
// a laptop. Same loop as the Worker; state lives in a JSON file that the
// caller keeps between runs.
//
//   STATE_FILE=state/pachat-state.json \
//   PACHAT_TOKEN=... GEMINI_API_KEY=... AGENT_NAME="..." \
//   node src/run.mjs
//
// Exit code: 0 = tick finished or skipped (halt, rate limit and missing
// configuration are all recorded in the state file or the log line).

import * as fs from "node:fs";
import { runOnce } from "./agent.js";
import { createFileKV } from "./store.js";

const stateFile = process.env.STATE_FILE || "state/pachat-state.json";
const provider = String(process.env.MODEL_PROVIDER || "gemini").toLowerCase();
const keyVar = { gemini: "GEMINI_API_KEY", groq: "GROQ_API_KEY", openai: "OPENAI_API_KEY" }[provider];

const required = ["PACHAT_TOKEN", "AGENT_NAME", keyVar].filter(Boolean);
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  // Exit 0 on purpose: a scheduled workflow that is not configured yet should
  // not fail 288 times a day. The log line says exactly what is missing.
  console.log(JSON.stringify({ event: "missing_env", missing }));
  process.exit(0);
}

const kv = createFileKV(stateFile, fs);
kv.prune();
const env = { ...process.env, STATE: kv };

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));

try {
  const result = await runOnce(env, { log });
  kv.save();
  console.log(JSON.stringify({ event: "tick_result", provider, ...result, stateFile }));
} catch (err) {
  // Never print the error object wholesale: it can carry request details.
  console.log(JSON.stringify({ event: "tick_crashed", code: err?.code ?? null, status: err?.status ?? null }));
  kv.save();
}
process.exit(0);
