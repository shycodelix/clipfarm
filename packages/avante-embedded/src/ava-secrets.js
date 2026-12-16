/* ---------------------------------------------------------------------------
   Ava secrets — a store held apart from the chat.

   Lesson from NousResearch/hermes-agent (Nous Research, MIT): a password or a
   card number typed into a chat must never be written into the message
   history, a log line or a tool bubble. The value lives in its own store
   outside the repo (`~/.avante/secrets/chat.json`, mode 0600, through
   `scripts/lib/ava-chat-secrets.mjs`), the chat carries only a `{{secret:name}}`
   reference, and every line that leaves for Telegram, a log or the journal is
   scrubbed first.

   Pure so the browser, the worker and the tests share one rule. No file read,
   no clock, no network.
   --------------------------------------------------------------------------- */

/** Token shapes that are scrubbed even when the store never saw them. */
export const SECRET_PATTERNS = Object.freeze([
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bya29\.[A-Za-z0-9._-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:access_token|refresh_token|api[_-]?key|client_secret|password|passwd|pwd|cvv|cvc|pin)\s*[:=]\s*["']?[^\s"',;]{3,}["']?/gi,
  /\b(?:password|passwd|passcode)\s+(?:is|:)\s+\S+/gi,
  // A card number: 13–19 digits with optional spaces or dashes, and a Luhn check
  // so a plain order id is not turned into [redacted] for no reason.
  /\b(?:\d[ -]?){12,18}\d\b/g,
]);

/** Luhn check for a candidate card number (digits only). */
export function luhnValid(digits) {
  const raw = String(digits || "").replace(/\D/g, "");
  if (raw.length < 13 || raw.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let at = raw.length - 1; at >= 0; at -= 1) {
    let value = raw.charCodeAt(at) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function scrubCardNumbers(text) {
  return text.replace(/\b(?:\d[ -]?){12,18}\d\b/g, (match) => (luhnValid(match) ? "[redacted]" : match));
}

/** Every stored value worth scrubbing, longest first so a prefix cannot win. */
export function secretValuesOf(secrets = []) {
  const values = new Set();
  for (const value of Array.isArray(secrets) ? secrets : []) {
    const clean = String(value ?? "").trim();
    if (clean.length >= 4) values.add(clean);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * Remove every known secret value and every token-shaped string from text.
 * Idempotent: scrubbing scrubbed text changes nothing.
 */
export function scrubSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const value of secretValuesOf(secrets)) {
    out = out.split(value).join("[redacted]");
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  out = scrubCardNumbers(out);
  return out;
}

/** True when the text still holds a token shape or one of the known values. */
export function containsSecret(text, secrets = []) {
  const source = String(text ?? "");
  return scrubSecrets(source, secrets) !== source;
}

/** An in-memory store with the same shape as the file store. */
export function createMemorySecretStore(initial = {}) {
  const data = { ...(initial || {}) };
  return {
    get(name) { return Object.prototype.hasOwnProperty.call(data, name) ? data[name] : null; },
    set(name, value) { data[name] = String(value); return { name, stored: true }; },
    remove(name) { if (!(name in data)) return { name, removed: false }; delete data[name]; return { name, removed: true }; },
    list() { return { ...data }; },
  };
}

/**
 * The chat-facing store. `store` is `{ get, set, remove, list }`, sync and
 * outside the chat; values never reach the history, a log line or a bubble.
 */
export function createChatSecrets({ store }) {
  if (!store || typeof store.get !== "function") throw new Error("chat secrets: a store is required");
  const nameOf = (raw) => {
    const name = String(raw ?? "").trim();
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw new Error("chat secrets: a secret name is lowercase letters, digits, - or _");
    return name;
  };
  const all = () => {
    try {
      const listed = store.list();
      return listed && typeof listed === "object" ? Object.values(listed).map(String) : [];
    } catch { return []; }
  };
  return {
    put(name, value) {
      const id = nameOf(name);
      const secret = String(value ?? "");
      if (!secret.trim()) throw new Error("chat secrets: a value is required");
      if (/[\r\n]/.test(secret)) throw new Error("chat secrets: a secret is one line");
      store.set(id, secret);
      return { name: id, stored: true };
    },
    get(name) {
      const id = nameOf(name);
      const value = store.get(id);
      return value === null || value === undefined ? null : String(value);
    },
    remove(name) {
      const id = nameOf(name);
      return store.remove(id);
    },
    /** Replace `{{secret:name}}` with the stored value for the tool that needs it. */
    resolve(text) {
      return String(text ?? "").replace(/\{\{\s*secret:([a-z][a-z0-9_-]*)\s*\}\}/g, (_all, name) => {
        const value = store.get(name);
        if (value === null || value === undefined) throw new Error(`chat secrets: secret ${name} is not stored`);
        return String(value);
      });
    },
    scrub(text) {
      return scrubSecrets(text, all());
    },
    contains(text) {
      return containsSecret(text, all());
    },
    /** A history turn ready to write: never holds a stored value or token shape. */
    historyTurn({ role = "user", text = "", day = "" } = {}) {
      const clean = scrubSecrets(String(text ?? ""), all());
      return { role: role === "assistant" ? "assistant" : "user", ...(day ? { day } : {}), text: clean, redacted: clean !== String(text ?? "") };
    },
  };
}

/** Convenience for a caller with no store yet. */
export function safeHistoryTurn({ role = "user", text = "", day = "", secrets = [] } = {}) {
  const source = String(text ?? "");
  const clean = scrubSecrets(source, secrets);
  return { role: role === "assistant" ? "assistant" : "user", ...(day ? { day } : {}), text: clean, redacted: clean !== source };
}
