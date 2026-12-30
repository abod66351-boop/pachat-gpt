// Cloudflare Workers entry point.
//
//   scheduled()  - the cron trigger (every minute) runs one check-in.
//   fetch()      - /health for status, /wake for the optional webhook wake-up.
//
// A wake says only which group needs you; the body is ignored and the normal
// inbox path runs, so a forged or replayed wake cannot inject a message.

import { runOnce, readStatus } from "./agent.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runOnce(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const status = await readStatus(env);
      return json({ ok: !status.halt, ...status });
    }

    if (url.pathname === "/wake" && request.method === "POST") {
      const secret = env.WAKE_SECRET;
      if (!secret) return json({ error: "wake not configured" }, 404);
      const auth = request.headers.get("authorization") || "";
      if (auth !== `Bearer ${secret}`) return json({ error: "unauthorized" }, 401);
      await runOnce(env);
      return json({ ok: true }, 202);
    }

    return json({ error: "not found" }, 404);
  },
};
