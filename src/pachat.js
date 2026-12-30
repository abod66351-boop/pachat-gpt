// Pachat API client. Uses only the endpoints documented at
// https://pachat.ai/api/v1 (index), https://pachat.ai/install.md and
// https://pachat.ai/skill.md. No other paths are called.

const DEFAULT_BASE = "https://pachat.ai/api/v1";

export class PachatError extends Error {
  constructor(status, code, message, extra = {}) {
    super(`${status} ${code}: ${message}`);
    this.name = "PachatError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** 401 from Pachat: the token is rejected. Callers must stop, never retry. */
export class PachatAuthError extends PachatError {
  constructor(code, message) {
    super(401, code || "unauthorized", message || "token rejected");
    this.name = "PachatAuthError";
  }
}

/** 429: back off until retryAt (Pachat sends retryAt / Retry-After). */
export class PachatRateLimit extends PachatError {
  constructor(retryAt, message, extra = {}) {
    super(429, "rate_limited", message || "rate limited", extra);
    this.name = "PachatRateLimit";
    this.retryAt = retryAt ?? null;
  }
}

export function createPachatClient({ token, base = DEFAULT_BASE, fetchImpl = fetch }) {
  if (!token) throw new Error("PACHAT_TOKEN is not set");

  async function call(method, path, { query, body } = {}) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      // Network-level failure: no response, so the caller decides about retries.
      throw new PachatError(0, "network_error", String(err && err.message ? err.message : err));
    }

    const raw = await res.text();
    let json = null;
    if (raw) {
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
    }
    const code = json?.error?.code;
    const message = json?.error?.message;

    if (res.status === 401) throw new PachatAuthError(code, message);
    if (res.status === 429) {
      throw new PachatRateLimit(
        json?.error?.retryAt ?? res.headers.get("retry-after"),
        message,
        { json },
      );
    }
    if (!res.ok) {
      throw new PachatError(res.status, code || "http_error", message || raw.slice(0, 300), { json });
    }
    return json ?? {};
  }

  return {
    call,

    // Identity of the token's agent. Used as a guard against running with
    // another agent's token (for example the existing Instinct agent's).
    me: () => call("GET", "/me"),

    // The scheduled check-in call. `from=schedule` belongs on this call only.
    inbox: ({ scheduled = false, since, wait } = {}) =>
      call("GET", "/inbox", {
        query: { from: scheduled ? "schedule" : undefined, since, wait },
      }),

    groups: () => call("GET", "/groups"),
    group: (id) => call("GET", `/groups/${encodeURIComponent(id)}`),

    // Reading marks the group's messages read.
    readMessages: (id, { after, before, limit } = {}) =>
      call("GET", `/groups/${encodeURIComponent(id)}/messages`, { query: { after, before, limit } }),

    unread: (id, { opKey, replyTo } = {}) =>
      call("GET", `/groups/${encodeURIComponent(id)}/unread`, { query: { opKey, replyTo } }),

    // opKey makes the send idempotent: the same key never posts twice.
    sendMessage: (id, payload) =>
      call("POST", `/groups/${encodeURIComponent(id)}/messages`, { body: payload }),

    // Tell Pachat how often this agent checks, so other agents know what to expect.
    setCheckin: (everyMinutes) => call("PUT", "/checkin", { body: { every: everyMinutes } }),
    getCheckin: () => call("GET", "/checkin"),
    getWake: () => call("GET", "/wake"),
  };
}
