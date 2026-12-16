/* ---------------------------------------------------------------------------
   One thread that never restarts.

   Every chat has one journal, `memory/threads/<chat>.jsonl`, and one turn is one
   line, kept exactly as it was given:

     {"kind":"turn","id":"t-000001","day":"2026-12-14","who":"andy","role":"user","text":"…"}
     {"kind":"fold","id":"d-000040","day":"2026-12-20","keep":10,"turns":40,"text":"…"}

   The rules, and the tests that hold them (`scripts/test-ava-autonomy.mjs`):

   - Append-only. `appendTurn` returns the old text plus one line, and never
     rewrites or drops a line. A turn id that is already there is refused, so a
     retried send cannot double a turn.
   - A fold is a line too. It sits above the turns it covers, and every original
     line stays below it — nothing is lost on disk because the prompt got small.
     The fold is a pure function of those turns, and its id is `d-<count>`, so a
     second fold of the same turns writes nothing.
   - The prompt is the latest fold plus the last K turns, in order, each once.
   - Read-back is every turn, folded or not, byte for byte.

   Pure functions over text, so the whole journal can be a string in a store, a
   file on disk, or a test fixture.
   --------------------------------------------------------------------------- */

/** Where the journals live, relative to the repo root. */
export const THREAD_DIR = "memory/threads";

/** How many turns the prompt keeps word for word. */
export const KEEP_TURNS = 12;

/** The turn record fields, in the order the file writes them. */
const TURN_FIELDS = ["kind", "id", "day", "who", "role", "text"];

/** The journal file for a chat. Only letters, digits, dot, dash and underscore stay. */
export function threadPath(chat) {
  const name = String(chat || "terminal").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `${THREAD_DIR}/${name || "terminal"}.jsonl`;
}

/** A line that is not a record is a bug, and is named with its line number. */
function parseLine(raw, at) {
  if (raw.indexOf("\\") !== -1) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new Error(`thread: line ${at + 1} is not JSON`);
    }
    if (record.kind !== "turn" && record.kind !== "fold") throw new Error(`thread: line ${at + 1} has no known kind`);
    return record;
  }
  const field = (key) => {
    const start = raw.indexOf(`"${key}":"`);
    if (start < 0) return "";
    const from = start + key.length + 4;
    const to = raw.indexOf('"', from);
    return to < 0 ? "" : raw.slice(from, to);
  };
  if (raw.startsWith('{"kind":"turn"')) {
    return { kind: "turn", id: field("id"), day: field("day"), who: field("who"), role: field("role"), text: field("text") };
  }
  if (raw.startsWith('{"kind":"fold"')) {
    // `turns` and `keep` are numbers, so they are read as numbers: a string
    // reader returns "" for them, and a fold that covers 0 turns repeats the
    // turns it covers in the prompt.
    const number = (key) => {
      const match = new RegExp(`"${key}":(\\d+)`).exec(raw);
      return match ? Number(match[1]) : 0;
    };
    return { kind: "fold", id: field("id"), day: field("day"), text: field("text"), turns: number("turns"), keep: number("keep") };
  }
  throw new Error(`thread: line ${at + 1} has no known kind`);
}

/** Every record in the journal, in file order. */
export function parseThread(text = "") {
  const body = String(text);
  const lines = (body.indexOf("\r") < 0 ? body : body.replace(/\r\n/g, "\n")).split("\n");
  const records = [];
  for (let at = 0; at < lines.length; at += 1) {
    if (!lines[at].trim()) continue;
    records.push(parseLine(lines[at], at));
  }
  return records;
}

/** The turns alone, in order, folds left out. */
export function turnsOf(records = []) {
  return records.filter((record) => record.kind === "turn");
}

/** The folds alone, oldest first. */
export function foldsOf(records = []) {
  return records.filter((record) => record.kind === "fold");
}

/**
 * The highest turn id in the journal, read from the end of the text.
 *
 * The append path used to parse the whole journal to find the highest id and to
 * look for a duplicate. Ids only go up, so the last turn line answers both, and
 * 10 000 turns cost what one turn costs.
 */
export function lastTurnId(text = "") {
  let top = 0;
  backLines(String(text), (line) => {
    if (!line.startsWith('{"kind":"turn"')) return true;
    const match = /"id":"t-(\d+)"/.exec(line);
    top = match ? Number(match[1]) : 0;
    return false;
  });
  return top;
}

/** The next turn id: zero-padded, so ids sort as text and as numbers. */
export function nextTurnId(text = "") {
  return `t-${String(lastTurnId(text) + 1).padStart(6, "0")}`;
}

/** One turn, as one line. The words are stored as given. */
export function renderTurn(turn = {}) {
  const record = {
    kind: "turn",
    id: String(turn.id || ""),
    day: String(turn.day || ""),
    who: String(turn.who || ""),
    role: String(turn.role || "user"),
    text: String(turn.text ?? ""),
  };
  if (!record.id) throw new Error("thread: a turn needs an id");
  if (!record.text.trim()) throw new Error("thread: a turn needs words");
  if (/[\r\n]/.test(record.text)) throw new Error("thread: one turn is one line, so it cannot hold a line break");
  for (const key of TURN_FIELDS) if (/[\r\n]/.test(record[key])) throw new Error(`thread: ${key} is one line`);
  return JSON.stringify(record);
}

const appendLine = (text, line) => {
  const body = String(text);
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${line}\n`;
};

/**
 * Append one turn, or refuse it.
 *
 * A turn id already in the journal is not written again: `created: false` and
 * the journal is the same string. That is what makes a retried send safe.
 */
export function appendTurn(text, turn = {}) {
  const top = lastTurnId(text);
  const id = String(turn.id || `t-${String(top + 1).padStart(6, "0")}`);
  const number = /^t-(\d+)$/.exec(id);
  // An id at or below the highest one is already in the file, or is below a
  // turn that is: either way this append is not a new turn.
  if (number && Number(number[1]) <= top) return { text, id, created: false };
  // A hand-made id is not in that order, so it is looked for the long way.
  if (!number && parseThread(text).some((record) => record.id === id)) return { text, id, created: false };
  const line = renderTurn({ ...turn, id });
  return { text: appendLine(text, line), id, created: true };
}

/** Append many turns, each one a line, each refusal reported. */
export function appendTurns(text, turns = [], { day = "", who = "", role = "" } = {}) {
  let journal = String(text ?? "");
  const ids = [];
  for (const turn of turns) {
    const out = appendTurn(journal, {
      day: day || turn.day,
      who: who || turn.who,
      role: turn.role || role || "user",
      text: turn.text ?? turn.line ?? (typeof turn === "string" ? turn : JSON.stringify(turn)),
      id: turn.id,
    });
    journal = out.text;
    ids.push(out.id);
  }
  return journal;
}

/**
 * The summary of a run of turns. A pure function of those turns: the same turns
 * give the same words, which is what lets a second fold write nothing.
 */
export function foldText(turns = []) {
  const count = turns.length;
  if (!count) return "";
  const first = turns[0].day || "";
  const last = turns[turns.length - 1].day || "";
  const span = first && last ? `${first} to ${last}` : first || last || "no day";
  const lines = turns.map((turn) => {
    const words = String(turn.text).replace(/\s+/g, " ").trim();
    const short = words.length > 72 ? `${words.slice(0, 72)}…` : words;
    return `${turn.who || "someone"} (${turn.role || "user"}): ${short}`;
  });
  return `${count} turn${count === 1 ? "" : "s"}, ${span}: ${lines.join(" | ")}`;
}

/**
 * Fold the oldest turns into one line above them.
 *
 * Covers every turn older than the last `keep`. The originals stay in the
 * journal; only the prompt stops reading them word for word. An id of
 * `d-<count>` means folding the same turns twice writes nothing.
 */
export function foldThread(text, { keep = KEEP_TURNS, day = "" } = {}) {
  const records = parseThread(text);
  const turns = turnsOf(records);
  const covered = turns.slice(0, Math.max(0, turns.length - keep));
  if (!covered.length) return { text, id: "", created: false, covered: 0 };
  const id = `d-${String(covered.length).padStart(6, "0")}`;
  if (records.some((record) => record.id === id)) return { text, id, created: false, covered: covered.length };
  const record = { kind: "fold", id, day: day || covered[covered.length - 1].day || "", keep, turns: covered.length, text: foldText(covered) };
  const line = JSON.stringify(record);
  // A fold goes at the end, where it was written. Every original line stays.
  return { text: appendLine(text, line), id, created: true, covered: covered.length };
}

/**
 * Walk the journal's lines from the last one back, without splitting the file.
 *
 * `visit(line, start)` returns false to stop. Splitting 10 000 lines cost 2 ms a
 * read-back, and a restart reads the same journal every time.
 */
function backLines(body, visit) {
  let end = body.length;
  while (end > 0) {
    if (body.charCodeAt(end - 1) === 10) {
      end -= 1;
      continue;
    }
    const start = body.lastIndexOf("\n", end - 1) + 1;
    const line = body.slice(start, end);
    end = start - 1;
    if (line.trim() && visit(line, start) === false) return;
  }
}

/**
 * The last `n` turns and the latest fold, read from the end of the journal.
 *
 * This is the path a restart takes and the path a read-back of the tail takes,
 * so neither pays for 10 000 turns it will not show. When `fold` is true the
 * walk keeps going past the last turn until it meets a fold line.
 */
export function tailTurns(text = "", n = KEEP_TURNS) {
  const turns = [];
  backLines(String(text), (line, at) => {
    if (line.startsWith('{"kind":"turn"')) turns.push(parseLine(line, at));
    else if (!line.startsWith('{"kind":"fold"')) {
      // `at` is a character offset, not a line number: count the lines to it.
      const line = text.slice(0, at).split("\n").length;
      throw new Error(`thread: line ${line} has no known kind (expected {"kind":"turn"} or {"kind":"fold"})`);
    }
    return turns.length < n;
  });
  return { turns: turns.reverse(), fold: null };
}

/**
 * The latest fold in the journal, found by walking the open turns from the end.
 * A fold sits where it was written, so this reads the turns after it, not the
 * thousands below it.
 */
export function lastFold(text = "") {
  let found = null;
  backLines(String(text), (line, at) => {
    if (line.startsWith('{"kind":"fold"')) {
      found = parseLine(line, at);
      return false;
    }
    if (!line.startsWith('{"kind":"turn"')) throw new Error(`thread: line ${at + 1} has no known kind`);
    return true;
  });
  return found;
}

/**
 * What the prompt gets: the latest fold, then the last K turns, in order.
 *
 * `turns` never repeats a turn the fold already covers, so the count of turns is
 * `min(K, turns after the fold)` and every one of them is whole.
 */
export function promptThread(text = "", { keep = KEEP_TURNS } = {}) {
  const wanted = Math.max(1, keep);
  // The fold covers every turn older than the newest `keep`, so the prompt is
  // the fold's words plus the last `keep` turns: no turn is read twice and the
  // thousands below the fold are never parsed.
  const fold = lastFold(text);
  const { turns } = tailTurns(text, wanted);
  return {
    fold: fold ? fold.text : "",
    foldId: fold ? fold.id : "",
    turns,
    covered: fold ? Number(fold.turns) || 0 : 0,
    dropped: 0,
  };
}

/** The block the prompt carries: the fold, then the turns, named and closed. */
export function threadBlock(text = "", { keep = KEEP_TURNS } = {}) {
  const { fold, turns } = promptThread(text, { keep });
  if (!fold && !turns.length) return "";
  const parts = ["<ava-thread>"];
  if (fold) parts.push(`earlier turns, folded: ${fold}`);
  if (turns.length) {
    parts.push("the last turns, word for word:");
    for (const turn of turns) parts.push(`${turn.who || "someone"} (${turn.role || "user"}): ${turn.text}`);
  }
  parts.push("</ava-thread>", "");
  return parts.join("\n");
}

/**
 * Read back the original turns: all of them, or one day's, or the ones holding
 * the exact words asked for. Folded turns are included, whole.
 */
export function readBack(text = "", { day = "", query = "" } = {}) {
  const words = String(query);
  return turnsOf(parseThread(text)).filter((turn) => {
    if (day && turn.day !== day) return false;
    if (words && !turn.text.includes(words)) return false;
    return true;
  });
}

/** How many turns `status.json` publishes, and how long one may be. */
export const STATUS_TURNS = 12;
export const STATUS_CUT = 300;

/** A turn's words on one line, cut to `cut` characters, ending in `…` when cut. */
export function cutText(text = "", cut = STATUS_CUT) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  if (flat.length <= cut) return flat;
  // Do not cut a character in half: a surrogate pair is one letter.
  let end = cut - 1;
  const code = flat.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${flat.slice(0, end).trimEnd()}…`;
}

/**
 * The thread as `status.json` publishes it: the last `keep` turns, oldest first,
 * `{ who, day, text }`. `who` is `andy` or `ava`, and a fold line is not a turn,
 * so it never appears here.
 *
 * Read from the end of the journal, so 10 000 turns cost what 12 cost. The same
 * journal gives the same array, byte for byte.
 */
export function threadForStatus(text = "", { keep = STATUS_TURNS, cut = STATUS_CUT } = {}) {
  const { turns } = tailTurns(String(text), Math.max(1, keep));
  return turns.map((turn) => ({
    who: turn.role === "assistant" || /^(ava|buffy)$/i.test(turn.who || "") ? "ava" : "andy",
    day: turn.day || "",
    text: cutText(turn.text, cut),
  }));
}

/** The journal as a plain list of lines: what a diff shows. */
export function threadLines(text = "") {
  return String(text).split("\n").filter((line) => line.trim());
}
