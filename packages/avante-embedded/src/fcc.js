/* ---------------------------------------------------------------------------
   Free Claude Code (FCC) — the engine's client for the local model router.

   FCC itself is AGPL-3.0-only and lives whole at `vendor/free-claude-code`.
   It runs as its own process on 127.0.0.1:8082. This module is MIT engine code:
   it only speaks HTTP to that process and never imports or copies FCC source.

   The rules this module holds, each with a test in `scripts/test-fcc.mjs`:

   - The fallback order is data: GLM first for coding, DeepSeek first for quick
     fixes, GPT 6 Luna as the rescue, Kimi K3 or DeepSeek V4 Pro for hard work,
     Muse Spark last. OpenRouter/FCC is the default lane; APINEX is optional and
     off by default behind `apinex.enabled` or `APINEX_ENABLED=1`. Local models
     stay last. A down provider moves to the next candidate once; there is no
     loop.
   - The APINEX lane accepts only free/ model ids. A paid or non-free id is
     refused before any request is sent, with one plain line.
   - APINEX allowance, rate-limit and 402 top-up errors fall back once and are
     cached for a short time so a spent allowance cannot cause a retry storm.
   - A missing key or a down router returns one plain line and a result, never a
     throw. A turn carries on without a model.
   - A stored key is redacted from the prompt, the result, the report and every
     error before a caller or a model sees it.
   - The model named in the report is the model the router named in its reply,
     not the model the engine asked for.
   - The balanced preset in `registry/models.json` is never written or changed.
   - All four FCC endpoint shapes are supported: Messages, Chat Completions,
     Responses (streaming) and Gemini generateContent.
   --------------------------------------------------------------------------- */

import { redactText, secretLeaks } from "./apps.js";

export const FCC_ENDPOINTS = Object.freeze(["messages", "chat", "responses", "gemini"]);
export const FCC_TASKS = Object.freeze(["coding", "quick", "default", "hard"]);
export const FCC_ROUTE_HINTS = Object.freeze(["strong", "fast", "cheap", "local"]);

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function fail(message) {
  throw new Error(`fcc config: ${message}`);
}

/** Validate the data the client trusts before it sends a turn. */
export function validateFccConfig(doc) {
  if (!doc || typeof doc !== "object") fail("no config object");
  const service = doc.service;
  if (!service || !LOOPBACK.has(String(service.host || ""))) fail("service.host must be a loopback name");
  if (!Number.isInteger(service.port) || service.port < 1024 || service.port > 65535) fail("service.port must be 1024–65535");
  for (const key of ["healthPath", "modelsPath"]) {
    if (typeof service[key] !== "string" || !service[key].startsWith("/")) fail(`service.${key} must be a path`);
  }
  for (const endpoint of FCC_ENDPOINTS) {
    if (typeof doc.endpoints?.[endpoint] !== "string" || !doc.endpoints[endpoint].startsWith("/")) fail(`endpoints.${endpoint} must be a path`);
  }
  const apinex = doc.apinex;
  if (!apinex || typeof apinex !== "object") fail("apinex lane config is required");
  for (const key of ["id", "name", "baseUrl", "baseUrlEnv", "keyEnv", "freePrefix", "statusPath"]) {
    if (typeof apinex[key] !== "string" || !apinex[key].trim()) fail(`apinex.${key} must be a string`);
  }
  if (!/^https?:\/\//.test(apinex.baseUrl)) fail("apinex.baseUrl must be an http or https URL");
  if (apinex.freePrefix !== "free/") fail("apinex.freePrefix must be free/");
  if (!Array.isArray(apinex.models) || apinex.models.length === 0) fail("apinex.models must not be empty");
  for (const model of apinex.models) {
    if (typeof model !== "string" || !model.startsWith(apinex.freePrefix)) fail(`apinex model ${model} must start with free/`);
  }
  if (!Number.isFinite(apinex.allowanceCacheMs) || apinex.allowanceCacheMs <= 0) fail("apinex.allowanceCacheMs must be positive");
  if (!apinex.statusPath.startsWith("/")) fail("apinex.statusPath must be a path");
  if (apinex.enabled !== undefined && typeof apinex.enabled !== "boolean") fail("apinex.enabled must be a boolean");
  if (apinex.enableEnv !== undefined && (typeof apinex.enableEnv !== "string" || !apinex.enableEnv.trim())) fail("apinex.enableEnv must be a string");
  if (!Array.isArray(doc.routes) || doc.routes.length === 0) fail("routes must not be empty");
  const ids = new Set();
  for (const route of doc.routes) {
    if (!route || typeof route.id !== "string" || !/^[a-z0-9][a-z0-9.-]*$/.test(route.id)) fail("a route needs a lowercase id");
    if (ids.has(route.id)) fail(`duplicate route ${route.id}`);
    ids.add(route.id);
    for (const key of ["name", "hint", "providerId", "keyEnv", "policyRole", "policyModel", "fccModel"]) {
      if (typeof route[key] !== "string" || !route[key].trim()) fail(`${route.id} needs ${key}`);
    }
    if (!FCC_ROUTE_HINTS.some((word) => route.hint.includes(word))) fail(`${route.id} hint must say strong, fast, cheap or local`);
    if (!route.fccModel.includes("/")) fail(`${route.id} fccModel needs a provider prefix`);
    if (route.providerId === apinex.id) {
      if (!route.fccModel.startsWith(apinex.freePrefix)) fail(`${route.id} APINEX model must start with free/`);
      if (!route.policyModel.startsWith(apinex.freePrefix)) fail(`${route.id} APINEX policyModel must start with free/`);
    }
  }
  if (!doc.fallbackOrder || typeof doc.fallbackOrder !== "object") fail("fallbackOrder is required");
  for (const task of FCC_TASKS) {
    const order = doc.fallbackOrder[task];
    if (!Array.isArray(order) || order.length === 0) fail(`fallbackOrder.${task} must not be empty`);
    if (new Set(order).size !== order.length) fail(`fallbackOrder.${task} repeats a route`);
    for (const id of order) if (!ids.has(id)) fail(`fallbackOrder.${task} names unknown route ${id}`);
  }
  if (doc.fallbackOrder.coding[0] !== "glm-5.3-flash") fail("coding must start from the GLM 5.3 Flash route");
  if (doc.fallbackOrder.quick[0] !== "deepseek-v4.1-flash") fail("quick must start from the DeepSeek V4.1 Flash route");
  if (doc.fallbackOrder.coding.at(-1) !== "apinex-muse-spark") fail("Muse Spark (APINEX) must be last for coding");
  if (!doc.fallbackOrder.hard.some((id) => id === "apinex-kimi-k3" || id === "apinex-deepseek-v4-pro")) fail("hard work must keep the Kimi K3 or DeepSeek V4 Pro lane");
  for (const task of FCC_TASKS) {
    if (doc.fallbackOrder[task].at(-1) !== "apinex-muse-spark") fail(`Muse Spark (APINEX) must be last for ${task}`);
  }
  const limits = doc.limits || {};
  for (const key of ["rateLimit", "rateWindowMs", "maxConcurrency", "maxAttemptsPerModel", "retryDelayMs", "requestTimeoutMs"]) {
    if (!Number.isFinite(limits[key]) || limits[key] <= 0) fail(`limits.${key} must be positive`);
  }
  if (!Array.isArray(doc.localProviders)) fail("localProviders must be an array");
  const localIds = new Set();
  for (const provider of doc.localProviders) {
    if (!provider || typeof provider.id !== "string" || localIds.has(provider.id)) fail("a local provider needs a unique id");
    if (ids.has(provider.id)) fail(`local provider ${provider.id} must stay last and not be a remote route`);
    localIds.add(provider.id);
    for (const key of ["name", "baseUrl", "modelsPath", "kind", "fccPrefix", "hint"]) {
      if (typeof provider[key] !== "string" || !provider[key].trim()) fail(`${provider.id} needs ${key}`);
    }
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(provider.baseUrl)) fail(`${provider.id} must be a localhost URL`);
    if (!provider.modelsPath.startsWith("/")) fail(`${provider.id}.modelsPath must be a path`);
  }
  if (!Array.isArray(doc.secrets?.providers)) fail("secrets.providers must be an array");
  for (const provider of doc.secrets.providers) {
    if (!provider || typeof provider.id !== "string" || typeof provider.env !== "string") fail("a secret provider needs id and env");
  }
  if (doc.routes.some((route) => route.providerId === apinex.id) && !doc.secrets.providers.some((provider) => provider.id === apinex.id)) {
    fail("secrets.providers must include the APINEX key provider");
  }
  return doc;
}

/** The task a prompt asks for. Short fixes are quick; code and paths are coding. */
export function classifyFccTask(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return "default";
  if (/\b(quick|typo|small fix|one[- ]line|hotfix|fast fix)\b/i.test(text)) return "quick";
  if (/\b(hard work|hard task|architecture|whole repo|spec|design doc)\b/i.test(text)) return "hard";
  if (/\b[\w-]+\.(?:m?[jt]sx?|rs|css|json|md|toml|ya?ml|py|sh)\b/.test(text)) return "coding";
  if (/(^|\s)\/[\w./-]+/.test(text)) return "coding";
  if (/\b(fix|patch|refactor|implement|test|commit|diff|rename|code)\b/i.test(text)) return "coding";
  return "default";
}

/** The ordered candidates for one task. The input is never mutated. */
export function fccRouteCandidates(config, { task = "default", prompt = "", env = {} } = {}) {
  const wanted = FCC_TASKS.includes(task) ? task : classifyFccTask(prompt);
  const order = config.fallbackOrder[wanted] || config.fallbackOrder.default;
  const routes = order.map((id) => config.routes.find((route) => route.id === id)).filter(Boolean);
  if (fccApinexEnabled(config, env)) return routes;
  return routes.filter((route) => route.providerId !== config.apinex?.id);
}

/** The provider record for a route, or null. */
export function fccProviderFor(config, route) {
  return config.secrets.providers.find((provider) => provider.id === route.providerId || provider.env === route.keyEnv) || null;
}

/** Normalize a secret map: provider id or env name -> one key or an array. */
export function fccSecretMap(secrets) {
  const out = {};
  if (!secrets || typeof secrets !== "object") return out;
  for (const [name, value] of Object.entries(secrets)) {
    const list = Array.isArray(value) ? value : value && Array.isArray(value.keys) ? value.keys : [value];
    const keys = list.map((key) => String(key ?? "").trim()).filter(Boolean);
    if (keys.length) out[name] = keys;
  }
  return out;
}

export function fccKeysFor(secrets, route) {
  const map = fccSecretMap(secrets);
  return map[route.providerId] || map[route.keyEnv] || [];
}

export function fccSecretValues(secrets) {
  return [...new Set(Object.values(fccSecretMap(secrets)).flat())].filter((value) => value.length >= 4);
}

/** A plain line for a missing provider key, with the connect step. */
export function fccMissingKeyLine(config, route) {
  const provider = fccProviderFor(config, route);
  const name = provider?.name || route.providerId;
  const connect = provider?.connect || `node scripts/ava-fcc.mjs key set ${route.providerId} --stdin`;
  return `fcc: no ${name} key; add one with: ${connect}; the turn continues without a model`;
}

/** A plain line for a router that is not running. */
export function fccRouterDownLine(config) {
  return `fcc: router is down at ${fccBaseUrl(config)}; start it with: ${config.service.startCommand}; the turn continues without a model`;
}

export function fccBaseUrl(config) {
  return `http://${config.service.host}:${config.service.port}`;
}

/** APINEX base URL from the environment, or the registry default. */
export function fccApinexBaseUrl(config, env = {}) {
  const raw = String(env?.[config.apinex.baseUrlEnv] || config.apinex.baseUrl || "").trim();
  return raw.replace(/\/+$/, "");
}

/** APINEX is an optional lane: off by default, on only by config flag or env. */
export function fccApinexEnabled(config, env = {}) {
  const name = config?.apinex?.enableEnv || "APINEX_ENABLED";
  const raw = env && typeof env === "object" ? env[name] : undefined;
  if (raw !== undefined && String(raw).trim() !== "") {
    return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
  }
  return config?.apinex?.enabled === true;
}

/** The hard guard: APINEX accepts only free/ model ids. Never sends a request. */
export function fccApinexGuard(config, model) {
  const id = String(model ?? "").trim();
  const prefix = config?.apinex?.freePrefix || "free/";
  if (!id || !id.startsWith(prefix)) {
    return {
      ok: false,
      code: "non_free_model",
      model: id,
      line: `fcc: refused APINEX model ${id || "(empty)"}: APINEX accepts only ${prefix} model ids; no request was sent`,
    };
  }
  return { ok: true, model: id };
}

/** One plain status line for APINEX: up/down, model it would use, allowance left. */
export function fccApinexStatusLine(status = {}) {
  const model = status.model || "none";
  const allowance = status.allowance === null || status.allowance === undefined ? "not reported" : String(status.allowance);
  const connect = status.connect || "node scripts/ava-fcc.mjs key set apinex --stdin";
  if (status.enabled === false) {
    return `apinex: parked (off by default); would use ${model} when enabled; set apinex.enabled or ${status.enableEnv || "APINEX_ENABLED"}=1; the turn uses FCC by default`;
  }
  if (!status.key) {
    return `apinex: down (no APINEX key); would use ${model}; add one with: ${connect}; the turn continues on the next lane`;
  }
  if (status.rateLimited) {
    const seconds = Math.max(1, Math.round((status.cacheMs || 0) / 1000));
    return `apinex: up · would use ${model} · allowance left: ${allowance} · rate/allowance limited (cached ${seconds}s); next lane used`;
  }
  if (!status.up) {
    return `apinex: down${status.status ? ` (HTTP ${status.status})` : ""} at ${status.baseUrl || "unknown"} · would use ${model} · allowance left: ${allowance}; the turn continues on the next lane`;
  }
  return `apinex: up · would use ${model} · allowance left: ${allowance}`;
}

/** Build one request for any of FCC's four endpoint shapes. */
export function fccEndpointRequest(config, {
  endpoint = "messages",
  model,
  prompt = "",
  messages = null,
  system = "",
  maxTokens = 2000,
  stream = true,
} = {}) {
  if (!FCC_ENDPOINTS.includes(endpoint)) throw new Error(`fcc: unknown endpoint ${endpoint}`);
  if (!model) throw new Error("fcc: a model is required");
  const turns = Array.isArray(messages) && messages.length
    ? messages.map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: String(message.content ?? "") }))
    : [{ role: "user", content: String(prompt) }];
  const headers = { "content-type": "application/json", accept: endpoint === "responses" ? "text/event-stream" : "application/json" };
  let path = config.endpoints[endpoint];
  let body;
  if (endpoint === "messages") {
    body = { model, max_tokens: maxTokens, messages: turns, ...(system ? { system } : {}) };
  } else if (endpoint === "chat") {
    body = { model, max_tokens: maxTokens, messages: [...(system ? [{ role: "system", content: system }] : []), ...turns], stream: false };
  } else if (endpoint === "responses") {
    // FCC's Responses adapter is streaming-only. The client always asks for SSE
    // and parses it into one text answer.
    body = { model, input: turns, max_output_tokens: maxTokens, stream: true, ...(system ? { instructions: system } : {}) };
  } else {
    path = path.replace("{model}", model);
    body = {
      contents: turns.map((turn) => ({ role: turn.role === "assistant" ? "model" : "user", parts: [{ text: turn.content }] })),
      generationConfig: { maxOutputTokens: maxTokens },
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    };
  }
  return {
    endpoint,
    method: "POST",
    url: `${fccBaseUrl(config)}${path}`,
    headers,
    body: JSON.stringify(body),
    responseType: endpoint === "responses" ? "text" : "json",
  };
}

function textFromParts(parts) {
  return (Array.isArray(parts) ? parts : []).map((part) => typeof part === "string" ? part : part?.text ?? "").join("");
}

function parseSse(text) {
  let answer = "";
  let model = null;
  let usage = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    let event;
    try { event = JSON.parse(raw); } catch { continue; }
    if (event?.model) model = event.model;
    if (event?.response?.model) model = event.response.model;
    if (event?.usage) usage = event.usage;
    if (event?.response?.usage) usage = event.response.usage;
    if (typeof event?.delta === "string" && /output_text\.delta|text\.delta/.test(String(event.type || ""))) answer += event.delta;
    else if (typeof event?.response?.output_text === "string") answer = event.response.output_text;
    else if (Array.isArray(event?.response?.output)) answer = textFromParts(event.response.output.flatMap((item) => item?.content || []));
    else if (Array.isArray(event?.output)) answer = textFromParts(event.output.flatMap((item) => item?.content || []));
  }
  return { text: answer.trim(), model, usage };
}

/** Read the text, model and usage from any FCC endpoint reply. */
export function fccParseResponse(endpoint, response) {
  const data = response?.json ?? null;
  const text = String(response?.text ?? "");
  if (endpoint === "responses") {
    if (data && typeof data === "object") {
      const answer = typeof data.output_text === "string"
        ? data.output_text
        : textFromParts((data.output || []).flatMap((item) => item?.content || []));
      return { text: answer.trim(), model: data.model || null, usage: data.usage || null };
    }
    return parseSse(text);
  }
  if (!data || typeof data !== "object") return { text: "", model: null, usage: null };
  if (endpoint === "messages") {
    return { text: textFromParts(data.content).trim(), model: data.model || null, usage: data.usage || null };
  }
  if (endpoint === "chat") {
    const choice = data.choices?.[0];
    const answer = choice?.message?.content ?? choice?.text ?? "";
    return { text: String(answer).trim(), model: data.model || null, usage: data.usage || null };
  }
  const candidate = data.candidates?.[0];
  return {
    text: textFromParts(candidate?.content?.parts || []).trim(),
    model: data.modelVersion || data.model || null,
    usage: data.usageMetadata || null,
  };
}

/** A plain one-line report. It names the answering model, never a guessed one. */
export function fccReportLine(result) {
  const model = result?.model || "not named by router";
  const note = result?.fallbackLine ? ` · ${result.fallbackLine}` : "";
  return `model: ${model} · route ${result?.route || "none"} · endpoint ${result?.endpoint || "none"}${note}`;
}

/** A bounded limiter: a sliding window and a concurrency bulkhead. */
export function createFccLimiter({
  rateLimit = 1,
  rateWindowMs = 2000,
  maxConcurrency = 2,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const starts = [];
  const waiting = [];
  let active = 0;
  let pumping = false;

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (active < maxConcurrency && waiting.length) {
        const start = waiting.shift();
        active += 1;
        start();
      }
    } finally {
      pumping = false;
    }
  }

  async function gate() {
    for (;;) {
      const at = now();
      while (starts.length && at - starts[0] >= rateWindowMs) starts.shift();
      if (starts.length < rateLimit) {
        starts.push(at);
        return;
      }
      await sleep(Math.max(1, starts[0] + rateWindowMs - now()));
    }
  }

  return {
    async run(fn) {
      await new Promise((resolve) => { waiting.push(resolve); pump(); });
      try {
        await gate();
        return await fn();
      } finally {
        active -= 1;
        pump();
      }
    },
    stats() { return { active, waiting: waiting.length, starts: starts.length }; },
  };
}

function defaultTransport(timeoutMs) {
  return async (request) => {
    const waitMs = Number(request.timeoutMs) > 0 ? Math.min(Number(request.timeoutMs), timeoutMs) : timeoutMs;
    const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(waitMs) : undefined;
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, headers: Object.fromEntries(response.headers.entries()), text, ...(json !== undefined ? { json } : {}) };
  };
}

function errorText(response, secrets) {
  const data = response?.json;
  const raw = data?.error?.message || data?.error || data?.detail || response?.text || (response?.status ? `HTTP ${response.status}` : "no reply");
  return redactText(String(raw).replace(/\s+/g, " ").trim().slice(0, 180), secrets);
}

function normalizeModel(entry) {
  return {
    id: String(entry?.id || entry?.name || ""),
    name: String(entry?.display_name || entry?.name || entry?.id || ""),
    provider: String(entry?.provider || entry?.owned_by || ""),
    providerModel: entry?.provider_model_ref || null,
  };
}

function localModelList(provider, payload) {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.data) ? payload.data
      : Array.isArray(payload?.models) ? payload.models
        : [];
  return rows.map((row) => {
    const id = String(row?.id || row?.name || row?.model || "").trim();
    return id ? {
      id,
      name: id,
      provider: provider.id,
      local: true,
      fccModel: `${provider.fccPrefix}/${id}`,
      hint: provider.hint,
    } : null;
  }).filter(Boolean);
}

function apinexAllowance(response) {
  const lower = {};
  for (const [key, value] of Object.entries(response?.headers || {})) lower[String(key).toLowerCase()] = value;
  const headerKeys = [
    ...Object.keys(lower).filter((key) => /allowance/.test(key) && /(remaining|left|available)/.test(key)),
    ...Object.keys(lower).filter((key) => /(ratelimit|rate-limit|rate_limit)/.test(key) && /remaining/.test(key)),
    "x-ratelimit-remaining",
    "x-ratelimit-remaining-tokens",
    "x-ratelimit-remaining-requests",
  ];
  for (const key of headerKeys) {
    const value = lower[key];
    if (value === undefined || value === null || value === "") continue;
    const number = Number(String(value).split("/")[0].trim());
    return Number.isFinite(number) ? number : String(value);
  }
  const data = response?.json;
  const candidates = [
    data?.allowance?.remaining,
    data?.allowance?.left,
    data?.allowance_remaining,
    data?.free_allowance?.remaining,
    data?.free_allowance?.left,
    data?.free_allowance_remaining,
    data?.usage?.allowance?.remaining,
    data?.data?.allowance?.remaining,
    data?.data?.free_allowance_remaining,
  ];
  for (const value of candidates) {
    if (value === undefined || value === null || value === "") continue;
    const number = Number(value);
    return Number.isFinite(number) ? number : String(value);
  }
  return null;
}

function isApinexAllowanceError(response, text) {
  if (response?.status === 429 || response?.status === 402) return true;
  return /allowance|quota|free[- ]?tier|rate.?limit|too many requests|insufficient.*(?:token|credit|allowance)|top[- ]?up|payment required|billing|unlock.*free tokens/i.test(String(text || ""));
}

/**
 * The client. `transport` is injectable so every branch is testable without a
 * live FCC process. The default transport is `fetch`.
 */
export function createFccClient({
  config,
  secrets = {},
  env = (typeof process !== "undefined" ? process.env : {}),
  transport = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = null,
} = {}) {
  validateFccConfig(config);
  const limitMs = timeoutMs || config.limits.requestTimeoutMs;
  const send = transport || defaultTransport(limitMs);
  const limiter = createFccLimiter({
    rateLimit: config.limits.rateLimit,
    rateWindowMs: config.limits.rateWindowMs,
    maxConcurrency: config.limits.maxConcurrency,
    now,
    sleep,
  });
  const envMap = env && typeof env === "object" ? env : {};
  const secretMap = fccSecretMap(secrets);
  const envKeys = (name) => {
    const raw = String(envMap[name] || "").trim();
    if (!raw) return [];
    if (raw.startsWith("[")) {
      try { return fccSecretMap({ value: JSON.parse(raw) }).value || []; } catch { /* plain key */ }
    }
    return [raw];
  };
  for (const provider of config.secrets.providers) {
    if ((secretMap[provider.id] || []).length || (secretMap[provider.env] || []).length) continue;
    const keys = envKeys(provider.env);
    if (keys.length) secretMap[provider.id] = keys;
  }
  const secretValues = fccSecretValues(secretMap);
  const apinexEnabled = () => fccApinexEnabled(config, envMap);
  const allowanceCache = { until: 0, reason: null, status: 0 };
  const apinexCacheMs = config.apinex.allowanceCacheMs;
  const apinexRoute = (task = "coding") => {
    const order = config.fallbackOrder[task] || config.fallbackOrder.coding || [];
    for (const id of order) {
      const route = config.routes.find((entry) => entry.id === id);
      if (route?.providerId === config.apinex.id) return route;
    }
    return config.routes.find((entry) => entry.providerId === config.apinex.id) || null;
  };
  const allowanceCached = () => Boolean(allowanceCache.reason) && now() < allowanceCache.until;
  const markAllowance = (reason, status) => {
    allowanceCache.reason = reason;
    allowanceCache.status = status || 429;
    allowanceCache.until = now() + apinexCacheMs;
  };

  async function request(req) {
    try {
      const response = await send(req);
      return response && typeof response === "object" ? response : { status: 0, error: "empty transport reply" };
    } catch (error) {
      return { status: 0, error: String(error?.code || error?.name || error?.message || error) };
    }
  }

  async function health() {
    const response = await request({ method: "GET", url: `${fccBaseUrl(config)}${config.service.healthPath}`, headers: { accept: "application/json" } });
    const up = response.status >= 200 && response.status < 300;
    return {
      ok: up,
      status: response.status || 0,
      line: up ? `fcc: up at ${fccBaseUrl(config)}` : fccRouterDownLine(config),
    };
  }

  async function listRouterModels() {
    const response = await request({ method: "GET", url: `${fccBaseUrl(config)}${config.service.modelsPath}`, headers: { accept: "application/json" } });
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, status: response.status || 0, models: [], line: response.status ? `fcc: model list failed (HTTP ${response.status})` : fccRouterDownLine(config) };
    }
    const rows = Array.isArray(response.json?.data) ? response.json.data : Array.isArray(response.json) ? response.json : [];
    const models = rows.map(normalizeModel).filter((model) => model.id);
    return { ok: true, status: response.status, models, line: `fcc: ${models.length} model${models.length === 1 ? "" : "s"} listed` };
  }

  async function discoverLocal() {
    const results = await Promise.all(config.localProviders.map(async (provider) => {
      const response = await request({ method: "GET", url: `${provider.baseUrl}${provider.modelsPath}`, headers: { accept: "application/json" } });
      if (response.status < 200 || response.status >= 300) {
        return {
          id: provider.id,
          name: provider.name,
          baseUrl: provider.baseUrl,
          up: false,
          models: [],
          line: response.status ? `${provider.name}: down (HTTP ${response.status}) at ${provider.baseUrl}` : `${provider.name}: down at ${provider.baseUrl}`,
        };
      }
      const models = localModelList(provider, response.json);
      return {
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        up: true,
        models,
        line: `${provider.name}: up, ${models.length} model${models.length === 1 ? "" : "s"} at ${provider.baseUrl}`,
      };
    }));
    return results;
  }

  async function apinexStatus({ task = "coding" } = {}) {
    const route = apinexRoute(task);
    const model = route?.fccModel || null;
    const fallbackRoute = route || { providerId: config.apinex.id, keyEnv: config.apinex.keyEnv };
    const provider = fccProviderFor(config, fallbackRoute);
    const keys = fccKeysFor(secretMap, fallbackRoute);
    const baseUrl = fccApinexBaseUrl(config, envMap);
    const base = {
      key: keys.length > 0,
      keys: keys.length,
      model,
      route: route?.id || null,
      baseUrl,
      connect: provider?.connect,
      cacheMs: apinexCacheMs,
      enabled: apinexEnabled(),
      enableEnv: config.apinex.enableEnv || "APINEX_ENABLED",
    };
    if (!base.enabled) {
      const status = { ...base, up: false, status: 0, allowance: null, rateLimited: false };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    if (!keys.length) {
      const status = { ...base, up: false, status: 0, allowance: null, rateLimited: false };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    if (allowanceCached()) {
      const status = {
        ...base,
        up: true,
        status: allowanceCache.status || 429,
        allowance: null,
        rateLimited: true,
        cacheMs: Math.max(0, allowanceCache.until - now()),
      };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    const response = await request({
      method: "GET",
      url: `${baseUrl}${config.apinex.statusPath}`,
      headers: { accept: "application/json", authorization: `Bearer ${keys[0]}` },
      timeoutMs: 4000,
    });
    if (response.status === 0) {
      const status = { ...base, up: false, status: 0, allowance: null, rateLimited: false };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    if (response.status === 429) {
      markAllowance("rate_limit", response.status);
      const status = { ...base, up: true, status: 429, allowance: apinexAllowance(response), rateLimited: true };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    if (response.status < 200 || response.status >= 300) {
      const status = { ...base, up: false, status: response.status, allowance: apinexAllowance(response), rateLimited: false };
      return { ...status, line: fccApinexStatusLine(status) };
    }
    const status = { ...base, up: true, status: response.status, allowance: apinexAllowance(response), rateLimited: false };
    return { ...status, line: fccApinexStatusLine(status) };
  }

  async function picker() {
    const healthLine = await health();
    const router = healthLine.ok ? await listRouterModels() : { ok: false, models: [], line: healthLine.line };
    const apinex = await apinexStatus({ task: "coding" });
    const listed = new Set(router.models.flatMap((model) => [model.id, model.providerModel].filter(Boolean)));
    const providers = config.secrets.providers
      .filter((provider) => config.routes.some((route) => route.providerId === provider.id || route.keyEnv === provider.env))
      .map((provider) => {
        const keys = secretMap[provider.id] || secretMap[provider.env] || [];
        return {
          id: provider.id,
          name: provider.name,
          keys: keys.length,
          line: keys.length
            ? `${provider.name}: key ready (${keys.length})`
            : `${provider.name}: no key; add one with: ${provider.connect}`,
        };
      });
    const models = config.routes.map((route) => {
      if (route.providerId === config.apinex.id) {
        const laneEnabled = apinex.enabled !== false;
        const available = Boolean(laneEnabled && apinex.key && apinex.up && !apinex.rateLimited);
        const why = !laneEnabled ? " (APINEX parked; off by default)" : !apinex.key ? " (no APINEX key)" : apinex.rateLimited ? " (APINEX rate/allowance limited)" : !apinex.up ? " (APINEX down)" : "";
        return {
          id: route.id,
          name: route.name,
          hint: route.hint,
          route: route.id,
          fccModel: route.fccModel,
          policyModel: route.policyModel,
          where: "apinex",
          available,
          line: `${route.name} — ${route.hint}${why}`,
        };
      }
      const available = Boolean(router.ok && (listed.has(route.fccModel) || listed.has(route.policyModel) || listed.has(route.id)));
      return {
        id: route.id,
        name: route.name,
        hint: route.hint,
        route: route.id,
        fccModel: route.fccModel,
        policyModel: route.policyModel,
        where: "router",
        available,
        line: `${route.name} — ${route.hint}${router.ok && !available ? " (not listed by router)" : router.ok ? "" : " (router down)"}`,
      };
    });
    const local = await discoverLocal();
    const localModels = local.flatMap((provider) => provider.models.map((model) => ({
      ...model,
      line: `${model.id} — ${provider.hint}`,
    })));
    const lines = [
      healthLine.line,
      ...providers.map((provider) => provider.line),
      apinex.line,
      ...models.map((model) => model.line),
      ...local.map((provider) => provider.line),
      ...localModels.map((model) => model.line),
    ];
    return { router: { up: healthLine.ok, line: healthLine.line, models: router.models }, apinex, providers, models, local, localModels, lines };
  }

  async function turn({
    prompt = "",
    messages = null,
    system = "",
    task = null,
    endpoint = "messages",
    model = null,
    maxTokens = 2000,
  } = {}) {
    const safePrompt = redactText(String(prompt ?? ""), secretValues);
    const safeSystem = redactText(String(system ?? ""), secretValues);
    const safeMessages = Array.isArray(messages)
      ? messages.map((message) => ({ role: message.role, content: redactText(String(message.content ?? ""), secretValues) }))
      : null;
    const wantedTask = task || classifyFccTask(safePrompt);
    const laneEnabled = apinexEnabled();
    let candidates;
    if (model) {
      const route = config.routes.find((entry) => [entry.id, entry.name, entry.fccModel, entry.policyModel].includes(model));
      const local = config.localProviders.flatMap((provider) => provider.models || []).find((entry) => entry.id === model);
      if (route?.providerId === config.apinex.id && !laneEnabled) {
        return {
          ok: false,
          code: "apinex_disabled",
          line: "fcc: APINEX lane is parked (off by default); enable it with apinex.enabled or APINEX_ENABLED=1; no request was sent",
          attempts: [],
        };
      }
      if (route) candidates = [route];
      else if (local) candidates = [{ ...local, providerId: local.provider, keyEnv: null }];
      else {
        return { ok: false, code: "unknown_model", line: `fcc: no model named ${redactText(model, secretValues)}; run: node scripts/ava-fcc.mjs picker`, attempts: [] };
      }
    } else {
      candidates = fccRouteCandidates(config, { task: wantedTask, prompt: safePrompt, env: envMap });
    }

    const attempts = [];
    const skipped = [];
    const usable = [];
    let refused = null;
    let missingApinex = false;
    let cachedApinex = false;
    for (const candidate of candidates) {
      if (candidate.providerId === config.apinex.id && !laneEnabled) {
        skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "lane_disabled" });
        continue;
      }
      if (candidate.providerId === config.apinex.id) {
        const guard = fccApinexGuard(config, candidate.fccModel);
        if (!guard.ok) {
          refused = { route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "non_free_model", ok: false, line: guard.line };
          skipped.push(refused);
          continue;
        }
      }
      const keys = candidate.keyEnv ? fccKeysFor(secretMap, candidate) : [];
      if (candidate.keyEnv && !keys.length) {
        skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "missing_key" });
        if (candidate.providerId === config.apinex.id) missingApinex = true;
        continue;
      }
      if (candidate.providerId === config.apinex.id && allowanceCached()) {
        cachedApinex = true;
        skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "allowance_cached" });
        continue;
      }
      usable.push(candidate);
    }
    if (!usable.length) {
      if (refused) {
        return { ok: false, code: "non_free_model", line: refused.line, attempts: [...skipped], skipped };
      }
      if (cachedApinex && !missingApinex) {
        return {
          ok: false,
          code: "allowance_cached",
          line: "fcc: APINEX allowance is cached and no next lane has a key; the turn continues without a model",
          attempts: [...skipped],
          skipped,
        };
      }
      const first = candidates[0];
      return {
        ok: false,
        code: "missing_key",
        line: fccMissingKeyLine(config, first),
        connect: fccProviderFor(config, first) || null,
        attempts: skipped,
      };
    }

    const retries = Math.max(0, Math.floor(config.limits.maxAttemptsPerModel) - 1);
    let lastError = "no attempt";
    let fallbackKind = missingApinex ? "apinex_missing_key" : null;
    if (cachedApinex) fallbackKind = "apinex_cached";
    for (const candidate of usable) {
      const isApinex = candidate.providerId === config.apinex.id;
      if (isApinex && !laneEnabled) {
        skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "lane_disabled" });
        continue;
      }
      if (isApinex && endpoint === "gemini") {
        skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "endpoint_unsupported" });
        continue;
      }
      let apinexKeys = [];
      if (isApinex) {
        const guard = fccApinexGuard(config, candidate.fccModel);
        if (!guard.ok) {
          refused = { route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "non_free_model", ok: false, line: guard.line };
          skipped.push(refused);
          lastError = guard.line;
          fallbackKind = fallbackKind || "apinex_refused";
          continue;
        }
        apinexKeys = fccKeysFor(secretMap, candidate);
        if (!apinexKeys.length) {
          missingApinex = true;
          fallbackKind = fallbackKind || "apinex_missing_key";
          skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "missing_key" });
          continue;
        }
        if (allowanceCached()) {
          cachedApinex = true;
          fallbackKind = "apinex_cached";
          skipped.push({ route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, error: "allowance_cached" });
          continue;
        }
      }
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        let requestSpec;
        if (isApinex) {
          const baseUrl = fccApinexBaseUrl(config, envMap);
          const inner = fccEndpointRequest(config, {
            endpoint,
            model: candidate.fccModel,
            prompt: safePrompt,
            messages: safeMessages,
            system: safeSystem,
            maxTokens,
          });
          const path = config.endpoints[endpoint].replace(/^\/v1/, "");
          const body = JSON.parse(inner.body);
          body.model = candidate.fccModel;
          requestSpec = {
            endpoint,
            method: "POST",
            url: `${baseUrl}${path}`,
            headers: { ...inner.headers, authorization: `Bearer ${apinexKeys[0]}` },
            body: JSON.stringify(body),
            responseType: inner.responseType,
            timeoutMs: Math.min(limitMs, 30000),
          };
        } else {
          requestSpec = fccEndpointRequest(config, {
            endpoint,
            model: candidate.fccModel,
            prompt: safePrompt,
            messages: safeMessages,
            system: safeSystem,
            maxTokens,
          });
        }
        const response = await limiter.run(() => request(requestSpec));
        if (response.status === 0) {
          if (isApinex) {
            attempts.push({
              route: candidate.id,
              model: candidate.fccModel,
              provider: candidate.providerId,
              status: 0,
              ok: false,
              error: "lane_down",
            });
            lastError = `APINEX is unreachable at ${fccApinexBaseUrl(config, envMap)}`;
            break;
          }
          return {
            ok: false,
            code: "router_down",
            line: fccRouterDownLine(config),
            attempts: [...attempts, { route: candidate.id, model: candidate.fccModel, provider: candidate.providerId, status: 0, ok: false, error: "router_down" }],
          };
        }
        const parsed = response.status >= 200 && response.status < 300 ? fccParseResponse(endpoint, response) : { text: "", model: null, usage: null };
        const ok = response.status >= 200 && response.status < 300 && Boolean(parsed.text);
        const error = ok ? null : response.status >= 200 && response.status < 300 ? "empty_reply" : `http_${response.status}`;
        attempts.push({
          route: candidate.id,
          model: candidate.fccModel,
          provider: candidate.providerId,
          status: response.status,
          ok,
          ...(error ? { error } : {}),
        });
        if (ok) {
          let fallbackLine = null;
          if (!isApinex) {
            if (fallbackKind === "apinex_rate_limit") fallbackLine = `APINEX rate limit/allowance hit; used ${candidate.id} (${candidate.providerId}) instead`;
            else if (fallbackKind === "apinex_missing_key") fallbackLine = `no APINEX key; used ${candidate.id} (${candidate.providerId}) instead`;
            else if (fallbackKind === "apinex_cached") fallbackLine = `APINEX allowance cached; used ${candidate.id} (${candidate.providerId}) instead`;
            else if (fallbackKind === "apinex_refused") fallbackLine = `non-free APINEX model refused; used ${candidate.id} instead`;
          }
          const result = {
            ok: true,
            text: redactText(parsed.text, secretValues),
            model: parsed.model ? redactText(parsed.model, secretValues) : null,
            requestedModel: candidate.fccModel,
            route: candidate.id,
            lane: candidate.providerId,
            endpoint,
            endpointUrl: requestSpec.url,
            usage: parsed.usage,
            attempts,
            skipped,
            ...(fallbackLine ? { fallbackLine } : {}),
          };
          return { ...result, line: fccReportLine(result) };
        }
        lastError = error === "empty_reply"
          ? (isApinex ? "APINEX returned no text" : "the router returned no text")
          : errorText(response, secretValues);
        if (isApinex) {
          if (isApinexAllowanceError(response, lastError)) {
            markAllowance(response.status === 429 ? "rate_limit" : "allowance", response.status);
            fallbackKind = "apinex_rate_limit";
            break;
          }
        }
        if (!RETRYABLE.has(response.status) || attempt >= retries) break;
        const retryAfter = Number(response.headers?.["retry-after"]);
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(5000, retryAfter * 1000) : config.limits.retryDelayMs);
      }
    }
    return {
      ok: false,
      code: "all_failed",
      line: `fcc: all ${attempts.length} attempt${attempts.length === 1 ? "" : "s"} failed; last: ${lastError}; the turn continues without a model`,
      attempts,
      skipped,
    };
  }

  return {
    config,
    health,
    listRouterModels,
    discoverLocal,
    apinexStatus,
    picker,
    turn,
    limiter,
    secretLeaks(text) { return secretLeaks(String(text), secretValues); },
  };
}
