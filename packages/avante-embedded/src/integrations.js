/* ---------------------------------------------------------------------------
   Integrations, read as data.

   `registry/integrations.json` is the one list. A bespoke client and an MCP
   server are the same shape here, so the Desktop OS list shows GitHub and a new
   MCP server side by side, and adding one is an edit to the JSON.

   Two rules this module enforces, because both are easy to get wrong:
   - an entry names its environment variables, never their values. A row that
     carries a value is a loud error here, not a leaked page later;
   - `publicView` is the only shape that leaves the process for `/api/integrations`,
     and it never carries a value, only a name and a boolean.
   --------------------------------------------------------------------------- */

const SECRETISH = /(token|secret|key|password|passwd|credential)/i;

/** A value where a name belongs: `sk-live-…`, `abc123`, or `NAME=value`. */
function looksLikeValue(text) {
  if (text.includes("=")) return true;
  if (/[a-z]/.test(text) && /[A-Z]/.test(text) && text.length > 24) return true;
  if (/[\s/]/.test(text)) return true;
  return false;
}

/** Check the whole registry before anything reads it. */
export function validateIntegrations(doc) {
  if (!doc || !Array.isArray(doc.integrations)) throw new Error("the registry has no integrations array");
  const seen = new Set();
  for (const [index, entry] of doc.integrations.entries()) {
    const where = `integrations[${index}]${entry && entry.id ? ` (${entry.id})` : ""}`;
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) throw new Error(`${where} has no id`);
    if (seen.has(entry.id)) throw new Error(`${where} is a duplicate id`);
    seen.add(entry.id);
    if (entry.kind !== "bespoke" && entry.kind !== "mcp") {
      throw new Error(`${where} has kind "${entry.kind}"; use bespoke or mcp`);
    }
    if (!Array.isArray(entry.scopes)) throw new Error(`${where} has no scopes array`);
    if (!Array.isArray(entry.env)) throw new Error(`${where} has no env array`);
    for (const name of entry.env) {
      if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
        throw new Error(`${where} names an env entry "${name}"; an env entry is a NAME in capitals, never a value`);
      }
      if (looksLikeValue(name)) throw new Error(`${where} looks like it carries a value, not a name`);
    }
    if (entry.kind === "mcp" && typeof entry.command !== "string") {
      throw new Error(`${where} is mcp and has no command`);
    }
    if (!Array.isArray(entry.actions)) throw new Error(`${where} has no actions array`);
  }
  return doc;
}

/** One entry by id, or null. */
export function findIntegration(doc, id) {
  validateIntegrations(doc);
  return doc.integrations.find((entry) => entry.id === id) || null;
}

/**
 * The shape `/api/integrations` and the Desktop OS list both read.
 *
 * `configured` says whether the variables the entry needs are present. It says
 * nothing about their values, and there is no field here that could carry one.
 */
export function publicView(doc, env = {}) {
  validateIntegrations(doc);
  return {
    version: doc.version ?? 1,
    integrations: doc.integrations.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      scopes: [...entry.scopes],
      env: [...entry.env],
      configured: entry.env.every((name) => Boolean(env[name])),
      health: entry.health ?? null,
      actions: [...entry.actions],
      ...(entry.kind === "mcp" ? { command: entry.command } : {}),
    })),
  };
}

/** True when the entry's environment is complete. */
export function isReady(entry, env = {}) {
  return entry.env.every((name) => Boolean(env[name]));
}
