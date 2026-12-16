/* ---------------------------------------------------------------------------
   Memory that lasts: facts kept word for word, found by meaning, forgotten on
   request.

   A fact is one line in `memory/facts.jsonl`. The file is a journal: nothing is
   ever rewritten in place, and the state is a fold over its records.

     {"op":"save","id":"f-0001","day":"2026-12-13","who":"andy","text":"…"}
     {"op":"replace","id":"f-0001","by":"f-0002"}
     {"op":"forget","id":"f-0002"}

   So a fact's words are never rewritten. A newer fact that replaces an older
   one adds a `replace` record: the older line stays in the file and is simply
   never read again. `forget` adds a record too, so a forgotten fact cannot come
   back from a re-read of the file or from the index.

   Search is offline and free: no model, no key, no network. The index is built
   in memory from the facts and from the passages of the memory files — BM25
   over tokens, plus cosine over character trigrams, plus a small synonym table
   written down here. A query answers in well under a millisecond at 1 000 facts
   and 10 000 passages (the number is measured by the test, not claimed).

   Rules held by the tests in `scripts/test-ava-autonomy.mjs`:

   - save is lossless: the text reads back byte for byte;
   - forget is total: a forgotten id is gone from search and from the notes;
   - the note list is idempotent and ordered: the same bytes twice, oldest
     first, and the order does not depend on the order of the journal's lines.
   --------------------------------------------------------------------------- */

/** The fact journal, relative to the repo root. */
export const FACTS_PATH = "memory/facts.jsonl";

/** The files a passage can come from. Adding one is the only wiring needed. */
export const PASSAGE_SOURCES = [
  "AVA.md",
  "memory/andy.md",
  "memory/rules.md",
  "memory/decisions.md",
  "memory/lessons.md",
  "knowledge/LESSONS.md",
];

/* ------------------------------------------------------------------ words --- */

/** Words that carry no meaning in a search. Dropped before indexing. */
const STOP = new Set(("a an the and or but if so of to in on at by for with from into over under " +
  "is are was were be been being it its this that these those there here as than then " +
  "do does did done have has had not no nor can could may might must shall should will would " +
  "i you he she they we me him her them us my your his their our").split(" "));

/**
 * The synonym table: each row is one meaning, first word is the canonical form.
 * It is written down here, not fetched, so a query costs nothing and the same
 * query gives the same answer on any machine.
 */
const SYNONYMS = [
  ["save", "store", "remember", "record", "keep"],
  ["forget", "delete", "remove", "drop", "purge"],
  ["fold", "compact", "compaction", "summarise", "summarize", "summary"],
  ["ask", "question", "query", "wonder"],
  ["bug", "fault", "defect", "break", "broken"],
  ["fix", "repair", "patch", "correct"],
  ["land", "ship", "merge", "push", "publish"],
  ["test", "check", "gate", "verify", "prove", "proof"],
  ["ledger", "roadmap", "row", "item"],
  ["rule", "policy", "ladder", "law"],
  ["tell", "announce", "report", "notify"],
  ["alone", "decide", "choice", "choose", "pick"],
  ["secret", "token", "key", "credential"],
  ["spend", "money", "pay", "paid", "cost", "price", "card"],
  ["fast", "quick", "speed", "faster", "slow"],
  ["delete", "erase", "wipe"],
  ["memory", "recall", "note", "fact"],
  ["repo", "repository", "tree", "codebase"],
  ["head", "commit", "sha", "revision"],
  ["file", "path", "module"],
  ["lesson", "trap", "mistake", "error"],
  ["stale", "old", "outdated", "wrong"],
  ["user", "person", "people", "human"],
  ["turn", "message", "chat", "thread"],
  ["build", "compile", "bundle"],
  ["time", "day", "date", "when"],
  ["start", "begin", "first"],
  ["end", "last", "final"],
];

const CANON = new Map();
for (const row of SYNONYMS) for (const word of row) if (!CANON.has(word)) CANON.set(word, row[0]);

/** One word, folded: lowercase, a light stem, then the synonym's own word. */
export function stem(word) {
  let w = String(word).toLowerCase();
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 5 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 5 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("es")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return CANON.get(w) || w;
}

/** The indexable words of a text, in order, repeats kept. */
export function tokens(text = "") {
  const out = [];
  for (const raw of String(text).toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || raw.length < 2) continue;
    if (STOP.has(raw)) continue;
    const word = stem(raw);
    if (STOP.has(word)) continue;
    out.push(word);
  }
  return out;
}

/** The character trigrams of a text, with counts: `he`, `hel`, `ell`, … */
export function trigrams(text = "") {
  const flat = ` ${String(text).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim()} `;
  const grams = new Map();
  for (let i = 0; i + 3 <= flat.length; i += 1) {
    const gram = flat.slice(i, i + 3);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return grams;
}

/** A stable 32-bit hash, as 8 hex digits. No dependency, no random seed. */
export function digest(text = "") {
  let hash = 0x811c9dc5;
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/* ----------------------------------------------------------------- facts --- */

const RECORD = ["save", "replace", "forget"];

/** Read the journal. A line that is not a record is a bug, and is named. */
export function parseJournal(text = "") {
  const records = [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, at) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`recall: line ${at + 1} of the fact journal is not JSON`);
    }
    if (!RECORD.includes(record.op)) throw new Error(`recall: line ${at + 1} has no known op`);
    records.push(record);
  });
  return records;
}

/**
 * The state a journal folds to: every fact, whether it is live, and why not.
 *
 * One pass over the lines, no records array in between: the note block is built
 * from this on every turn, so a second array of 1 000 objects is a cost a turn
 * does not need.
 */
/**
 * One journal line, read. A line with no backslash in it — the usual case, one
 * plain sentence — is sliced instead of parsed: `JSON.parse` on 1 000 lines was
 * half the block's cost. A line with an escape, a quote or a tab in it takes
 * the real parser, so the words are still exactly what was saved.
 */
function readLine(raw, at) {
  if (!raw.startsWith('{"op":"save"') || raw.indexOf("\\") !== -1) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new Error(`recall: line ${at + 1} of the fact journal is not JSON`);
    }
    if (!RECORD.includes(record.op)) throw new Error(`recall: line ${at + 1} has no known op`);
    return record;
  }
  const field = (key) => {
    const start = raw.indexOf(`"${key}":"`);
    if (start < 0) return "";
    const from = start + key.length + 4;
    const to = raw.indexOf('"', from);
    return to < 0 ? "" : raw.slice(from, to);
  };
  return { op: "save", id: field("id"), day: field("day"), who: field("who"), text: field("text") };
}

export function readJournal(text = "") {
  const facts = [];
  const byId = new Map();
  const gone = new Set();
  const replaced = new Map();
  // Whether the file is already in (day, id) order. A journal that only appends
  // is, so the note list skips its sort; one that is not is still sorted.
  let ordered = true;
  let lastDay = "";
  let lastNumber = -1;
  const body = String(text);
  // No carriage return in a file the journal writes, so do not pay a regex
  // over 120 kB every turn to look for one.
  const lines = (body.indexOf("\r") < 0 ? body : body.replace(/\r\n/g, "\n")).split("\n");
  for (let at = 0; at < lines.length; at += 1) {
    const raw = lines[at];
    if (!raw.trim()) continue;
    const record = readLine(raw, at);
    if (record.op === "save") {
      if (byId.has(record.id)) continue;
      const fact = { id: record.id, day: record.day || "", who: record.who || "", text: record.text ?? "" };
      const number = Number(String(fact.id).replace(/\D/g, "")) || 0;
      if (fact.day < lastDay || (fact.day === lastDay && number < lastNumber)) ordered = false;
      lastDay = fact.day;
      lastNumber = number;
      facts.push(fact);
      byId.set(fact.id, fact);
    } else if (record.op === "replace") {
      replaced.set(String(record.id), String(record.by || ""));
    } else if (record.op === "forget") {
      gone.add(String(record.id));
    }
  }
  if (replaced.size || gone.size) {
    for (const fact of facts) {
      if (replaced.has(fact.id)) fact.replacedBy = replaced.get(fact.id);
      if (gone.has(fact.id)) fact.gone = true;
    }
  }
  return { facts, byId, gone, replaced, ordered };
}

/** The facts a reader may still use: not replaced, not forgotten, in save order. */
export function liveFacts(text = "") {
  return readJournal(text).facts.filter((fact) => !fact.gone && !fact.replacedBy);
}

/** The next free id. Zero-padded, so ids sort as text and as numbers. */
export function nextFactId(records = []) {
  const top = records.reduce((max, record) => Math.max(max, Number(String(record.id || "").replace(/\D/g, "")) || 0), 0);
  return `f-${String(top + 1).padStart(4, "0")}`;
}

const line = (record) => JSON.stringify(record);
const append = (text, record) => {
  const body = String(text).replace(/\r\n/g, "\n");
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${line(record)}\n`;
};

/**
 * Save one fact, word for word.
 *
 * The same text saved again is not a second fact: the existing id comes back
 * and the journal does not grow, so the note list cannot hold it twice. The
 * words are stored as given — no trim, no case change, no tidy-up.
 */
export function saveFact(text, { text: fact, day = "", who = "", replaces = "" } = {}) {
  const state = readJournal(text);
  const words = String(fact ?? "");
  if (!words.trim()) throw new Error("recall: a fact needs words");
  // One fact is one line, so a fact with a break in it is refused, not folded.
  if (/[\r\n]/.test(words)) throw new Error("recall: a fact is one line, so it cannot hold a line break");
  const same = state.facts.find((entry) => !entry.gone && !entry.replacedBy && entry.text === words);
  if (same && !replaces) return { text, id: same.id, created: false };
  if (replaces && !state.byId.has(replaces)) throw new Error(`recall: no fact ${replaces} to replace`);
  const id = nextFactId(state.facts);
  let next = append(text, { op: "save", id, day, who, text: words });
  if (replaces) next = append(next, { op: "replace", id: replaces, by: id });
  return { text: next, id, created: true };
}

/**
 * Forget the given ids, facts and passages alike. Only those ids go; the count
 * says how many were there to forget. A forgotten id leaves a record, so the
 * fact cannot return when the file is read again.
 */
export function forgetIds(text, ids = []) {
  const state = readJournal(text);
  const wanted = [...new Set(ids.map(String).filter(Boolean))];
  let next = text;
  const forgotten = [];
  for (const id of wanted) {
    const known = state.byId.get(id);
    if (known && (known.gone || known.replacedBy)) continue;
    if (!known && !isPassageId(id)) throw new Error(`recall: no fact or passage ${id} to forget`);
    next = append(next, { op: "forget", id });
    forgotten.push(id);
  }
  return { text: next, forgotten, count: forgotten.length };
}

/** Whether an id names a passage (a memory file's paragraph), not a fact. */
export function isPassageId(id) {
  return /^p-[0-9a-f]{8}$/.test(String(id));
}

/**
 * The note list that goes in front of Ava every turn: the live facts, one per
 * line, oldest first, exactly as saved. The order is (day, id), never the
 * journal's line order, so the same state gives the same bytes.
 */
export function noteList(text = "") {
  const state = readJournal(text);
  const facts = state.facts.filter((fact) => !fact.gone && !fact.replacedBy);
  const seen = new Set();
  const lines = [];
  // The journal is read once. If it is already in (day, id) order — every journal
  // that only appends is — the sort is skipped, because it cost 0.24 ms a turn;
  // a file that is out of order is sorted the same way as before. No `Intl`.
  let ordered = facts;
  if (!state.ordered) {
    const number = (id) => Number(String(id).replace(/\D/g, "")) || 0;
    ordered = [...facts].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : number(a.id) - number(b.id)));
  }
  for (const fact of ordered) {
    if (seen.has(fact.text)) continue;
    seen.add(fact.text);
    lines.push(fact.text);
  }
  return lines;
}

/** The byte budget for the note block that goes in front of every turn. */
export const NOTE_CAP = 4096;

/** The open and close of the block, so a reader can find it and a test can too. */
export const NOTE_OPEN = "<ava-notes>";
export const NOTE_CLOSE = "</ava-notes>";

/** Bytes in a string as UTF-8, counted without building the bytes. */
export function utf8Length(text = "") {
  let bytes = 0;
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0xd800 || code >= 0xe000 ? 3 : 2;
  }
  return bytes;
}

/** One field of a journal line, by its key, without building the object. */
function sliceField(raw, key) {
  const start = raw.indexOf(`"${key}":"`);
  if (start < 0) return "";
  const from = start + key.length + 4;
  const to = raw.indexOf('"', from);
  return to < 0 ? "" : raw.slice(from, to);
}

/**
 * The newest live notes that fit `budget` bytes, read from the end of the
 * journal — the note block's own path, because the oldest notes are the ones
 * the cap drops anyway.
 *
 * Returns `null` when the file is not in (day, id) order, and the caller then
 * takes the full read. The pass that decides is one string scan, no objects.
 */
function tailNotes(text, budget, max = Infinity) {
  const body = String(text);
  const raw = (body.indexOf("\r") < 0 ? body : body.replace(/\r\n/g, "\n")).split("\n");
  const gone = new Set();
  const replaced = new Set();
  let ordered = true;
  let lastDay = "";
  let lastNumber = -1;
  let saves = 0;
  for (const line of raw) {
    if (!line) continue;
    if (line.startsWith('{"op":"forget"') || line.startsWith('{"op":"replace"')) {
      const id = sliceField(line, "id");
      if (!id) continue;
      (line.startsWith('{"op":"forget"') ? gone : replaced).add(id);
    } else if (line.startsWith('{"op":"save"')) {
      saves += 1;
      if (!ordered) continue;
      const day = sliceField(line, "day");
      const number = Number(sliceField(line, "id").replace(/\D/g, "")) || 0;
      if (day < lastDay || (day === lastDay && number < lastNumber)) ordered = false;
      lastDay = day;
      lastNumber = number;
    }
  }
  if (!ordered) return null;
  // Only fact ids count toward the note list: a forgotten passage is a passage.
  const dead = new Set([...gone, ...replaced].filter((id) => id.startsWith("f-")));
  const live = saves - dead.size;
  const seen = new Set();
  const kept = [];
  let used = utf8Length(NOTE_OPEN) + utf8Length("</ava-notes>\n") + 200;
  for (let at = raw.length - 1; at >= 0 && used < budget && kept.length < max; at -= 1) {
    const line = raw[at];
    if (!line || !line.startsWith('{"op":"save"')) continue;
    const id = sliceField(line, "id");
    if (gone.has(id) || replaced.has(id)) continue;
    const record = line.indexOf("\\") >= 0 ? JSON.parse(line) : null;
    const words = record ? String(record.text ?? "") : sliceField(line, "text");
    if (seen.has(words)) continue;
    const cost = utf8Length(words) + 1;
    if (used + cost > budget) break;
    used += cost;
    seen.add(words);
    kept.push(words);
  }
  return { lines: kept.reverse(), live, ordered: true };
}

/**
 * The block that goes into the prompt of every turn: the live facts, one per
 * line, oldest first, exactly as saved, inside a named fence.
 *
 * - No facts, no block: the answer is the empty string, never a bare header.
 * - A fixed byte budget. Past it the oldest notes are left out, because a note
 *   from yesterday is worth less than the one just saved, and the block says
 *   how many were left out — only when some were.
 * - Pure: the same journal gives the same bytes, whatever order its lines are
 *   in, because `noteList` sorts by (day, id).
 */
export function promptBlock(text = "", { cap = NOTE_CAP } = {}) {
  // The cheap path first: newest notes from the end of an ordered journal.
  const tailRead = cap >= 256 ? tailNotes(text, cap - 64) : null;
  const lines = tailRead ? tailRead.lines : noteList(text);
  const total = tailRead ? tailRead.live : lines.length;
  if (!lines.length) return "";
  const head = `${NOTE_OPEN}\nyour notes from earlier turns, one per line, oldest first.\n` +
    "read them each turn, and do not repeat them back unless the person asks what you remember.\n";
  const tail = `\n${NOTE_CLOSE}\n`;
  const render = (body) => {
    const dropped = total - body.length;
    const note = dropped ? `\n(${dropped} older note${dropped === 1 ? "" : "s"} left out to keep this under ${cap} bytes)` : "";
    return `${head}${body.join("\n")}${note}${tail}`;
  };
  // Fit the newest notes first: the note just saved matters more than the one
  // from last week. 80 bytes are held back for the line that names the drop.
  let used = utf8Length(head) + utf8Length(tail) + 80;
  const kept = [];
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const cost = utf8Length(lines[at]) + 1;
    if (used + cost > cap) break;
    used += cost;
    kept.push(lines[at]);
  }
  let body = kept.reverse();
  if (!body.length) return "";
  let block = render(body);
  // A very long left-out line can push the text past the cap; drop the oldest
  // note until it fits, so the promise is the bytes and not the estimate. If
  // even the newest note cannot fit, there is no block at all (never an
  // oversized one and never a bare header).
  while (utf8Length(block) > cap && body.length > 0) {
    body.shift();
    block = body.length ? render(body) : "";
  }
  return block;
}

/** How many notes `status.json` publishes. The site keeps the first 20. */
export const STATUS_NOTES = 20;

/**
 * The notes as `status.json` publishes them: the live facts, oldest first, one
 * string each, exactly as saved — no tags, no bullets, no duplicates.
 *
 * At most `limit` entries, the marker included. Past that, the newest notes are
 * kept and the oldest dropped, and the first line says how many went, in the
 * same words the prompt block uses. Below the cap there is no marker at all.
 */
export function notesForStatus(text = "", { limit = STATUS_NOTES } = {}) {
  if (limit < 1) return [];
  // Newest first from the end of an ordered journal, as the prompt block does:
  // only the entries that can be published are read.
  const tail = tailNotes(text, Number.MAX_SAFE_INTEGER, limit);
  const total = tail ? tail.live : noteList(text).length;
  const lines = tail ? tail.lines : noteList(text);
  if (!lines.length) return [];
  if (total <= limit) return tail ? lines : lines.slice(-limit);
  const kept = (tail ? lines : lines.slice(-(limit - 1))).slice(-(limit - 1));
  const dropped = total - kept.length;
  return [`(${dropped} older note${dropped === 1 ? "" : "s"} left out)`, ...kept];
}

/* -------------------------------------------------------------- passages --- */

/**
 * The passages of the memory files: one paragraph is one passage, id from its
 * own words, so an edit gives a new id and a forget stays forgotten.
 */
export function passages(files = {}) {
  const out = [];
  const seen = new Set();
  for (const path of Object.keys(files).sort()) {
    const body = String(files[path] ?? "").replace(/\r\n/g, "\n");
    for (const block of body.split(/\n\s*\n/)) {
      const text = block.trim();
      if (text.length < 24 || text.startsWith("<!--")) continue;
      const id = `p-${digest(text)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, kind: "passage", label: path, text });
    }
  }
  return out;
}

/* ----------------------------------------------------------------- index --- */

const K1 = 1.2;
const B = 0.75;
const MIN_SCORE = 0.16;

/**
 * Build the index over documents `{ id, kind, label, text }`.
 *
 * One pass over the words and one over the trigrams, so a query never scans
 * the documents: it walks the postings of its own words, and only falls back to
 * the trigram postings when too few documents share a word.
 */
export function buildIndex(docs = []) {
  const postings = new Map();
  const gramPost = new Map();
  const prepared = docs.map((doc, at) => {
    const words = tokens(`${doc.label || ""} ${doc.text || ""}`);
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    const grams = trigrams(doc.text || "");
    let norm = 0;
    for (const count of grams.values()) norm += count * count;
    return { doc, at, counts, grams, norm: Math.sqrt(norm), len: words.length };
  });
  let total = 0;
  for (const entry of prepared) {
    total += entry.len;
    for (const [word, count] of entry.counts) {
      if (!postings.has(word)) postings.set(word, []);
      postings.get(word).push([entry.at, count]);
    }
    for (const gram of entry.grams.keys()) {
      if (!gramPost.has(gram)) gramPost.set(gram, []);
      gramPost.get(gram).push(entry.at);
    }
  }
  // Flat arrays, because a query walks these: `{ ids, tfs }` per word is one
  // allocation per word instead of one object per posting.
  const flat = new Map();
  const idf = new Map();
  for (const [word, list] of postings) {
    const ids = new Int32Array(list.length);
    const tfs = new Float64Array(list.length);
    list.forEach(([at, tf], k) => { ids[k] = at; tfs[k] = tf; });
    flat.set(word, { ids, tfs });
    idf.set(word, Math.log(1 + (prepared.length - list.length + 0.5) / (list.length + 0.5)));
  }
  const n = prepared.length;
  return {
    docs: prepared,
    postings: flat,
    gramPost,
    idf,
    lens: Float64Array.from(prepared.map((entry) => entry.len)),
    scores: new Float64Array(n),
    stamp: new Int32Array(n),
    tick: 0,
    avg: n ? total / n : 0,
    n,
  };
}

/** Cosine between a query's trigrams and one document's trigrams. */
function cosine(entry, queryGrams, queryNorm) {
  if (!entry.norm || !queryNorm) return 0;
  let dot = 0;
  for (const [gram, count] of queryGrams) {
    const other = entry.grams.get(gram);
    if (other) dot += count * other;
  }
  return dot / (entry.norm * queryNorm);
}

/**
 * Search the index. Returns `{ id, kind, label, text, score }`, best first.
 *
 * Score is 0.65 × normalised BM25 plus 0.35 × trigram cosine, so a document
 * that shares the words and one that shares the letters both rank, and a
 * document below `min` is not returned at all.
 */
export function queryIndex(index, query = "", { limit = 8, min = MIN_SCORE } = {}) {
  const words = tokens(query);
  const queryGrams = trigrams(query);
  let queryNorm = 0;
  for (const count of queryGrams.values()) queryNorm += count * count;
  queryNorm = Math.sqrt(queryNorm);
  // No Map per query: a stamped score array, so a walk over the postings costs
  // no allocation and a document is stamped once however many words it shares.
  const { scores, stamp, lens, avg, docs } = index;
  index.tick += 1;
  const tick = index.tick;
  const candidates = [];
  for (const word of new Set(words)) {
    const posting = index.postings.get(word);
    if (!posting) continue;
    const weight = index.idf.get(word) || 0;
    const { ids, tfs } = posting;
    for (let k = 0; k < ids.length; k += 1) {
      const at = ids[k];
      if (stamp[at] !== tick) {
        stamp[at] = tick;
        scores[at] = 0;
        candidates.push(at);
      }
      const tf = tfs[k];
      scores[at] += (weight * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * lens[at]) / (avg || 1)));
    }
  }
  if (candidates.length < 6) {
    // Few shared words: let the letters find the rest. Two grams, intersected
    // when both exist, so a common trigram does not pull in every document.
    const longest = [...queryGrams.keys()].sort((a, b) => (queryGrams.get(b) - queryGrams.get(a)) || b.localeCompare(a)).slice(0, 2);
    const lists = longest.map((gram) => index.gramPost.get(gram) || []);
    const both = lists.length === 2 ? lists[0].filter((at) => lists[1].includes(at)) : [];
    const pool = both.length ? both : lists[0] || [];
    for (const at of pool) {
      if (stamp[at] !== tick) {
        stamp[at] = tick;
        scores[at] = 0;
        candidates.push(at);
      }
    }
  }
  if (!candidates.length) return [];
  let top = 0;
  for (const at of candidates) if (scores[at] > top) top = scores[at];
  // The letters are a bonus on the documents the words already found, so only
  // the strongest 64 pay for a cosine. A tie at the end still uses the letters.
  let shortlist = candidates;
  if (candidates.length > 64) {
    const floor = top * 0.25;
    shortlist = [];
    for (const at of candidates) if (scores[at] >= floor) shortlist.push(at);
    if (shortlist.length > 64) shortlist.length = 64;
  }
  const out = [];
  for (const at of shortlist) {
    const entry = docs[at];
    const score = 0.65 * (top ? scores[at] / top : 0) + 0.35 * cosine(entry, queryGrams, queryNorm);
    if (score < min) continue;
    const { id, kind, label, text, day, who } = entry.doc;
    out.push({ id, kind: kind || "fact", label: label || "", text, day: day || "", who: who || "", score });
  }
  out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return out.slice(0, limit);
}

/** The documents a memory search runs over: the live facts and the passages. */
export function memoryDocs(factsText = "", files = {}) {
  const state = readJournal(factsText);
  const facts = liveFacts(factsText).map((fact) => ({ ...fact, kind: "fact", label: `${fact.who || "someone"} ${fact.day || ""}`.trim() }));
  const kept = passages(files).filter((passage) => !state.gone.has(passage.id));
  return [...facts, ...kept];
}

/**
 * Search facts and passages together: the facts first when they are close, then
 * the passages. `forget` removes both, because both are documents here.
 */
export function searchMemory(factsText = "", files = {}, query = "", { limit = 6, min } = {}) {
  const docs = memoryDocs(factsText, files);
  const index = buildIndex(docs);
  const found = queryIndex(index, query, { limit, min });
  return found.map((hit) => ({ ...hit, kind: docs.find((doc) => doc.id === hit.id)?.kind || hit.kind }));
}

/* ------------------------------------------------- lasting preferences --- */

const ASK_PREFIX = /^\s*(?:please\s+)?(?:remember|keep\s+(?:this\s+)?in\s+mind|save\s+(?:this\s+)?(?:to\s+memory)?|note\s+(?:this\s+)?)[:,]?\s*(?:that\s+)?([\s\S]+)$/i;
const PREFERENCE = /\b(?:from now on|going forward|i\s+prefer|i\s+always|i\s+never|i\s+don't|i\s+do not|i\s+like|i\s+love|i\s+hate|i'?m allergic to|i\s+am allergic to|call me|my name is|my timezone is|my time zone is)\b/i;
const QUESTION_START = /^\s*(?:do|did|does|can|could|would|should|why|what|how|where|when|who|is|are|have|has)\b/i;

/**
 * Read a turn for something worth keeping for good.
 *
 * Two ways only: the person asked to remember it ("remember that ...",
 * "keep in mind ..."), or they stated a lasting preference ("from now on
 * ...", "I prefer ...", "call me ..."). A question is never a fact, and a
 * one-off instruction is not a preference.
 */
export function memoryIntent(text = "") {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 400 || /\?\s*$/.test(raw) || QUESTION_START.test(raw)) {
    return { shouldSave: false, reason: "none", fact: "" };
  }
  const asked = ASK_PREFIX.exec(raw);
  if (asked) {
    const fact = asked[1].trim();
    return fact.length >= 3 ? { shouldSave: true, reason: "request", fact } : { shouldSave: false, reason: "none", fact: "" };
  }
  if (PREFERENCE.test(raw)) {
    return { shouldSave: true, reason: "preference", fact: raw };
  }
  return { shouldSave: false, reason: "none", fact: "" };
}

/**
 * Save what a turn asked to remember, or what it said lasts. Idempotent: the
 * same words twice leave the journal byte-identical.
 */
export function rememberFromText(journal = "", text = "", { who = "", day = "", replaces = "", now = Date.now() } = {}) {
  const intent = memoryIntent(text);
  if (!intent.shouldSave) return { text: String(journal ?? ""), id: "", created: false, saved: false, reason: intent.reason, fact: "" };
  const when = day || new Date(Number(now) || Date.now()).toISOString().slice(0, 10);
  const out = saveFact(journal, { text: intent.fact, who, day: when, replaces });
  return { ...out, saved: out.created, reason: intent.reason, fact: intent.fact };
}
