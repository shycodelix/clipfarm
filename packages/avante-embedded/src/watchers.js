/* ---------------------------------------------------------------------------
   Watchers — a wake that comes from nothing at all.

   `memory/watchers.jsonl`, append-only, the same shape as reminders:

     {"kind":"order","id":"w-000001","label":"tell me when the deploy lands","prompt":"report the order's last reply","spec":"101","once":false,"created":"2026-12-14T09:00:00+08:00","stopped":false}
     {"kind":"schedule","id":"w-000002","label":"morning look","prompt":"say what moved","spec":"0 8 * * *","once":true,"created":"…","stopped":false}
     {"kind":"command","id":"w-000003","label":"tests","prompt":"report a red test","spec":"npm test","once":false,"created":"…","stopped":false}
     {"kind":"fire","id":"w-000001","slot":"order:101","detail":"…","day":"2026-12-14"}
     {"kind":"stop","id":"w-000001","day":"2026-12-14"}

   - A watcher line is never rewritten; `stopped` on disk stays `false`. What
     ended it is the `stop` line, so a cancelled watcher can never fire again.
   - A wake is a real turn: `wakeText()` gives the run the watcher's `prompt` and
     what fired. The run decides whether to text, with one convention:
     a reply of exactly `NO_REPLY` sends nothing, any other reply is sent.
   - `once` watchers stop themselves after one fire, by writing a `stop` line of
     their own. Repeating ones keep going until stopped.
   - A schedule is judged in Asia/Manila, and its slot key is the watcher id plus
     the Manila minute, so two beats in one minute are one wake.
   - An order or command wake is keyed by what ended: the order id, or the exit
     code and a short hash of the tail, so the same result written twice is one
     wake.
   --------------------------------------------------------------------------- */

import { spawnSync } from "node:child_process";

import { manilaMinute, manilaStamp, minuteFloor, nextCronSlot } from "./reminders.js";

/** Where the watchers live, relative to the repo root. */
export const WATCHERS_PATH = "memory/watchers.jsonl";

/** The things that can wake a run. */
export const WATCH_KINDS = ["order", "schedule", "command", "app", "job"];

/** The app events a watcher can name. An unknown event never fires. */
export const APP_WATCH_EVENTS = Object.freeze([
  "new-email", "new-event", "new-message", "new-issue", "new-commit", "new-pull", "new-run",
]);

/** How a running job can wake a watcher. */
export const JOB_OUTCOMES = Object.freeze(["finished", "failed", "stopped", "asking"]);

/** The one convention: exactly this reply means "nothing to say". */
export const NO_REPLY = "NO_REPLY";

/** How much of a command or an order tail a wake carries. */
export const TAIL_CAP = 2000;

/** How many lines of output a wake carries at most. */
export const TAIL_LINES = 40;

/** A command watcher is killed after five minutes. */
export const COMMAND_CAP_MS = 5 * 60000;

const MINUTE_MS = 60000;
const DAY_MS = 86400000;

/* --------------------------------------------------------------- the cuts --- */

// Half a pair is either a high surrogate at the end or a low one at the start.
const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;

/** The last `n` lines of a text, as one string. */
export function lastLines(text, n = TAIL_LINES) {
  const lines = String(text ?? "").split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

/**
 * The tail of an output, cut to `cap` characters, unicode intact.
 *
 * The newest words are the ones worth keeping, so the cut takes from the front.
 * A cut never splits a surrogate pair: half a letter is not a letter.
 */
export function cutTail(text, cap = TAIL_CAP) {
  const flat = String(text ?? "");
  if (flat.length <= cap) return flat;
  let start = flat.length - cap;
  // A low surrogate at the cut is the second half of a letter, so the cut moves
  // one character later and keeps the pair whole.
  if (isLow(flat.charCodeAt(start))) start += 1;
  else if (isHigh(flat.charCodeAt(start - 1))) start -= 1;
  return flat.slice(start);
}

/** A short stable hash of a text, for an event key. */
export function shortHash(text) {
  let hash = 0x811c9dc5;
  const body = String(text ?? "");
  for (let i = 0; i < body.length; i += 1) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").slice(0, 8);
}

/* ------------------------------------------------------------ the journal --- */

/** One watcher line, fields in one order. */
export function renderWatcher(watcher = {}) {
  const kind = String(watcher.kind || "");
  if (!WATCH_KINDS.includes(kind)) throw new Error("watchers: a kind is order, schedule, command, app or job");
  const record = {
    kind,
    id: String(watcher.id || ""),
    label: String(watcher.label || ""),
    prompt: String(watcher.prompt || ""),
    spec: String(watcher.spec ?? ""),
    ...(watcher.filters && typeof watcher.filters === "object" && !Array.isArray(watcher.filters) ? { filters: normalizeFilters(watcher.filters) } : {}),
    once: Boolean(watcher.once),
    created: String(watcher.created || ""),
    stopped: false,
  };
  if (!record.id) throw new Error("watchers: a watcher needs an id");
  if (!record.prompt.trim()) throw new Error("watchers: a watcher needs a prompt");
  if (!record.spec.trim()) throw new Error("watchers: a watcher needs a spec");
  if (kind === "app" && !/^[a-z0-9*]+:[a-z0-9*-]+$/.test(record.spec.trim())) {
    throw new Error("watchers: an app spec is app:event, for example gmail:new-email");
  }
  for (const value of Object.values(record)) {
    if (typeof value === "string" && /[\r\n]/.test(value)) throw new Error("watchers: one watcher is one line");
  }
  return JSON.stringify(record);
}

/** Narrow settings for an app watcher: scalar values or arrays of them. */
export function normalizeFilters(filters = {}) {
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new Error("watchers: filters must be an object");
  const out = {};
  for (const [rawKey, value] of Object.entries(filters)) {
    const key = String(rawKey || "").trim();
    if (!/^[a-z][a-z0-9_-]*$/.test(key)) throw new Error(`watchers: filter key ${rawKey} is not a field name`);
    const clean = (entry) => {
      if (typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean") return String(entry);
      throw new Error(`watchers: filter ${key} holds a string, number or true/false`);
    };
    if (Array.isArray(value)) out[key] = value.map(clean);
    else out[key] = clean(value);
  }
  return out;
}

/** Does an app event's fields match the watcher's narrow settings? */
export function filtersMatch(filters = {}, fields = {}) {
  for (const [key, wanted] of Object.entries(filters || {})) {
    if (!Object.prototype.hasOwnProperty.call(fields || {}, key)) return false;
    const have = String(fields[key] ?? "").trim().toLowerCase();
    const list = (Array.isArray(wanted) ? wanted : [wanted]).map((entry) => String(entry).trim().toLowerCase());
    if (!list.includes(have)) return false;
  }
  return true;
}

const appendLine = (text, line) => {
  const body = String(text ?? "");
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${line}\n`;
};

/** A field of a line, without parsing it. */
function peek(line, key) {
  const at = line.indexOf(`"${key}":"`);
  if (at < 0) return "";
  const from = at + key.length + 4;
  const to = line.indexOf('"', from);
  return to < 0 ? "" : line.slice(from, to);
}

/** The watchers in the journal, oldest first, each with what fired and the stop. */
export function watcherState(text = "") {
  const body = String(text ?? "");
  const live = new Map();
  const firedBy = new Map();
  const stopped = new Set();
  const paused = new Set();
  const tunes = new Map();
  for (const line of body ? body.split("\n") : []) {
    if (!line) continue;
    if (line.startsWith('{"kind":"fire"')) {
      const id = peek(line, "id");
      if (!id) continue;
      if (!firedBy.has(id)) firedBy.set(id, []);
      firedBy.get(id).push({ slot: peek(line, "slot"), detail: peek(line, "detail"), day: peek(line, "day") });
    } else if (line.startsWith('{"kind":"stop"')) {
      stopped.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"pause"')) {
      paused.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"resume"')) {
      paused.delete(peek(line, "id"));
    } else if (line.startsWith('{"kind":"tune"')) {
      const record = JSON.parse(line);
      tunes.set(record.id, { ...(tunes.get(record.id) || {}), ...(record.patch || {}) });
    } else if (line.startsWith('{"kind":"order"') || line.startsWith('{"kind":"schedule"') || line.startsWith('{"kind":"command"') || line.startsWith('{"kind":"app"') || line.startsWith('{"kind":"job"')) {
      const record = JSON.parse(line);
      live.set(record.id, record);
    } else {
      throw new Error("watchers: a line is not a watcher, a fire, a stop, a pause, a resume or a tune");
    }
  }
  return [...live.values()].map((record) => {
    const tuned = { ...record, ...(tunes.get(record.id) || {}) };
    return {
      ...tuned,
      watch: tuned.kind,
      fired: (firedBy.get(record.id) || []).map((entry) => entry.slot),
      cancelled: stopped.has(record.id),
      paused: paused.has(record.id) && !stopped.has(record.id),
    };
  });
}

/** True when the watcher can still fire. */
export function isLiveWatch(watcher) {
  return Boolean(watcher) && !watcher.cancelled && !watcher.paused;
}

/* ------------------------------------------------------------- the keys --- */

/**
 * The key of one fire, so a second write of the same event is nothing.
 *
 * An order arrives once, by its id. A command arrives with an exit code and a
 * tail, so the key is that pair, hashed short. A schedule arrives at a minute.
 */
export function eventKey(watcher, event = {}) {
  if (watcher.watch === "order") return `order:${String(event.orderId || "")}`;
  if (watcher.watch === "job") return `job:${String(event.jobId || "")}:${String(event.status || "finished")}`;
  if (watcher.watch === "app") {
    const id = String(event.id || shortHash(cutTail(event.detail || "", TAIL_CAP)));
    return `app:${String(event.app || "")}:${String(event.event || "")}:${id}`;
  }
  if (watcher.watch === "command") return `cmd:${Number(event.exitCode ?? 0)}:${shortHash(cutTail(event.tail, TAIL_CAP))}`;
  return manilaMinute(Number(event.at ?? Date.now()));
}

/** A job's ending, from an explicit status, its exit code or a question in the tail. */
export function jobOutcome({ status = "", exitCode = 0, tail = "", question = "" } = {}) {
  const given = String(status || "").trim().toLowerCase();
  if (JOB_OUTCOMES.includes(given)) return given;
  const code = Number(exitCode);
  if (code === 124) return "stopped";
  if (Number.isFinite(code) && code !== 0) return "failed";
  if (String(question || "").trim() || /(?:^|\n)\s*(?:question|asks?|needs? (?:input|answer)|approval needed)\s*:/i.test(String(tail || ""))) return "asking";
  return "finished";
}

/** When a watcher fires next: a schedule in Manila time, or 0 for an event. */
export function nextWatchFire(watcher, now = Date.now()) {
  if (!watcher || watcher.kind !== "schedule" && watcher.watch !== "schedule") return 0;
  if (!isLiveWatch(watcher)) return 0;
  return nextCronSlot(watcher.spec, minuteFloor(now) + MINUTE_MS);
}

/* ------------------------------------------------------------ the journal --- */

/** Add a watcher: one line, its id, and the next fire for a schedule. */
export function addWatcher(text, { kind, spec, prompt, filters = null, label = "", once = false, now = Date.now() } = {}) {
  const body = String(text ?? "");
  const top = watcherState(body).reduce((max, entry) => Math.max(max, Number(String(entry.id).replace(/\D/g, "")) || 0), 0);
  const id = `w-${String(top + 1).padStart(6, "0")}`;
  const line = renderWatcher({ kind, id, label: label || String(prompt || "").slice(0, 60), prompt, spec, filters, once, created: manilaStamp(now) });
  const record = JSON.parse(line);
  return { text: appendLine(body, line), id, next: nextWatchFire({ ...record, watch: kind, fired: [], cancelled: false, paused: false }, now) };
}

/** Stop a watcher: one line. The watcher line stays, so the file keeps both. */
export function stopWatcher(text, id, now = Date.now()) {
  const body = String(text ?? "");
  const watcher = watcherState(body).find((entry) => entry.id === id);
  if (!watcher) return { text: body, created: false, reason: "no such watcher" };
  if (watcher.cancelled) return { text: body, created: false, reason: "already stopped" };
  return { text: appendLine(body, JSON.stringify({ kind: "stop", id, day: manilaMinute(now).slice(0, 10) })), created: true, reason: "stopped" };
}

/** Pause a watcher: one line, appended. It can be resumed without losing it. */
export function pauseWatcher(text, id, now = Date.now()) {
  const body = String(text ?? "");
  const watcher = watcherState(body).find((entry) => entry.id === id);
  if (!watcher) return { text: body, created: false, reason: "no such watcher" };
  if (watcher.cancelled) return { text: body, created: false, reason: "stopped" };
  if (watcher.paused) return { text: body, created: false, reason: "already paused" };
  return { text: appendLine(body, JSON.stringify({ kind: "pause", id, day: manilaMinute(now).slice(0, 10) })), created: true, reason: "paused" };
}

/** Resume a paused watcher: one line, appended. */
export function resumeWatcher(text, id, now = Date.now()) {
  const body = String(text ?? "");
  const watcher = watcherState(body).find((entry) => entry.id === id);
  if (!watcher) return { text: body, created: false, reason: "no such watcher" };
  if (watcher.cancelled) return { text: body, created: false, reason: "stopped" };
  if (!watcher.paused) return { text: body, created: false, reason: "not paused" };
  return { text: appendLine(body, JSON.stringify({ kind: "resume", id, day: manilaMinute(now).slice(0, 10) })), created: true, reason: "resumed" };
}

/** Retune a watcher's prompt or narrow settings: one tune line, never a rewrite. */
export function tuneWatcher(text, id, patch = {}, now = Date.now()) {
  const body = String(text ?? "");
  const watcher = watcherState(body).find((entry) => entry.id === id);
  if (!watcher) return { text: body, created: false, reason: "no such watcher" };
  if (watcher.cancelled) return { text: body, created: false, reason: "stopped" };
  const clean = {};
  if (patch.prompt !== undefined) {
    const prompt = String(patch.prompt || "").trim();
    if (!prompt) throw new Error("watchers: a prompt cannot be empty");
    if (/[\r\n]/.test(prompt)) throw new Error("watchers: one prompt is one line");
    clean.prompt = prompt;
  }
  if (patch.filters !== undefined) clean.filters = normalizeFilters(patch.filters);
  if (patch.label !== undefined) {
    const label = String(patch.label || "").trim();
    if (/[\r\n]/.test(label)) throw new Error("watchers: one label is one line");
    clean.label = label;
  }
  if (patch.once !== undefined) clean.once = Boolean(patch.once);
  if (!Object.keys(clean).length) return { text: body, created: false, reason: "no change" };
  return { text: appendLine(body, JSON.stringify({ kind: "tune", id, patch: clean, day: manilaMinute(now).slice(0, 10) })), created: true, reason: "tuned" };
}

/* ------------------------------------------------------------- the fires --- */

/**
 * The schedules due at `now`: each with its slot key.
 *
 * Read by prefix, like the reminders: a watcher that cannot be due is not
 * parsed. The slot is the Manila minute the schedule names.
 */
export function dueScheduleWatches(text, now = Date.now(), { cap = 12, lookBackDays = 1 } = {}) {
  const body = String(text ?? "");
  if (!body) return [];
  const nowMinute = manilaMinute(now);
  const fired = new Set();
  const stopped = new Set();
  const paused = new Set();
  const rows = [];
  for (const line of body.split("\n")) {
    if (!line) continue;
    if (line.startsWith('{"kind":"fire"')) {
      const id = peek(line, "id");
      if (id) fired.add(`${id}|${peek(line, "slot")}`);
    } else if (line.startsWith('{"kind":"stop"')) {
      stopped.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"pause"')) {
      paused.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"resume"')) {
      paused.delete(peek(line, "id"));
    } else if (line.startsWith('{"kind":"schedule"')) {
      rows.push(line);
    }
  }
  const due = [];
  for (const line of rows) {
    const id = peek(line, "id");
    if (!id || stopped.has(id) || paused.has(id)) continue;
    const record = JSON.parse(line);
    const from = Math.max(minuteFloor(Date.parse(record.created) || 0), minuteFloor(now) - lookBackDays * DAY_MS);
    let at = nextCronSlot(record.spec, from);
    let taken = 0;
    while (at && at <= now && taken < cap) {
      const slot = manilaMinute(at);
      if (!fired.has(`${id}|${slot}`)) {
        due.push({ id, watcher: record, slot, at, now: nowMinute });
        taken += 1;
      }
      at = nextCronSlot(record.spec, at + MINUTE_MS);
    }
  }
  return due.sort((a, b) => a.at - b.at);
}

/**
 * The watchers an end wakes: an order by its id, a command by its result.
 *
 * Called by the beat, and by the order finish path, so an order watcher fires
 * the moment its order ends rather than on the next beat.
 */
export function finishedWatches(text, { orderId = "", jobId = "", status = "", question = "", exitCode = 0, tail = "", now = Date.now() } = {}) {
  const body = String(text ?? "");
  if (!body) return [];
  const fired = new Set();
  const stopped = new Set();
  const paused = new Set();
  const rows = [];
  for (const line of body.split("\n")) {
    if (!line) continue;
    if (line.startsWith('{"kind":"fire"')) {
      const id = peek(line, "id");
      if (id) fired.add(`${id}|${peek(line, "slot")}`);
    } else if (line.startsWith('{"kind":"stop"')) {
      stopped.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"pause"')) {
      paused.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"resume"')) {
      paused.delete(peek(line, "id"));
    } else if (line.startsWith('{"kind":"order"') || line.startsWith('{"kind":"command"') || line.startsWith('{"kind":"job"')) {
      rows.push(line);
    }
  }
  const outcome = jobOutcome({ status, exitCode, tail, question });
  const wakes = [];
  for (const line of rows) {
    const id = peek(line, "id");
    if (!id || stopped.has(id) || paused.has(id)) continue;
    const record = JSON.parse(line);
    const isOrder = line.startsWith('{"kind":"order"');
    const isJob = line.startsWith('{"kind":"job"');
    if (isOrder && String(record.spec) !== String(orderId)) continue;
    if (isJob && (String(record.spec) !== String(jobId) || !jobId)) continue;
    const key = isOrder ? `order:${orderId}` : isJob ? `job:${jobId}:${outcome}` : `cmd:${Number(exitCode)}:${shortHash(cutTail(tail, TAIL_CAP))}`;
    if (fired.has(`${id}|${key}`)) continue;
    const event = isJob
      ? { jobId, exitCode, tail, status: outcome, question }
      : isOrder
        ? { orderId, exitCode, tail, status: outcome, question }
        : { orderId: "", exitCode, tail, status: outcome, question };
    wakes.push({ id, watcher: record, slot: key, at: now, event });
  }
  return wakes;
}

/** Wake the app watchers that match one incoming app event. */
export function appEventWatches(text, event = {}, now = Date.now()) {
  const body = String(text ?? "");
  if (!body) return [];
  const app = String(event.app || "").trim().toLowerCase();
  const name = String(event.event || "").trim().toLowerCase();
  if (!app || !name) return [];
  const fields = event.fields && typeof event.fields === "object" ? event.fields : {};
  const id = String(event.id || shortHash(cutTail(event.detail || JSON.stringify(fields), TAIL_CAP)));
  const slot = `app:${app}:${name}:${id}`;
  const wakes = [];
  for (const watcher of watcherState(body)) {
    if (watcher.watch !== "app" || !isLiveWatch(watcher)) continue;
    const [watchApp, watchEvent] = String(watcher.spec || "").toLowerCase().split(":");
    if (watchApp !== "*" && watchApp !== app) continue;
    if (watchEvent !== "*" && watchEvent !== name) continue;
    if (!filtersMatch(watcher.filters || {}, fields)) continue;
    if (watcher.fired.includes(slot)) continue;
    wakes.push({
      id: watcher.id,
      watcher,
      slot,
      at: now,
      event: { app, event: name, id, detail: String(event.detail || ""), fields },
    });
  }
  return wakes;
}

/** Append one fire, and a stop when the watcher is `once`. */
export function markWatched(text, wake, now = Date.now()) {
  const body = String(text ?? "");
  const watcher = wake.watcher || {};
  const slot = String(wake.slot || "");
  const detail = String(wake.detail ?? "");
  const fire = JSON.stringify({ kind: "fire", id: watcher.id || wake.id, slot, detail, day: manilaMinute(now).slice(0, 10) });
  let out = appendLine(body, fire);
  let stopped = false;
  // A `once` watcher writes its own stop line: one fire, then nothing.
  if (watcher.once) {
    out = appendLine(out, JSON.stringify({ kind: "stop", id: watcher.id || wake.id, day: manilaMinute(now).slice(0, 10) }));
    stopped = true;
  }
  return { text: out, stopped };
}

/* ---------------------------------------------------------------- the wake --- */

/** What a wake carries: the watcher's prompt, then what fired. */
export function wakeText(watcher, wake = {}) {
  const lines = [String(watcher.prompt || "").trim() || "Say what happened."];
  if (wake.event && wake.event.app) {
    const { app, event, id, detail } = wake.event;
    lines.push("", `What fired: ${app} ${event}${id ? ` (${id})` : ""}.`);
    if (String(detail || "").trim()) lines.push("Detail:", cutTail(String(detail), TAIL_CAP));
  } else if (wake.event && (Object.prototype.hasOwnProperty.call(wake.event, "orderId") || Object.prototype.hasOwnProperty.call(wake.event, "jobId") || watcher.watch === "command" || watcher.kind === "command")) {
    const { orderId, jobId, exitCode, tail, status = "", question = "" } = wake.event;
    const state = status || jobOutcome({ exitCode, tail, question });
    if (orderId) {
      const note = state !== "finished" ? ` (${state})` : "";
      lines.push("", `What fired: order ${orderId} ended with exit code ${exitCode}${note}.`);
    } else if (jobId) {
      lines.push("", `What fired: job ${jobId} woke as ${state} (exit code ${exitCode}).`);
    } else {
      lines.push("", `What fired: command ended as ${state} (exit code ${exitCode}).`);
    }
    if (String(question || "").trim()) lines.push("Question:", String(question).trim());
    const cut = cutTail(lastLines(tail, TAIL_LINES), TAIL_CAP);
    if (cut.trim()) lines.push("Last lines:", cut);
  } else {
    lines.push("", `What fired: the schedule's slot ${wake.slot} in Manila.`);
  }
  lines.push("", `If there is nothing worth saying, reply exactly ${NO_REPLY} and I will stay quiet.`);
  return lines.join("\n");
}

/** The one convention: exactly `NO_REPLY` is nothing to say. */
export function shouldSpeak(reply) {
  return String(reply ?? "").trim() !== NO_REPLY;
}

/* --------------------------------------------------------------- the check --- */

/** Every problem with the journal, or none. `--check` is this function. */
export function checkWatches(text = "") {
  const problems = [];
  const lines = String(text ?? "").split("\n");
  const ids = new Set();
  const stoppedAt = new Map();
  const fires = new Set();
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      problems.push(`line ${at + 1} is not JSON`);
      continue;
    }
    if (WATCH_KINDS.includes(record.kind)) {
      if (!record.id || !record.prompt || !record.spec) problems.push(`line ${at + 1} is missing a field`);
      if (ids.has(record.id)) problems.push(`line ${at + 1} repeats id ${record.id}`);
      if (record.kind === "app" && !/^[a-z0-9*]+:[a-z0-9*-]+$/.test(String(record.spec || ""))) problems.push(`line ${at + 1} has an app spec that is not app:event`);
      ids.add(record.id);
      continue;
    }
    if (record.kind === "stop") {
      if (!ids.has(record.id)) problems.push(`line ${at + 1} stops a watcher that has no line`);
      if (!stoppedAt.has(record.id)) stoppedAt.set(record.id, at);
      continue;
    }
    if (record.kind === "pause" || record.kind === "resume") {
      if (!ids.has(record.id)) problems.push(`line ${at + 1} ${record.kind}s a watcher that has no line`);
      continue;
    }
    if (record.kind === "tune") {
      if (!ids.has(record.id)) problems.push(`line ${at + 1} tunes a watcher that has no line`);
      if (!record.patch || typeof record.patch !== "object") problems.push(`line ${at + 1} tunes with no patch`);
      else {
        try { if (record.patch.filters !== undefined) normalizeFilters(record.patch.filters); }
        catch (error) { problems.push(`line ${at + 1} tunes with bad filters: ${error.message}`); }
      }
      continue;
    }
    if (record.kind === "fire") {
      // Every fire names a watcher with a line, and no fire comes after its stop.
      if (!ids.has(record.id)) problems.push(`line ${at + 1} fires a watcher that has no line`);
      const stop = stoppedAt.get(record.id);
      if (stop !== undefined && at > stop) problems.push(`line ${at + 1} fires after ${record.id} was stopped`);
      const key = `${record.id}|${record.slot}`;
      if (fires.has(key)) problems.push(`line ${at + 1} fires ${key} twice`);
      fires.add(key);
      continue;
    }
    problems.push(`line ${at + 1} has no known kind`);
  }
  return problems;
}

/** A watcher as one line of a list. */
export function describeWatcher(watcher) {
  const state = watcher.cancelled ? "stopped" : watcher.paused ? "paused" : watcher.once ? "once" : "repeating";
  const fires = watcher.fired.length;
  return `${watcher.id} · ${watcher.watch} · ${watcher.spec} · ${state} · ${fires} fire(s) · ${watcher.prompt}`;
}

/* ------------------------------------------------------------- the command --- */

/**
 * Run a watcher's command, once, with a five-minute cap.
 *
 * The result is written by the same process that started the command, so a wake
 * is never half-written: either the child ends (with its code and tail) or the
 * cap kills it and the code is 124. A command that outlives the beat is killed
 * by the cap, not left running behind a fire line.
 */
export function runCommand(spec, { cap = COMMAND_CAP_MS, cwd = process.cwd() } = {}) {
  const started = Date.now();
  const result = spawnSync(String(spec), { shell: true, cwd, encoding: "utf8", timeout: cap, maxBuffer: 8 * 1024 * 1024 });
  const timedOut = result.error && result.error.code === "ETIMEDOUT";
  const output = `${result.stdout || ""}${result.stderr || ""}`;
  return {
    exitCode: timedOut ? 124 : Number.isFinite(result.status) ? result.status : 1,
    tail: cutTail(lastLines(output, TAIL_LINES), TAIL_CAP),
    ms: Date.now() - started,
    timedOut: Boolean(timedOut),
  };
}
