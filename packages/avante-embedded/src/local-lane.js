/* ---------------------------------------------------------------------------
   The local model lane and the picker.

   A lane with provider type `local` runs on the person's own computer, not in
   the cloud: an OpenAI-compatible server at `http://127.0.0.1:8091/v1` by
   default, model `Qwen4-35B-A3B`, context 32768, vision off, and any key text
   accepted (the local server does not check it). It never needs a card or a
   cloud key.

   A health probe is `GET <baseUrl>/models` with a short timeout. When it fails
   the line is `local lane off` and the caller falls through to the free lanes
   at once — no retry loop, no hang, even if the probe never answers.

   Also here: the model picker entries (name, `local` tag, short use hint,
   effort on the send row), the Ava lane picker line (lane name, local/cloud,
   why picked), the no-silent-switch rule for a model the person picked, the
   machine chip row (`This computer` / other computers, disconnected says so
   and never pretends), and job routing (light chat and small edits to the
   light lane, coding and complex work to the coding lanes).

   Pure: transport, clock and machines are injected. Setup notes and the
   study-only credit for StephenLovino/qwen4-local-setup live in
   `docs/ava-local-models.md`; nothing from that guide was copied.
   --------------------------------------------------------------------------- */

import { replyText } from "./ai-cli.js";
import { classifyTask, namedFileCount } from "./policy.js";

export const LOCAL_PROVIDER_TYPE = "local";
export const LOCAL_DEFAULT_BASE_URL = "http://127.0.0.1:8091/v1";
export const LOCAL_DEFAULT_MODEL = "Qwen4-35B-A3B";
export const LOCAL_DEFAULT_CONTEXT = 32768;
export const LOCAL_ANY_KEY = "local";
export const LOCAL_HINTS = Object.freeze(["light", "reasoning", "fast code"]);
export const LOCAL_PRESET_ORDER = Object.freeze({
  light: Object.freeze(["light", "fast code", "reasoning"]),
  coding: Object.freeze(["fast code", "reasoning", "light"]),
});

const LOCAL_LANE_BASE = Object.freeze({
  type: LOCAL_PROVIDER_TYPE,
  baseUrl: LOCAL_DEFAULT_BASE_URL,
  model: LOCAL_DEFAULT_MODEL,
  contextLength: LOCAL_DEFAULT_CONTEXT,
  vision: false,
  apiKey: LOCAL_ANY_KEY,
  enabled: true,
});

/** The four lanes in Andy's screenshot; all share one local server. */
export const LOCAL_LANE_PRESETS = Object.freeze([
  Object.freeze({ id: "local-qwen4", name: "Qwen4 Light (local)", hint: "light", effort: "Medium" }),
  Object.freeze({ id: "local-qwen4-xhigh", name: "Qwen4 X-High (local)", hint: "reasoning", effort: "High" }),
  Object.freeze({ id: "local-qwen4-uncensored", name: "Qwen4 Uncensored (local)", hint: "reasoning", effort: "High" }),
  Object.freeze({ id: "local-qwen4-basalt", name: "Qwen4 Basalt (local)", hint: "fast code", effort: "Medium" }),
]);
export const LOCAL_LANES = LOCAL_LANE_PRESETS;
export const LOCAL_LANE_DEFAULT = Object.freeze({ ...LOCAL_LANE_BASE, ...LOCAL_LANE_PRESETS[0] });

/** A full local lane record from a partial one; defaults fill every field. */
export function localLaneFrom(partial = {}) {
  const lane = { ...LOCAL_LANE_DEFAULT, ...partial };
  lane.type = LOCAL_PROVIDER_TYPE;
  lane.baseUrl = String(lane.baseUrl || LOCAL_DEFAULT_BASE_URL).replace(/\/+$/, "");
  lane.model = String(lane.model || LOCAL_DEFAULT_MODEL);
  lane.apiKey = String(lane.apiKey || LOCAL_ANY_KEY);
  lane.contextLength = Number.isFinite(Number(lane.contextLength)) && Number(lane.contextLength) > 0 ? Math.trunc(Number(lane.contextLength)) : LOCAL_DEFAULT_CONTEXT;
  lane.vision = Boolean(lane.vision);
  lane.hint = LOCAL_HINTS.includes(lane.hint) ? lane.hint : "light";
  lane.effort = String(lane.effort || "Medium");
  lane.enabled = lane.enabled !== false;
  return lane;
}

/** Validate a local-lanes registry document. */
export function validateLocalLanes(doc) {
  if (!doc || !Array.isArray(doc.lanes) || doc.lanes.length === 0) throw new Error("local lanes: no lanes array");
  const ids = new Set();
  for (const [index, raw] of doc.lanes.entries()) {
    const where = `local lanes[${index}]${raw && raw.id ? ` (${raw.id})` : ""}`;
    if (!raw || typeof raw.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(raw.id)) throw new Error(`${where}: id must be lowercase letters, digits and -`);
    if (ids.has(raw.id)) throw new Error(`${where}: duplicate id`);
    ids.add(raw.id);
    if (raw.type !== LOCAL_PROVIDER_TYPE) throw new Error(`${where}: provider type must be "local"`);
    if (typeof raw.baseUrl !== "string" || !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/.test(raw.baseUrl)) {
      throw new Error(`${where}: baseUrl must be a localhost http URL`);
    }
    if (typeof raw.model !== "string" || !raw.model.trim()) throw new Error(`${where}: model id is required`);
    if (!Number.isFinite(Number(raw.contextLength)) || Number(raw.contextLength) <= 0) throw new Error(`${where}: contextLength must be positive`);
    if (typeof raw.vision !== "boolean") throw new Error(`${where}: vision must be true or false`);
    if (typeof raw.apiKey !== "string" || !raw.apiKey.length) throw new Error(`${where}: apiKey must be any non-empty text`);
    if (!LOCAL_HINTS.includes(raw.hint)) throw new Error(`${where}: hint must be light, reasoning or fast code`);
  }
  return doc;
}

function withTimeout(promise, ms, label) {
  let timer;
  let settled = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (!settled) reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    settled = true;
    clearTimeout(timer);
  });
}

function defaultTransport(timeoutMs) {
  return async (request) => {
    const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const response = await fetch(request.url, {
      method: request.method || "GET",
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, ...(json !== undefined ? { json } : {}) };
  };
}

/**
 * Health probe: GET <baseUrl>/models with a bounded wait. A transport that
 * never resolves is cut off by the timeout, so the caller never hangs.
 */
export async function probeLocalLane(laneInput, { transport = null, timeoutMs = 1200, fetch = null } = {}) {
  const lane = localLaneFrom(laneInput);
  const limit = Math.max(1, Number(timeoutMs) || 1200);
  const send = transport || fetch || defaultTransport(limit);
  const url = `${lane.baseUrl}/models`;
  try {
    const response = await withTimeout(
      Promise.resolve().then(() => send({
        method: "GET",
        url,
        headers: { accept: "application/json", authorization: `Bearer ${lane.apiKey}` },
      })),
      limit,
      "local lane probe",
    );
    const status = Number(response?.status || 0);
    if (status < 200 || status >= 300) {
      return { ok: false, lane: lane.id, status, line: "local lane off", reason: status ? `HTTP ${status}` : "unreachable", models: [] };
    }
    const rows = Array.isArray(response?.json) ? response.json : Array.isArray(response?.json?.data) ? response.json.data : [];
    const models = rows.map((row) => String(row?.id || row?.name || row?.model || "").trim()).filter(Boolean);
    if (models.length && !models.includes(lane.model)) {
      return { ok: false, lane: lane.id, status, line: "local lane off", reason: `model ${lane.model} not listed`, models };
    }
    return { ok: true, lane: lane.id, status, line: "local lane up", models, url };
  } catch (error) {
    return { ok: false, lane: lane.id, status: 0, line: "local lane off", reason: String(error?.message || error), models: [] };
  }
}

/**
 * The local client. `fallback(request)` is how free cloud lanes take over when
 * the local lane is off; the local failure line is always `local lane off`.
 */
export function createLocalLaneClient({
  lanes = [LOCAL_LANE_DEFAULT],
  transport = null,
  timeoutMs = 1200,
  fetch = null,
  fallback = null,
} = {}) {
  const list = (Array.isArray(lanes) ? lanes : [lanes]).map(localLaneFrom);
  const send = transport || fetch || defaultTransport(timeoutMs);

  const health = async ({ timeout = timeoutMs } = {}) => {
    const results = await Promise.all(list.filter((lane) => lane.enabled).map((lane) => probeLocalLane(lane, { transport: send, timeoutMs: timeout })));
    const ok = results.some((result) => result.ok);
    const line = !results.length || !ok
      ? "local lane off"
      : results.map((result) => `${result.lane}: ${result.ok ? "up" : "local lane off"}`).join("; ");
    return { ok, lanes: results, line };
  };

  const localTurn = async (lane, { prompt = "", messages = null, system = "", maxTokens = 1200, timeout = timeoutMs * 10 } = {}) => {
    const turns = Array.isArray(messages) && messages.length
      ? messages.map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: String(message.content ?? "") }))
      : [{ role: "user", content: String(prompt ?? "") }];
    const body = JSON.stringify({
      model: lane.model,
      messages: [...(system ? [{ role: "system", content: String(system) }] : []), ...turns],
      max_tokens: maxTokens,
      stream: false,
    });
    const response = await withTimeout(
      Promise.resolve().then(() => send({
        method: "POST",
        url: `${lane.baseUrl}/chat/completions`,
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${lane.apiKey || LOCAL_ANY_KEY}` },
        body,
      })),
      Math.max(1, Number(timeout) || timeoutMs),
      "local lane turn",
    );
    const status = Number(response?.status || 0);
    const text = replyText(response?.json || {});
    if (status < 200 || status >= 300 || !text) throw new Error(status ? `HTTP ${status}` : "unreachable");
    return { text, model: String(response?.json?.model || lane.model) };
  };

  const client = {
    lanes: list,
    health,
    async ask({
      prompt = "",
      messages = null,
      system = "",
      laneId = null,
      pinned = null,
      fallback: fallbackOverride = null,
      request = {},
    } = {}) {
      const wanted = pinned || laneId;
      let lane = null;
      if (wanted) {
        lane = list.find((entry) => entry.id === wanted || entry.model === wanted) || null;
        if (!lane) return { ok: false, code: "unknown_local_lane", line: `no local lane named ${wanted}; nothing else was swapped in`, pinned: wanted };
      } else {
        const routed = routeJob(prompt, { lanes: list });
        lane = routed.lanes[0] || list.find((entry) => entry.enabled) || null;
      }
      if (!lane || !lane.enabled) return { ok: false, code: "local_lane_off", line: "local lane off" };
      if (pinned && lane.id !== pinned && lane.model !== pinned) {
        return { ok: false, code: "model_switched", line: `${pinned} was pinned; ${lane.id} was not swapped in` };
      }
      const probe = await probeLocalLane(lane, { transport: send, timeoutMs });
      if (probe.ok) {
        try {
          const answer = await localTurn(lane, { prompt, messages, system });
          return {
            ok: true,
            text: answer.text,
            model: answer.model,
            lane: { id: lane.id, name: lane.name, type: LOCAL_PROVIDER_TYPE },
            local: true,
            runsOn: "person's own computer",
            line: `answered by ${answer.model} on the local lane (${lane.name}), on the person's own computer`,
          };
        } catch (error) {
          probe.ok = false;
          probe.reason = String(error?.message || error);
        }
      }
      const line = "local lane off";
      const cb = fallbackOverride || fallback;
      if (typeof cb === "function") {
        const next = await cb({ ...request, prompt, messages, system, localLine: line, localReason: probe.reason });
        const nextLine = next && typeof next === "object" && next.line ? next.line : "fell through to the free lanes";
        return {
          ...(next && typeof next === "object" ? next : { ok: true, text: String(next ?? "") }),
          localLine: line,
          fellThrough: true,
          localLane: lane.id,
          line: `${line}; ${nextLine}`,
        };
      }
      return { ok: false, code: "local_lane_off", line, localLine: line, fellThrough: false, localLane: lane.id, reason: probe.reason };
    },
  };
  return client;
}

/** A picker entry for any lane: local or cloud, name, tag, use hint, effort. */
export function pickerEntry(lane, { effort = null, kind = null } = {}) {
  const local = lane?.type === LOCAL_PROVIDER_TYPE || lane?.providerType === LOCAL_PROVIDER_TYPE || kind === "local";
  if (local) {
    const full = localLaneFrom(lane);
    return {
      id: full.id,
      name: full.name,
      tag: "local",
      hint: full.hint,
      effort: String(effort || full.effort || "Medium"),
      providerType: LOCAL_PROVIDER_TYPE,
      where: "person's own computer",
      why: "runs on the person's own computer",
      line: `${full.name} — local — ${full.hint}`,
    };
  }
  const roles = Array.isArray(lane?.roles) ? lane.roles : [];
  const hint = roles.includes("code-lead") ? "fast code" : roles.includes("deep-read") || roles.includes("escalation") ? "reasoning" : "light";
  const name = String(lane?.display || lane?.name || lane?.id || "cloud lane");
  const tag = lane?.tier === "free" ? "cloud · free" : "cloud";
  const level = String(effort || lane?.effort || "Medium");
  return {
    id: String(lane?.id || name),
    name,
    tag,
    hint,
    effort: level,
    providerType: "cloud",
    where: "cloud",
    why: `fills the ${roles.join(", ") || "lane"} job`,
    line: `${name} — ${tag} — ${hint}`,
  };
}

/** The send row: name, tag, use hint and the effort level in one line. */
export function sendRow(entry) {
  if (!entry) return "";
  return `${entry.name} · ${entry.tag} · ${entry.hint} · ${entry.effort}`;
}

/** The whole picker: local lanes first, then the cloud policy lanes. */
export function modelPicker({ lanes = [LOCAL_LANE_DEFAULT], policy = null, current = null, effort = "Auto" } = {}) {
  const localEntries = (Array.isArray(lanes) ? lanes : [lanes]).filter((lane) => lane && lane.enabled !== false).map((lane) => ({ ...pickerEntry(lane, { effort: effort === "Auto" ? null : effort }), current: current === lane.id }));
  const cloudEntries = (policy?.models || []).filter((lane) => lane.enabled).map((lane) => ({ ...pickerEntry(lane, { effort: effort === "Auto" ? null : effort }), current: current === lane.id }));
  const entries = [...localEntries, ...cloudEntries];
  const selected = entries.find((entry) => entry.current) || entries[0] || null;
  return {
    entries,
    selected: selected ? selected.id : null,
    selectedWhy: selected ? selected.why : "",
    sendRow: selected ? sendRow(selected) : "",
    lines: entries.map((entry) => `${entry.current ? "*" : " "} ${entry.line}${entry.current ? ` (selected; why: ${entry.why})` : ""}`),
  };
}

/** The Ava lane picker: lane name, local/cloud and why it was picked. */
export function lanePickLine(pick, { lanes = null } = {}) {
  if (!pick || pick.ok === false) return `lane: none (${pick?.reason || pick?.line || "no pick"})`;
  const lane = pick.lane || pick;
  const id = lane.id || lane.name || "lane";
  const local = lane.type === LOCAL_PROVIDER_TYPE || lane.providerType === LOCAL_PROVIDER_TYPE || pick.local === true || (Array.isArray(lanes) && lanes.some((entry) => entry.id === id && entry.type === LOCAL_PROVIDER_TYPE));
  const kind = local ? "local" : "cloud";
  const name = lane.name || lane.display || lane.model || lane.id || "lane";
  const why = Array.isArray(pick.reasons) && pick.reasons.length
    ? pick.reasons.join("; ")
    : pick.why || pick.reason || (local ? "runs on the person's own computer" : `fills the ${(lane.roles || []).join(", ") || "lane"} job`);
  return `${name} — ${kind} — why: ${why}`;
}

/** Never silently switch a model: a resolved lane must equal the pinned one. */
export function assertNoSilentSwitch({ pinned = null, resolved = null } = {}) {
  if (!pinned) return { ok: true };
  if (resolved === pinned) return { ok: true };
  return {
    ok: false,
    code: "model_switched",
    line: `${pinned} was pinned; ${resolved || "another model"} was not swapped in`,
  };
}

/** Where a job goes: light chat/small edits -> light lane; coding/complex -> coding lanes. */
export function routeJob(prompt = "", { lanes = [LOCAL_LANE_DEFAULT], task = null } = {}) {
  const list = (Array.isArray(lanes) ? lanes : [lanes]).map(localLaneFrom).filter((lane) => lane.enabled);
  const text = String(prompt ?? "");
  const classified = task || classifyTask(text);
  const smallEdit = classified === "code" && namedFileCount(text) <= 1 && (text.length <= 240 || /\b(typo|small|one[- ]line|rename|tidy|comment|quick)\b/i.test(text));
  const kind = classified === "text" || smallEdit ? "light" : "coding";
  const order = LOCAL_PRESET_ORDER[kind];
  const rank = (lane) => {
    const at = order.indexOf(lane.hint);
    return at < 0 ? order.length : at;
  };
  const sorted = [...list].sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  const hint = order.find((wanted) => sorted.some((lane) => lane.hint === wanted)) || order[0];
  return {
    kind,
    task: classified,
    hint,
    order: [...order],
    lanes: sorted,
    line: `${kind} work goes to the ${hint} lane (${sorted.map((lane) => `${lane.id}:${lane.hint}`).join(", ") || "no local lane"})`,
  };
}

/** The machine chip row: This computer and other computers, disconnected says so. */
export function machineChipRow({ machines = [], selected = "this" } = {}) {
  const list = Array.isArray(machines) && machines.length
    ? machines
    : [{ id: "this", name: "This computer", connected: true, thisComputer: true }];
  const hasThis = list.some((machine) => machine.thisComputer || machine.id === "this");
  const all = hasThis ? list : [{ id: "this", name: "This computer", connected: true, thisComputer: true }, ...list];
  const ordered = [...all].sort((a, b) => Number(Boolean(b.thisComputer || b.id === "this")) - Number(Boolean(a.thisComputer || a.id === "this")));
  const chips = ordered.map((machine) => {
    const thisComputer = Boolean(machine.thisComputer || machine.id === "this");
    const label = thisComputer ? "This computer" : String(machine.name || machine.id || "computer");
    const connected = machine.connected !== false;
    return {
      id: String(machine.id || label),
      label,
      connected,
      selected: String(machine.id || label) === String(selected) || (selected === "this" && thisComputer),
      line: connected ? `${label} — connected` : `${label} — disconnected; commands cannot run there`,
    };
  });
  return {
    chips,
    row: chips.map((chip) => `${chip.label}${chip.connected ? "" : " (disconnected)"}`).join(" · "),
    line: chips.map((chip) => chip.line).join("\n"),
  };
}

/** The machine selector: this machine only by default, disconnected says so. */
export function machineSelector({ machines = [], selected = "this" } = {}) {
  const row = machineChipRow({ machines, selected });
  const chosen = row.chips.find((chip) => chip.selected) || row.chips[0] || null;
  const defaultLine = "this machine only";
  const line = !chosen
    ? `no machine is connected; ${defaultLine}`
    : chosen.connected
      ? `commands run on ${chosen.label}; ${defaultLine}`
      : `${chosen.label} is disconnected; commands cannot run there`;
  return { ...row, selected: chosen ? chosen.id : "this", default: defaultLine, line };
}

/** Run a command on a machine only when it is connected; never pretend. */
export async function runOnMachine(machine, fn) {
  const name = machine?.name || machine?.id || (machine?.thisComputer ? "This computer" : "the machine");
  if (!machine || machine.connected === false) {
    return { ok: false, ran: false, line: `${name} is disconnected; the command did not run` };
  }
  if (typeof fn !== "function") return { ok: false, ran: false, line: "no command was given" };
  try {
    const result = await fn(machine);
    return { ok: true, ran: true, result, line: `ran on ${name}` };
  } catch (error) {
    return { ok: false, ran: true, line: `${name}: ${String(error?.message || error)}` };
  }
}
