/* ---------------------------------------------------------------------------
   The knowledge base.

   One entry is one thing learned: which module, the trap, the check that
   proves the fix, and a proof a reader can open — a commit, a run id or a URL.
   Entries live in `knowledge/LESSONS.md`, one block each:

     ## k-0001
     module: components/room07/Room07.js
     trap: ...
     check: ...
     proof: f2d4bb8f
     status: live

   The rules, in order:

   - Read before you touch. `before(entries, module)` returns the live lessons
     for a file or a directory, and a pass calls it before it edits.
   - A repeat is merged, not appended. `mergeLesson` folds a lesson whose
     module and trap already exist into the existing entry and keeps its id.
   - A lesson that stopped being true is marked stale, with the commit that
     made it stale: `status: stale 8a91ffc`. A stale entry is never returned by
     `before` or `search`.

   `render` is stable: same entries, same text, byte for byte, so a merge that
   learned nothing writes nothing.
   --------------------------------------------------------------------------- */

import { buildIndex, queryIndex } from "./recall.js";

/** Where the lesson base lives, relative to the repo root. */
export const LESSONS_PATH = "knowledge/LESSONS.md";

/** The fields every entry carries, in the order the file writes them. */
export const FIELDS = ["module", "trap", "check", "proof", "status"];

const HEADER = /^##\s+(k-\d{4,})\s*$/;
const LIVE = /^live$/i;
const STALE = /^stale(?:\s+(\S+))?$/i;

/** A stable key for the merge: the module and the trap, case and space folded. */
export function lessonKey(entry = {}) {
  const norm = (value) => String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
  return `${norm(entry.module)}|${norm(entry.trap)}`;
}

/** Parse the file. A block without a module or a trap is a broken entry, named. */
export function parseLessons(text = "") {
  const entries = [];
  let current = null;
  for (const raw of String(text).replace(/\r\n/g, "\n").split("\n")) {
    const head = raw.match(HEADER);
    if (head) {
      if (current) entries.push(current);
      current = { id: head[1], module: "", trap: "", check: "", proof: "", status: "live" };
      continue;
    }
    if (!current) continue;
    const at = raw.indexOf(":");
    if (at < 0) continue;
    const key = raw.slice(0, at).trim().toLowerCase();
    if (!FIELDS.includes(key)) continue;
    current[key] = raw.slice(at + 1).trim();
  }
  if (current) entries.push(current);
  for (const entry of entries) {
    if (!entry.module) throw new Error(`knowledge: ${entry.id} names no module`);
    if (!entry.trap) throw new Error(`knowledge: ${entry.id} names no trap`);
    if (!entry.proof) throw new Error(`knowledge: ${entry.id} has no proof to check it against`);
  }
  return entries;
}

/** One entry, in the file's own shape. Fields the entry does not carry are left out. */
export function renderEntry(entry = {}) {
  const lines = [`## ${entry.id}`];
  for (const field of FIELDS) {
    if (entry[field] === undefined || entry[field] === "") continue;
    lines.push(`${field}: ${String(entry[field]).replace(/\s*\n\s*/g, " ")}`);
  }
  return lines.join("\n");
}

/** The whole file: a lead paragraph, then entries by id. Same input, same bytes. */
export function renderLessons(entries = [], { lead = "" } = {}) {
  const ordered = [...entries].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  const body = ordered.map(renderEntry).join("\n\n");
  return `${lead.trim()}\n\n${body}\n`.replace(/\n{3,}/g, "\n\n");
}

/** Whether an entry is stale, and the commit that made it so. */
export function staleAt(entry = {}) {
  const match = String(entry.status || "").match(STALE);
  return match ? { stale: true, commit: match[1] || "" } : { stale: false, commit: "" };
}

/** Whether the module an entry names covers a path: the same file, or a folder above it. */
export function covers(entryModule, path) {
  const a = String(entryModule || "").replace(/^\.\//, "");
  const b = String(path || "").replace(/^\.\//, "");
  if (!a || !b) return false;
  const strip = (value) => value.replace(/\/$/, "");
  return a === b || b.startsWith(`${strip(a)}/`) || a.startsWith(`${strip(b)}/`);
}

/**
 * The lessons to read before touching a path: live ones only, the file's own
 * entries first, then the nearest folder. A stale entry is never returned.
 */
export function before(entries = [], path) {
  const live = entries.filter((entry) => !staleAt(entry).stale && covers(entry.module, path));
  return live.sort((a, b) => {
    const own = Number(covers(b.module, path)) - Number(covers(a.module, path));
    return own || a.module.length - b.module.length || a.id.localeCompare(b.id);
  });
}

/**
 * Search the live entries by meaning. The old filter demanded every word as a
 * substring; it is folded into one ranker with the memory search (BM25 over the
 * words plus cosine over the letters), so there is one way to find a thing and
 * a query that spells it differently still finds it. A stale entry is not a
 * document, so it can never be returned.
 */
export function search(entries = [], query = "", { limit = 8 } = {}) {
  const live = entries.filter((entry) => !staleAt(entry).stale);
  const docs = live.map((entry) => ({
    id: entry.id,
    kind: "lesson",
    label: entry.module,
    text: `${entry.module} ${entry.trap} ${entry.check} ${entry.proof}`,
  }));
  return queryIndex(buildIndex(docs), query, { limit }).map((hit) => live.find((entry) => entry.id === hit.id));
}

/** The next free id, zero-padded, so a merge and an append can share one counter. */
export function nextId(entries = []) {
  const top = entries.reduce((max, entry) => Math.max(max, Number(String(entry.id).replace(/\D/g, "")) || 0), 0);
  return `k-${String(top + 1).padStart(4, "0")}`;
}

const clean = (value) => String(value ?? "").replace(/\s*\n\s*/g, " ").trim();

/**
 * Add a lesson, or fold it into the one already there. A repeat keeps the
 * older id and takes the newer check and proof, because a repeat means the
 * trap came back and the newer proof is the one that still holds.
 */
export function mergeLesson(entries = [], lesson = {}) {
  const entry = {
    module: clean(lesson.module),
    trap: clean(lesson.trap),
    check: clean(lesson.check),
    proof: clean(lesson.proof),
    status: "live",
  };
  if (!entry.module || !entry.trap || !entry.proof) {
    throw new Error("knowledge: a lesson needs a module, a trap and a proof");
  }
  const key = lessonKey(entry);
  const at = entries.findIndex((existing) => lessonKey(existing) === key);
  if (at < 0) {
    return { entries: [...entries, { id: lesson.id || nextId(entries), ...entry }], merged: false, id: lesson.id || nextId(entries) };
  }
  const kept = { ...entries[at], ...entry, id: entries[at].id };
  const next = entries.map((existing, index) => (index === at ? kept : existing));
  return { entries: next, merged: true, id: kept.id };
}

/** Mark an entry stale, naming the commit that made it stale. */
export function staleLesson(entries = [], id, commit) {
  if (!commit) throw new Error("knowledge: a stale lesson names the commit that made it stale");
  let found = false;
  const next = entries.map((entry) => {
    if (entry.id !== id) return entry;
    found = true;
    return { ...entry, status: `stale ${commit}` };
  });
  if (!found) throw new Error(`knowledge: no lesson ${id} to mark stale`);
  return next;
}

/** How many live entries a module has — what a pass reports before it edits. */
export function countFor(entries = [], path) {
  return before(entries, path).length;
}

/** The status word a reader sees, without having to know the format. */
export function statusLine(entry = {}) {
  const stale = staleAt(entry);
  return stale.stale ? `stale since ${stale.commit || "an unnamed commit"}` : LIVE.test(entry.status || "live") ? "live" : "live";
}
