/* ---------------------------------------------------------------------------
   Reminders that fire on his clock.

   `memory/reminders.jsonl`, append-only, one line per thing that happened:

     {"kind":"remind","id":"r-000001","chat":"main","text":"call mum","when":"2026-12-14T15:00:00+08:00","repeat":"none","created":"2026-12-14T09:00:00+08:00","fired":[]}
     {"kind":"fire","id":"r-000001","slot":"2026-12-14T15:00+08:00","day":"2026-12-14"}
     {"kind":"cancel","id":"r-000001","day":"2026-12-14"}

   - A reminder line is never rewritten, so `fired` is always `[]` on disk. What
     was sent is the `fire` lines below it, one per slot, which is why a second
     fire of the same slot writes nothing: the slot key is already there.
   - A cancel is a line too, so the file keeps what was asked and what was
     stopped.
   - Every time is Manila. `2026-12-14 15:00` is 15:00 in Asia/Manila, never
     15:00 UTC, and the answer does not move when the machine's `TZ` does:
     the wall clock is computed from the instant, not from the machine.
   - A repeat is the same five-field cron the jobs use, matched against the
     Manila wall clock.
   --------------------------------------------------------------------------- */

import { cronFieldMatches } from "./ai-cli.js";

/** Where the reminders live, relative to the repo root. */
export const REMINDERS_PATH = "memory/reminders.jsonl";

/** Manila, for a name in a message. The offset is fixed: no daylight saving. */
export const MANILA = "Asia/Manila";
export const MANILA_OFFSET_MINUTES = 8 * 60;
const OFFSET_MS = MANILA_OFFSET_MINUTES * 60000;
const MINUTE_MS = 60000;
const DAY_MS = 86400000;

/** The cron ranges, in field order: minute, hour, day, month, weekday. */
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

/* --------------------------------------------------------- Manila time --- */

/** The Manila wall clock of an instant, read off a shifted epoch. */
export function manilaFields(instant) {
  const d = new Date(Number(instant) + OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekday: d.getUTCDay(),
  };
}

const pad = (value, size = 2) => String(value).padStart(size, "0");

/** An instant as `2026-12-14T15:00:00+08:00`. */
export function manilaStamp(instant) {
  const f = manilaFields(instant);
  return `${f.year}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}:${pad(f.second)}+08:00`;
}

/** The slot key of an instant: its Manila minute, to the minute. */
export function manilaMinute(instant) {
  const f = manilaFields(instant);
  return `${f.year}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}+08:00`;
}

/** The instant of a Manila wall clock. Never the machine's zone. */
export function fromManila(year, month, day, hour = 0, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - OFFSET_MS;
}

/** The Manila minute an instant sits in, as an instant. */
export function minuteFloor(instant) {
  return Math.floor(instant / MINUTE_MS) * MINUTE_MS;
}

const CLOCK = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i;

/**
 * Read a time the way he says it, as a Manila instant.
 *
 *   `2026-12-14 15:00`   that Manila wall clock
 *   `2026-12-14T15:00`   the same
 *   `15:00` / `8:00pm`   the next time that clock shows it, Manila
 *   `…+08:00` / `…Z`     an explicit offset is honoured as written
 *
 * Returns 0 when the text is not a time.
 */
export function parseManila(input, now = Date.now()) {
  const text = String(input ?? "").trim().replace(/\s+/g, " ");
  if (!text) return 0;
  const explicit = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/.exec(text);
  if (explicit) {
    const [, y, mo, d, h, mi, s, zone] = explicit;
    if (zone && zone !== "+08:00") {
      const stamp = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s || 0));
      if (zone === "Z") return stamp;
      // An offset written out is honoured as written, so +08:00 means Manila.
      const [hours, minutes] = zone.slice(1).split(":");
      const sign = zone[0] === "-" ? -1 : 1;
      return stamp - sign * (Number(hours) * 60 + Number(minutes)) * MINUTE_MS;
    }
    return fromManila(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s || 0));
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day) return fromManila(Number(day[1]), Number(day[2]), Number(day[3]), 9, 0, 0);
  const clock = CLOCK.exec(text);
  if (!clock) return 0;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] || 0);
  const half = (clock[3] || "").toLowerCase();
  if (minute > 59 || hour > 23) return 0;
  if (half) {
    if (hour > 12) return 0;
    hour = (hour % 12) + (half === "pm" ? 12 : 0);
  }
  // The next time that clock shows it: strictly after now, so "at 3pm" said at
  // 3pm sharp is tomorrow, not a fire in the past.
  const here = manilaFields(now);
  let instant = fromManila(here.year, here.month, here.day, hour, minute);
  if (instant <= now) instant += DAY_MS;
  return instant;
}

/* ------------------------------------------------------------ the cron --- */

/**
 * A cron line as five sets of values, built once.
 *
 * A repeat is matched a minute at a time, and a minute at a time over a day is
 * 1 440 matches: parsing the fields with a regular expression on each one is what
 * made a 10 000-watcher beat crawl. The line is parsed once, then it is a lookup.
 */
const CRON_SETS = new Map();

export function cronSets(expression) {
  const key = String(expression || "").trim().replace(/\s+/g, " ");
  if (CRON_SETS.has(key)) return CRON_SETS.get(key);
  const fields = key.split(" ");
  let sets = null;
  if (fields.length === 5) {
    sets = fields.map((field, index) => {
      const [min, max] = RANGES[index];
      const values = new Set();
      for (let value = min; value <= max; value += 1) if (cronFieldMatches(field, value, [min, max])) values.add(value);
      return values;
    });
    if (sets.some((set) => set.size === 0)) sets = null;
  }
  if (CRON_SETS.size > 500) CRON_SETS.clear();
  CRON_SETS.set(key, sets);
  return sets;
}

/** True when a five-field cron line names this Manila minute. */
export function cronMatchesManila(expression, instant) {
  const sets = cronSets(expression);
  if (!sets) return false;
  const f = manilaFields(instant);
  return sets[0].has(f.minute) && sets[1].has(f.hour) && sets[2].has(f.day) && sets[3].has(f.month) && sets[4].has(f.weekday);
}

/** The first Manila minute a cron line names at or after `instant`. */
export function nextCronSlot(expression, instant, limitDays = 400) {
  const sets = cronSets(expression);
  if (!sets) return 0;
  let at = minuteFloor(instant);
  const end = at + limitDays * DAY_MS;
  while (at <= end) {
    const f = manilaFields(at);
    const dayMatches = sets[2].has(f.day) && sets[3].has(f.month) && sets[4].has(f.weekday);
    // A day the line does not name is skipped whole, an hour it does not name is
    // skipped whole: only the minutes inside a named hour are looked at one by one.
    if (!dayMatches) {
      at += DAY_MS - (at % DAY_MS);
      continue;
    }
    if (!sets[1].has(f.hour)) {
      at += 3600000 - (at % 3600000);
      continue;
    }
    if (!sets[0].has(f.minute)) {
      at += MINUTE_MS;
      continue;
    }
    return at;
  }
  return 0;
}

/* ---------------------------------------------------------- the journal --- */

/** One reminder line, written with its fields in one order. */
export function renderReminder(reminder = {}) {
  const record = {
    kind: "remind",
    id: String(reminder.id || ""),
    chat: String(reminder.chat || "main"),
    text: String(reminder.text ?? ""),
    ...(reminder.prompt ? { prompt: String(reminder.prompt) } : {}),
    when: String(reminder.when || ""),
    repeat: String(reminder.repeat || "none"),
    created: String(reminder.created || ""),
    fired: [],
  };
  if (!record.id) throw new Error("reminders: a reminder needs an id");
  if (!record.text.trim()) throw new Error("reminders: a reminder needs words");
  if (/[\r\n]/.test(record.text)) throw new Error("reminders: one reminder is one line");
  if (record.prompt && /[\r\n]/.test(record.prompt)) throw new Error("reminders: the prompt is one line");
  return JSON.stringify(record);
}

const appendLine = (text, line) => {
  const body = String(text ?? "");
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${line}\n`;
};

/** The `id` and `when` of a line without parsing it, when the line has them. */
function peek(line, key) {
  const at = line.indexOf(`"${key}":"`);
  if (at < 0) return "";
  const from = at + key.length + 4;
  const to = line.indexOf('"', from);
  return to < 0 ? "" : line.slice(from, to);
}

/**
 * The reminders in the journal, oldest first, each with what was sent.
 *
 * A line is read by its prefix first: only a `remind` line is parsed, and only
 * when it can still matter. That is what keeps `--due` cheap at 10 000 lines.
 */
export function reminderState(text = "") {
  const body = String(text ?? "");
  const raw = body ? body.split("\n") : [];
  const live = new Map();
  const firedBy = new Map();
  const cancelled = new Set();
  for (const line of raw) {
    if (!line) continue;
    if (line.startsWith('{"kind":"fire"')) {
      const id = peek(line, "id");
      const slot = peek(line, "slot");
      if (id && slot) {
        if (!firedBy.has(id)) firedBy.set(id, []);
        firedBy.get(id).push(slot);
      }
    } else if (line.startsWith('{"kind":"cancel"')) {
      cancelled.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"remind"')) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new Error("reminders: a reminder line is not JSON");
      }
      live.set(record.id, record);
    } else {
      throw new Error("reminders: a line is not a reminder, a fire or a cancel");
    }
  }
  return [...live.values()].map((record) => ({
    ...record,
    fired: firedBy.get(record.id) || [],
    cancelled: cancelled.has(record.id),
  }));
}

/** True when the reminder is live: not cancelled, and not already sent now. */
export function isLive(reminder) {
  return Boolean(reminder) && !reminder.cancelled;
}

/* ------------------------------------------------------------- the fire --- */

/**
 * When a reminder next fires, strictly after `after`.
 *
 * `none` fires at its one `when`; a repeat fires at the next cron slot. A
 * cancelled reminder never fires, and a slot already sent is not a slot again.
 */
export function nextSlot(reminder, after = Date.now()) {
  if (!isLive(reminder)) return 0;
  if (reminder.repeat && reminder.repeat !== "none") {
    let at = nextCronSlot(reminder.repeat, after + MINUTE_MS);
    for (let i = 0; i < 8 && at; i += 1) {
      if (!reminder.fired.includes(manilaMinute(at))) return at;
      at = nextCronSlot(reminder.repeat, at + MINUTE_MS);
    }
    return 0;
  }
  const when = Date.parse(reminder.when);
  if (!Number.isFinite(when)) return 0;
  if (when <= after) return 0;
  return reminder.fired.includes(manilaMinute(when)) ? 0 : when;
}

/**
 * The reminders due at `now`: each with the slot key to write.
 *
 * A repeat can have missed several slots (a heartbeat that waited), so every
 * slot at or before now and after the last one sent is returned, newest last,
 * capped so one long gap cannot empty a whole day of texts.
 */
export function dueReminders(text, now = Date.now(), { cap = 12, lookBackDays = 1 } = {}) {
  const body = String(text ?? "");
  if (!body) return [];
  const nowMinute = manilaMinute(now);
  const fired = new Set();
  const cancelled = new Set();
  const flat = [];
  const repeats = [];
  // One pass, by prefix. A `when` in Manila text sorts as text, so a line that
  // cannot be due is skipped without a parse; only the due ones are read in full.
  for (const line of body.split("\n")) {
    if (!line) continue;
    if (line.startsWith('{"kind":"fire"')) {
      const id = peek(line, "id");
      const slot = peek(line, "slot");
      if (id && slot) fired.add(`${id}|${slot}`);
    } else if (line.startsWith('{"kind":"cancel"')) {
      cancelled.add(peek(line, "id"));
    } else if (line.startsWith('{"kind":"remind"')) {
      const repeat = peek(line, "repeat");
      if (repeat && repeat !== "none") repeats.push(line);
      else flat.push(line);
    }
  }
  const due = [];
  for (const line of flat) {
    const when = peek(line, "when");
    if (!when) continue;
    const slot = `${when.slice(0, 16)}+08:00`;
    if (when.slice(0, 16) > nowMinute.slice(0, 16)) continue;
    const id = peek(line, "id");
    if (!id || cancelled.has(id) || fired.has(`${id}|${slot}`)) continue;
    const record = JSON.parse(line);
    due.push({ id, chat: record.chat, text: record.text, prompt: record.prompt || "", slot, at: Date.parse(when) });
  }
  for (const line of repeats) {
    const id = peek(line, "id");
    if (!id || cancelled.has(id)) continue;
    const record = JSON.parse(line);
    const from = Math.max(
      minuteFloor(Date.parse(record.created) || 0),
      minuteFloor(now) - lookBackDays * DAY_MS,
    );
    let at = nextCronSlot(record.repeat, from);
    let taken = 0;
    while (at && at <= now && taken < cap) {
      const slot = manilaMinute(at);
      if (!fired.has(`${id}|${slot}`)) {
        due.push({ id, chat: record.chat, text: record.text, prompt: record.prompt || "", slot, at });
        taken += 1;
      }
      at = nextCronSlot(record.repeat, at + MINUTE_MS);
    }
  }
  return due.sort((a, b) => a.at - b.at);
}

/**
 * Mark a slot sent: one `fire` line, and nothing when the slot is already
 * there. This is what a heartbeat that runs twice in one minute relies on.
 */
export function markFired(text, id, slot, now = Date.now()) {
  const body = String(text ?? "");
  const state = reminderState(body);
  const reminder = state.find((entry) => entry.id === id);
  if (!reminder) return { text: body, created: false, reason: "no such reminder" };
  if (reminder.cancelled) return { text: body, created: false, reason: "cancelled" };
  if (reminder.fired.includes(slot)) return { text: body, created: false, reason: "already sent" };
  const line = JSON.stringify({ kind: "fire", id, slot, day: manilaMinute(now).slice(0, 10) });
  return { text: appendLine(body, line), created: true, reason: "sent" };
}

/** Add a reminder: one line, its id, and the Manila instant it fires next. */
export function addReminder(text, { text: words, when, prompt = "", chat = "main", repeat = "none", now = Date.now() } = {}) {
  const body = String(text ?? "");
  const state = reminderState(body);
  const top = state.reduce((max, entry) => Math.max(max, Number(String(entry.id).replace(/\D/g, "")) || 0), 0);
  const at = typeof when === "number" ? when : parseManila(when, now);
  if (!at) throw new Error("reminders: that time is not a time");
  if (repeat && repeat !== "none" && !/^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s*$/.test(repeat)) throw new Error("reminders: a repeat is five cron fields");
  const id = `r-${String(top + 1).padStart(6, "0")}`;
  const line = renderReminder({ id, chat, text: words, prompt, when: manilaStamp(at), repeat: repeat || "none", created: manilaStamp(now) });
  const record = { kind: "remind", id, chat, text: words, prompt, when: manilaStamp(at), repeat: repeat || "none", created: manilaStamp(now), fired: [], cancelled: false };
  return { text: appendLine(body, line), id, at, next: nextSlot(record, now) };
}

/** When this reminder fires next, after `after`; 0 when none is left. */
export function nextFire(reminder, after = Date.now()) {
  return nextSlot(reminder, after);
}

/**
 * What a due reminder sends. With a prompt written when it was set, the wake
 * is that prompt followed by the reminder's words and Manila time, so Ava can
 * act on it; a reminder without a prompt keeps the plain one-line text.
 */
export function reminderWakeText(item = {}) {
  const when = String(item.slot || "").slice(0, 16).replace("T", " ");
  if (item.prompt && String(item.prompt).trim()) {
    return `${String(item.prompt).trim()}\n\nReminder: ${item.text || ""}${when ? `\n${when} Manila` : ""}`;
  }
  return `Reminder: ${item.text || ""}${when ? `\n${when} Manila` : ""}`;
}

/** Cancel a reminder: one line. The reminder stays, so the file keeps both. */
export function cancelReminder(text, id, now = Date.now()) {
  const body = String(text ?? "");
  const state = reminderState(body);
  const reminder = state.find((entry) => entry.id === id);
  if (!reminder) return { text: body, created: false, reason: "no such reminder" };
  if (reminder.cancelled) return { text: body, created: false, reason: "already cancelled" };
  return { text: appendLine(body, JSON.stringify({ kind: "cancel", id, day: manilaMinute(now).slice(0, 10) })), created: true, reason: "cancelled" };
}

/** Every problem with the journal, or none. `--check` is this function. */
export function checkReminders(text = "") {
  const problems = [];
  const seen = new Set();
  const ids = new Set();
  const lines = String(text ?? "").split("\n");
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
    if (record.kind === "remind") {
      if (!record.id || !record.text || !record.when) problems.push(`line ${at + 1} is missing a field`);
      if (ids.has(record.id)) problems.push(`line ${at + 1} repeats id ${record.id}`);
      ids.add(record.id);
      if (Number.isNaN(Date.parse(record.when))) problems.push(`line ${at + 1} has no readable when`);
      continue;
    }
    if (record.kind === "fire") {
      const key = `${record.id}|${record.slot}`;
      if (seen.has(key)) problems.push(`line ${at + 1} fires ${key} twice`);
      seen.add(key);
      continue;
    }
    if (record.kind !== "cancel") problems.push(`line ${at + 1} has no known kind`);
  }
  return problems;
}

/** A reminder as one line of a list: the next fire in Manila, said plainly. */
export function describeReminder(reminder, now = Date.now()) {
  const at = nextSlot(reminder, now);
  const state = reminder.cancelled ? "cancelled" : at ? `next ${manilaStamp(at).slice(0, 16).replace("T", " ")} Manila` : "done — no slot left";
  return `${reminder.id} · ${reminder.text} · ${reminder.repeat === "none" ? "once" : reminder.repeat} · ${state}`;
}

/**
 * A Telegram command, as text in and text out.
 *
 *   /remind 2026-12-14 15:00 call mum
 *   /remind 8:00pm standup
 *   /remind every 0 9 * * * check the repos
 *   /reminders
 *   /remind off r-000001
 *
 * The site calls this with the journal it holds; the reply already says the next
 * fire in Manila time.
 */
export function remindCommand(input, { text = "", now = Date.now(), chat = "main" } = {}) {
  const line = String(input ?? "").trim();
  const listed = /^\/reminders\b/i.exec(line);
  if (listed) {
    if (!text) return { reply: "No reminders yet. Add one like /remind 8:00pm standup.", text };
    const state = reminderState(text);
    const lines = state.map((reminder) => describeReminder(reminder, now));
    return { reply: [`${state.length} reminder(s), Manila time:`, ...lines].join("\n"), text };
  }
  const command = /^\/remind\b\s*(.*)$/i.exec(line);
  if (!command) return { reply: "That was not a /remind command.", text };
  const rest = (command[1] || "").trim();
  if (!rest) return { reply: "Say it like /remind 8:00pm standup, or /reminders, or /remind off r-000001.", text };
  const off = /^(?:off|stop|cancel)\s+(\S+)$/i.exec(rest);
  if (off) {
    const out = cancelReminder(text, off[1], now);
    return { reply: out.created ? `${off[1]} is off. It will not fire again.` : `No change: ${out.reason}.`, text: out.text };
  }
  const repeat = /^every\s+((?:\S+\s+){4}\S+)\s+(.+)$/i.exec(rest);
  if (repeat) {
    const out = addReminder(text, { text: repeat[2], when: now + MINUTE_MS, repeat: repeat[1].trim(), now, chat });
    const reminder = reminderState(out.text).find((entry) => entry.id === out.id);
    const next = nextSlot(reminder, now);
    return { reply: `${out.id} set: ${repeat[2]}, ${repeat[1].trim()} Manila.${next ? ` Next ${manilaStamp(next).slice(0, 16).replace("T", " ")} Manila.` : ""}`, text: out.text };
  }
  // The time is the longest prefix that reads as a time; the words are the rest.
  const words = rest.split(" ");
  for (let take = Math.min(words.length - 1, 3); take >= 1; take -= 1) {
    const at = parseManila(words.slice(0, take).join(" "), now);
    if (!at) continue;
    const said = words.slice(take).join(" ");
    const out = addReminder(text, { text: said, when: at, now, chat });
    return { reply: `${out.id} set: ${said}, ${manilaStamp(at).slice(0, 16).replace("T", " ")} Manila.`, text: out.text };
  }
  return { reply: "I need a time first: /remind 8:00pm standup, or /remind 2026-12-14 15:00 call mum.", text };
}
