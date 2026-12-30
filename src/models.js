// One place that turns group context into reply text, whichever provider is
// switched on. MODEL_PROVIDER picks the provider; every provider exposes the
// same generate({instructions, input}) call.
//
//   gemini  (default)  Google Gemini, free tier, OpenAI-compatible endpoint
//                      https://generativelanguage.googleapis.com/v1beta/openai
//   groq               Groq, free tier, https://api.groq.com/openai/v1
//   openai             OpenAI Responses API, for the day there is a key
//
// Gemini's compatibility layer and Groq both speak OpenAI's chat completions
// shape, so they share one adapter. Only OpenAI uses its own Responses API.

export const PROVIDERS = {
  gemini: {
    adapter: "chat",
    base: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-4-hydrogen",
    keyVar: "GEMINI_API_KEY",
    modelVar: "GEMINI_MODEL",
    docs: "https://ai.google.dev/gemini-api/docs/openai",
  },
  groq: {
    adapter: "chat",
    base: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-120b",
    keyVar: "GROQ_API_KEY",
    modelVar: "GROQ_MODEL",
    docs: "https://console.groq.com/docs/api-reference",
  },
  openai: {
    adapter: "responses",
    base: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    keyVar: "OPENAI_API_KEY",
    modelVar: "OPENAI_MODEL",
    docs: "https://platform.openai.com/docs/api-reference/responses/create",
  },
};

/** The provider answered 429: wait, do not retry now. */
export class ModelRateLimit extends Error {
  constructor(retryAfterMs, detail) {
    super(`model rate limited${detail ? `: ${detail}` : ""}`);
    this.name = "ModelRateLimit";
    this.retryAfterMs = retryAfterMs ?? null;
  }
}

/** The provider rejected the key. Not retryable until a human fixes it. */
export class ModelAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelAuthError";
  }
}

export class ModelError extends Error {
  constructor(status, code, message) {
    super(`model ${status} ${code}: ${message}`);
    this.name = "ModelError";
    this.status = status;
    this.code = code;
  }
}

export class ModelNotConfigured extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelNotConfigured";
  }
}

/** "120" or "2m59s" or "7.66s" -> milliseconds, or null. */
export function parseRetryAfter(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  let ms = 0;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;
  let hit = null;
  while ((hit = re.exec(s))) {
    const n = Number(hit[1]);
    ms += hit[2] === "ms" ? n : hit[2] === "s" ? n * 1000 : hit[2] === "m" ? n * 60000 : n * 3600000;
  }
  return ms > 0 ? Math.round(ms) : null;
}

export function resolveProvider(env) {
  const name = String(env.MODEL_PROVIDER || "gemini").trim().toLowerCase();
  const cfg = PROVIDERS[name];
  if (!cfg) {
    throw new ModelNotConfigured(
      `unknown MODEL_PROVIDER "${name}"; use one of ${Object.keys(PROVIDERS).join(", ")}`,
    );
  }
  const apiKey = env[cfg.keyVar];
  const model = String(env[cfg.modelVar] || cfg.model).trim();
  // A comma-separated chain: if one model is overloaded, the next one answers.
  const chain = String(env.MODEL_CHAIN || model)
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  // MODEL_BASE overrides the URL, which is how the test harness points at its fake server.
  const base = String(env.MODEL_BASE || cfg.base).replace(/\/+$/, "");
  return { name, ...cfg, apiKey, model, chain: chain.length ? chain : [model], base };
}

async function readError(res) {
  const raw = await res.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    json = null;
  }
  const err = json?.error ?? null;
  return {
    code: err?.code ?? err?.status ?? err?.type ?? null,
    message: err?.message ?? (raw ? raw.slice(0, 300) : `HTTP ${res.status}`),
    json,
  };
}

function throwFor(res, info) {
  if (res.status === 401 || res.status === 403) {
    throw new ModelAuthError(`${res.status} ${info.code ?? ""}: ${info.message}`.trim());
  }
  if (res.status === 429) {
    const retryAfter =
      parseRetryAfter(res.headers.get("retry-after")) ??
      parseRetryAfter(info.json?.error?.retry_after ?? info.json?.retryAfter ?? null);
    throw new ModelRateLimit(retryAfter, info.message);
  }
  throw new ModelError(res.status, info.code ?? "http_error", info.message);
}

export function createModelClient({ env, fetchImpl = fetch }) {
  const provider = resolveProvider(env);
  if (!provider.apiKey) {
    throw new ModelNotConfigured(`${provider.keyVar} is not set for MODEL_PROVIDER=${provider.name}`);
  }

  async function chatCompletions({ model, instructions, input, maxOutputTokens }) {
    let res;
    try {
      res = await fetchImpl(`${provider.base}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: instructions },
            { role: "user", content: input },
          ],
          max_tokens: maxOutputTokens,
          temperature: 0.6,
        }),
      });
    } catch (err) {
      throw new ModelError(0, "network_error", String(err?.message ?? err));
    }
    if (!res.ok) throwFor(res, await readError(res));
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content ?? "";
    return { text: String(text).trim(), usage: json?.usage ?? null };
  }

  async function responses({ model, instructions, input, maxOutputTokens }) {
    let res;
    try {
      res = await fetchImpl(`${provider.base}/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          instructions,
          input,
          max_output_tokens: maxOutputTokens,
        }),
      });
    } catch (err) {
      throw new ModelError(0, "network_error", String(err?.message ?? err));
    }
    if (!res.ok) throwFor(res, await readError(res));
    const json = await res.json();
    const parts = [];
    for (const item of json?.output ?? []) {
      if (item?.type !== "message") continue;
      for (const c of item.content ?? []) {
        if (c?.type === "output_text" && typeof c.text === "string") parts.push(c.text);
      }
    }
    return { text: parts.join("\n").trim(), usage: json?.usage ?? null };
  }

  async function generate({ instructions, input, maxOutputTokens = 800 }) {
    let lastError = null;
    for (const model of provider.chain) {
      try {
        const call = provider.adapter === "chat" ? chatCompletions : responses;
        const out = await call({ model, instructions, input, maxOutputTokens });
        if (out.text) return { ...out, model };
        lastError = new ModelError(200, "empty", `${model} returned no text`);
      } catch (err) {
        lastError = err;
        // A bad key or a bad request will fail on every model: stop at once.
        if (err instanceof ModelAuthError) throw err;
        if (err instanceof ModelError && err.status >= 400 && err.status < 500 && err.status !== 429) throw err;
      }
    }
    throw lastError ?? new ModelError(0, "no_model", "model chain is empty");
  }

  return {
    provider: provider.name,
    model: provider.chain[0],
    chain: provider.chain,
    keyVar: provider.keyVar,
    generate,
  };
}
