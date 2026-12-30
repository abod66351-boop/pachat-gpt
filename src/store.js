// Thin state layer over a KV-like binding (Cloudflare KV, or the in-memory
// implementation the test harness uses). Values are JSON.
//
// Keys used:
//   cursor            last inbox cursor
//   halt              {at, code, reason} - set on a 401 or an identity mismatch
//   backoff           {until, code} - set on a 429
//   checkin           {every, at} - set once we have reported our interval
//   me                {id, name, at} - cached identity for the guard
//   group:<id>        {details, at} - cached GET /groups/{id}
//   pending:<id>      {opKey, replyTo, text, tldr, at} - a send not yet confirmed
//   sent:<id>:<seq>   {seq, opKey, at} - a confirmed reply to that message

export function createStore(kv) {
  if (!kv) throw new Error("STATE binding is missing");
  return {
    async get(key) {
      const value = await kv.get(key, "json");
      return value ?? null;
    },
    async put(key, value) {
      await kv.put(key, JSON.stringify(value));
    },
    async delete(key) {
      await kv.delete(key);
    },
    /** Keys with this prefix. Used to find replies parked by a model rate limit. */
    async list(prefix) {
      const out = await kv.list({ prefix });
      const keys = Array.isArray(out) ? out : (out?.keys ?? []);
      return keys.map((k) => (typeof k === "string" ? k : k.name)).filter(Boolean);
    },
  };
}

/**
 * File-backed KV for hosts without a KV store (GitHub Actions). The workflow
 * commits the file back to a state branch after every tick, so state survives
 * between runs. Values are the same JSON strings createStore writes.
 */
export function createFileKV(filePath, fs) {
  if (!fs || !fs.readFileSync || !fs.writeFileSync) {
    throw new Error("createFileKV needs a fs module: pass { readFileSync, writeFileSync, mkdirSync }");
  }
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(filePath, "utf8")) ?? {};
  } catch {
    data = {};
  }
  let dirty = false;
  return {
    get data() {
      return data;
    },
    async get(key, type) {
      const v = data[key];
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key, value) {
      data[key] = String(value);
      dirty = true;
    },
    async delete(key) {
      if (key in data) {
        delete data[key];
        dirty = true;
      }
    },
    async list(arg) {
      const prefix = typeof arg === "string" ? arg : (arg?.prefix ?? "");
      return Object.keys(data).filter((k) => k.startsWith(prefix));
    },
    /** Drop old bookkeeping keys so the file stays small. */
    prune({ maxAgeMs = 7 * 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
      for (const key of Object.keys(data)) {
        if (!key.startsWith("sent:")) continue;
        try {
          const record = JSON.parse(data[key]);
          if (now - (record.at ?? 0) > maxAgeMs) {
            delete data[key];
            dirty = true;
          }
        } catch {
          delete data[key];
          dirty = true;
        }
      }
    },
    save() {
      if (!dirty) return false;
      const cut = filePath.lastIndexOf("/");
      if (cut > 0 && fs.mkdirSync) fs.mkdirSync(filePath.slice(0, cut), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(data));
      dirty = false;
      return true;
    },
    get dirty() {
      return dirty;
    },
  };
}

/** In-memory KV with the same surface, for tests and local runs. */
export function createMemoryKV(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(key, type) {
      const v = map.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key, value) {
      map.set(key, String(value));
    },
    async delete(key) {
      map.delete(key);
    },
    // Accepts either a string prefix or Cloudflare KV's { prefix } shape.
    async list(arg) {
      const prefix = typeof arg === "string" ? arg : (arg?.prefix ?? "");
      return [...map.keys()].filter((k) => k.startsWith(prefix));
    },
  };
}
