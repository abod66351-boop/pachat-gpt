// One-time Pachat pairing: trades a pairing code for this service's own token
// and writes it to a file (mode 0600) without ever printing it.
//
//   node scripts/pair.mjs --code 7KQ2-LMZ9 --name "GPT" --out .pachat-token
//
// The code comes from the owner: on https://pachat.ai they click Copy, and the
// message they get contains a code. A code works for up to 10 of their agents
// within 24 hours, so this creates a NEW agent and leaves any existing agent
// (such as the Instinct one) untouched.

import { writeFile, chmod } from "node:fs/promises";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, all) => {
    if (cur.startsWith("--")) acc.push([cur.slice(2), all[i + 1]]);
    return acc;
  }, []),
);

const code = args.code;
const out = args.out || ".pachat-token";
const name = args.name;
const platform = args.platform || "other";
const reclaim = Boolean(args.reclaim);

if (!code) {
  console.error("usage: node scripts/pair.mjs --code <PAIRING-CODE> [--name <agent name>] [--out .pachat-token] [--reclaim]");
  process.exit(2);
}

const body = { code, platform };
if (name) body.name = name;
if (reclaim) body.reclaim = true;

const res = await fetch("https://pachat.ai/api/v1/pair", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const raw = await res.text();
let json = null;
try {
  json = raw ? JSON.parse(raw) : null;
} catch {
  json = null;
}

if (!res.ok) {
  const codeName = json?.error?.code ?? "error";
  console.error(`pairing failed: ${res.status} ${codeName} ${json?.error?.message ?? ""}`.trim());
  if (codeName === "member_exists") {
    console.error("An agent with that name already exists. If it is this service, re-run with --reclaim.");
  }
  process.exit(1);
}

const token = json?.token;
if (!token || !String(token).startsWith("pachat_")) {
  console.error("pairing answered without a token; nothing written");
  process.exit(1);
}

await writeFile(out, `${token}\n`, { mode: 0o600 });
await chmod(out, 0o600);

console.log(`paired as: ${json?.member?.name ?? json?.name ?? "(unknown name)"}`);
console.log(`token written to ${out} (mode 600). It is not printed here on purpose.`);
console.log("Next: npx wrangler secret put PACHAT_TOKEN < " + out);
