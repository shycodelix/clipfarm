/* ---------------------------------------------------------------------------
   How Ava talks and acts.

   Five rules, each held by tests in `scripts/test-ava-parity-6-voice.mjs`:
   1. Acknowledge first, then work: one short line before a tool call.
   2. Never narrate tools, files, branches or paths.
   3. Be honest: never say something was sent, saved, started or finished
      unless the evidence says it worked.
   4. Short messages, plain words, match the person's style, no catchphrases.
   5. Cards in the thread for the things worth opening.

   Pure functions over text and card data. No model call, no file read here.
   --------------------------------------------------------------------------- */

export const VOICE_RULES = Object.freeze([
  "Acknowledge first, then work. One short line before a tool call.",
  "Never narrate tools, files, branches or paths.",
  "Be honest: never say something was sent, saved, started or finished unless it worked.",
  "Short messages, plain words, match the person's style. No catchphrases.",
  "Cards in the thread for the things worth opening.",
]);

export const ACKS = Object.freeze(["on it.", "got it.", "looking now."]);
export const CATCHPHRASES = Object.freeze([
  "certainly", "of course", "great question", "i'd be happy to", "i would be happy to",
  "absolutely", "let's dive in", "as an ai", "feel free to", "no problem at all",
]);

const lowerFirst = (text) => {
  const value = String(text ?? "");
  if (!value) return value;
  const first = value[0];
  if (first !== first.toUpperCase() || first === first.toLowerCase()) return value;
  return first.toLowerCase() + value.slice(1);
};

/** Does the person write in lowercase? Match their case on the ack. */
export function lowercaseStyle(prompt = "") {
  const text = String(prompt ?? "").trim();
  if (!text) return true;
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (!letters) return true;
  const upper = (letters.match(/[A-Z]/g) || []).length;
  return upper === 0;
}

/** The one short line before work starts. */
export function acknowledge(prompt = "", { seed = 0 } = {}) {
  const index = Math.abs(Number(seed) || String(prompt ?? "").length) % ACKS.length;
  const line = ACKS[index];
  return lowercaseStyle(prompt) ? line : `${line[0].toUpperCase()}${line.slice(1)}`;
}

const ACK_LINE = /^(?:on it|got it|looking now|working on it|sure|okay|ok|right on it)[.!]?$/i;

export function startsWithAck(text = "") {
  const first = String(text ?? "").split("\n").find((line) => line.trim()) || "";
  return first.trim().length <= 32 && ACK_LINE.test(first.trim());
}

/** Remove the empty filler openers that make a reply sound templated. */
export function cleanCatchphrases(text = "") {
  let out = String(text ?? "");
  let changed = true;
  while (changed) {
    changed = false;
    for (const phrase of CATCHPHRASES) {
      const re = new RegExp(`^\\s*${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[!,.:;-]*\\s*`, "i");
      if (re.test(out)) {
        out = out.replace(re, "");
        changed = true;
      }
    }
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const TOOL_NARRATION = [
  /\b(?:i(?:'ll| will| am|'m)?\s+)?(?:read(?:ing)?|open(?:ing)?|edit(?:ing)?|writ(?:e|ing)|search(?:ing)?|runn(?:ing)?|execut(?:ing)?|call(?:ing)?|check(?:ing)?)\b[^.\n]{0,70}\b(?:file|folder|directory|branch|path|tool|command|terminal|repo|repository|git|grep|script|\.js|\.mjs|\.ts|\.tsx|\.md|\.json)\b/i,
  /\b(?:used|using|called|calling)\s+(?:the\s+)?(?:[a-z0-9_-]+\s+){0,2}(?:tool|function|command|api)\b/i,
  /\b(?:on|switched to|created|checked out)\s+branch\s+[a-z0-9/_.-]+/i,
  /\b(?:ran|running)\s+`?[a-z0-9 ./_-]+`?/i,
];

/** True when a line narrates the harness instead of telling the person an outcome. */
export function narratesWork(line = "") {
  const text = String(line ?? "").trim();
  if (!text) return false;
  return TOOL_NARRATION.some((re) => re.test(text));
}

const PATH_TOKEN = /(?<!https?:\/\/)(?<![\w:/])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g;
const BRANCH_TOKEN = /\b(?:on|from|into|to)\s+branch\s+[A-Za-z0-9/_.-]+/gi;

/**
 * Take out lines that narrate tools and replace leftover file paths with
 * "the file", so a reply talks about the result, not the harness.
 */
export function stripNarration(text = "") {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const kept = [];
  for (const line of lines) {
    if (narratesWork(line)) continue;
    if (PATH_TOKEN.test(line)) {
      PATH_TOKEN.lastIndex = 0;
      kept.push(line.replace(PATH_TOKEN, "the file"));
      continue;
    }
    PATH_TOKEN.lastIndex = 0;
    kept.push(line);
  }
  return kept.join("\n").replace(BRANCH_TOKEN, "the branch").replace(/\n{3,}/g, "\n\n").trim();
}

const CLAIM_VERBS = [
  ["sent", /\bsent\b/i],
  ["saved", /\bsaved\b/i],
  ["started", /\bstarted\b/i],
  ["finished", /\bfinished\b/i],
  ["fixed", /\bfixed\b/i],
  ["posted", /\bposted\b/i],
  ["deleted", /\bdeleted\b/i],
  ["paid", /\bpaid\b/i],
  ["completed", /\bcompleted\b/i],
  ["done", /\b(?:is|are|it'?s|that'?s|all)\s+done\b|^\s*done\b/i],
];

const NEGATED_OR_FUTURE = /\b(?:not|never|no|cannot|can't|couldn't|didn't|hasn't|haven't|wasn't|weren't|will|would|should|going to|want to|try to|trying to|whether|if)\b[^.\n]{0,24}$/i;

/** Every done/sent/saved/started/finished claim in a reply, ignoring negations and future tense. */
export function claimsIn(text = "") {
  const found = [];
  for (const line of String(text ?? "").split(/\n|[.!?]\s/)) {
    for (const [verb, re] of CLAIM_VERBS) {
      const match = re.exec(line);
      if (!match) continue;
      const before = line.slice(0, match.index);
      if (NEGATED_OR_FUTURE.test(before)) continue;
      found.push(verb);
    }
  }
  return [...new Set(found)];
}

/**
 * Guard a reply against a claim nothing proved. `evidence` is a list of
 * `{ action, ok }`: an action counts only when `ok === true` and names the
 * same verb (or "email" for sent, "file" for saved, "job" for finished).
 */
export function guardClaims(text = "", evidence = []) {
  const source = String(text ?? "");
  const claims = claimsIn(source);
  if (!claims.length) return { ok: true, text: source, claims: [], missing: [] };
  const proved = new Set();
  for (const entry of Array.isArray(evidence) ? evidence : []) {
    if (!entry || entry.ok !== true) continue;
    const action = String(entry.action || entry.kind || "").toLowerCase().trim();
    if (action) proved.add(action);
  }
  const aliases = {
    sent: ["sent", "send", "posted", "message", "email"],
    saved: ["saved", "save", "file", "written", "stored"],
    started: ["started", "start", "launched", "job"],
    finished: ["finished", "finish", "completed", "done", "job", "passed", "fixed"],
    fixed: ["fixed", "fix", "passed", "check"],
    posted: ["posted", "post", "message", "sent"],
    deleted: ["deleted", "delete", "removed"],
    paid: ["paid", "payment", "charged"],
    completed: ["completed", "finished", "done"],
    done: ["done", "finished", "completed", "passed", "check"],
  };
  const missing = claims.filter((verb) => !(aliases[verb] || [verb]).some((name) => proved.has(name)));
  if (!missing.length) return { ok: true, text: source, claims, missing: [] };
  return {
    ok: false,
    text: "I could not confirm that yet. Nothing is reported until it works.",
    claims,
    missing,
  };
}

/** Short and plain: no catchphrase opener, no heading pile, no wall of text. */
export function shapeReply(text = "", { prompt = "", maxWords = 160 } = {}) {
  let out = cleanCatchphrases(String(text ?? "").replace(/\r\n/g, "\n"));
  out = out.replace(/^#{1,6}\s+/gm, "").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
  if (lowercaseStyle(prompt)) out = lowerFirst(out);
  const words = out.split(/\s+/).filter(Boolean);
  if (words.length > maxWords) out = `${words.slice(0, maxWords).join(" ")}…`;
  return out;
}

/**
 * One turn's reply: ack first when there is work, no narration, honest claims,
 * plain shape, and cards carried beside the text (never as a wall of paths).
 */
export function composeTurn({ prompt = "", body = "", tool = false, evidence = [], cards = [], seed = 0 } = {}) {
  let text = shapeReply(stripNarration(body), { prompt });
  const guarded = guardClaims(text, evidence);
  text = shapeReply(guarded.text, { prompt });
  if ((tool || text) && !startsWithAck(text)) {
    const ack = acknowledge(prompt, { seed });
    text = text ? `${ack}\n\n${text}` : ack;
  }
  return {
    text,
    ack: startsWithAck(text) ? text.split("\n")[0].trim() : "",
    cards: Array.isArray(cards) ? cards.filter((card) => card && typeof card === "object" && card.kind) : [],
    blocked: !guarded.ok,
    missing: guarded.missing,
    claims: guarded.claims,
  };
}

/** A system line a surface can put in front of any model, so the rules travel. */
export function voiceSystemLine() {
  return VOICE_RULES.join(" ");
}
