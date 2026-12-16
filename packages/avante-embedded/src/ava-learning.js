/* ---------------------------------------------------------------------------
   The learning loop Hermes had and Ava did not: session search, a skill
   learned from a finished task, and a periodic memory nudge.

   Lessons from NousResearch/hermes-agent (Nous Research, MIT):
   - FTS5 session search: find what was said in earlier sessions, ranked;
   - autonomous skill creation: a finished task can leave a short skill note;
   - periodic memory nudges: every N turns, ask whether one durable fact is
     worth saving, once per turn.

   Pure functions: the caller owns the files. Redaction is applied before text
   leaves, through `./ava-secrets.js`.
   --------------------------------------------------------------------------- */

import { scrubSecrets } from "./ava-secrets.js";

const STOP_WORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "over", "then", "when", "what", "why", "how", "did", "does", "was", "were", "are", "you", "your", "his", "her", "its", "our", "not", "but", "all", "any", "can", "one", "two"]);

function tokensOf(text) {
  return [...new Set(String(text ?? "").toLowerCase().replace(/[^a-z0-9/._-]+/g, " ").split(/\s+/).filter((word) => word.length > 1 && !STOP_WORDS.has(word)))];
}

/**
 * Search earlier chat turns (the engine's journal or Hermes-style session
 * records). Input is either `[{ chat, turns: [{ who, day, text }] }]` or a flat
 * list of `{ chat, day, who, text }`. Ranked by matched query terms, then by
 * newest day. No index, no dependency, deterministic.
 */
export function searchSessions(sessions = [], query = "", { limit = 10, secrets = [] } = {}) {
  const terms = tokensOf(query);
  if (!terms.length || !Array.isArray(sessions)) return [];
  const rows = [];
  for (const session of sessions) {
    if (!session || typeof session !== "object") continue;
    const chat = String(session.chat ?? session.id ?? session.key ?? "chat");
    const turns = Array.isArray(session.turns) ? session.turns : [session];
    for (const turn of turns) {
      if (!turn || typeof turn !== "object") continue;
      const raw = String(turn.text ?? turn.content ?? "");
      if (!raw) continue;
      const haystack = raw.toLowerCase();
      const hits = terms.filter((term) => haystack.includes(term));
      if (!hits.length) continue;
      const text = scrubSecrets(raw, secrets);
      rows.push({
        chat,
        day: String(turn.day ?? turn.date ?? ""),
        who: String(turn.who ?? turn.role ?? ""),
        text: text.slice(0, 400),
        score: hits.length * 10 + (haystack.includes(String(query).toLowerCase().trim()) ? 5 : 0),
      });
    }
  }
  rows.sort((a, b) => b.score - a.score || b.day.localeCompare(a.day) || a.chat.localeCompare(b.chat) || a.text.localeCompare(b.text));
  return rows.slice(0, Math.max(0, Math.trunc(Number(limit) || 10)));
}

function slugOf(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean)
    .slice(0, 5)
    .join("-") || "learned-task";
}

/**
 * Turn a finished task and its outcome into a skill note. Refuses a task with
 * no outcome: a skill is learned from a task that finished with a check, not
 * from an attempt.
 */
export function learnedSkillFromTask({ task = {}, outcome = "", day = "", checks = [] } = {}) {
  const goal = typeof task === "string" ? task : String(task.goal ?? task.title ?? task.id ?? "");
  const result = String(outcome ?? "").trim();
  if (!goal.trim()) throw new Error("learned skill: a task goal is required");
  if (!result) throw new Error("learned skill: a finished outcome is required");
  const name = typeof task === "object" && task.id ? slugOf(task.id) : slugOf(goal);
  const words = tokensOf(`${goal} ${result}`).slice(0, 12);
  const checkLines = (Array.isArray(checks) ? checks : []).map((check) => String(check).trim()).filter(Boolean);
  return {
    name,
    description: goal.trim().slice(0, 160),
    when: `Use when a task looks like: ${goal.trim().slice(0, 120)}`,
    keywords: words,
    applies_to: ["chat", "command", "heartbeat"],
    cost: "normal",
    scope: null,
    licence: "MIT",
    source: "ava",
    learned: String(day || ""),
    body: [
      `# ${goal.trim()}`,
      "",
      "What worked:",
      `- ${result.replace(/\n+/g, " ").slice(0, 600)}`,
      ...(checkLines.length ? ["", "Checks that proved it:", ...checkLines.map((line) => `- ${line}`)] : []),
      "",
      "Learned by Ava from a finished task; unverified outside that task until a check runs again.",
    ].join("\n"),
  };
}

/** The skill as a SKILL.md the registry can read back. */
export function renderLearnedSkill(skill) {
  const front = [
    "---",
    `name: ${skill.name}`,
    `description: ${String(skill.description).replace(/\n+/g, " ")}`,
    `when: ${String(skill.when).replace(/\n+/g, " ")}`,
    `keywords: [${(skill.keywords || []).join(", ")}]`,
    `cost: ${skill.cost || "normal"}`,
    `applies_to: [${(skill.applies_to || []).join(", ")}]`,
    "scope: null",
    `licence: ${skill.licence || "MIT"}`,
    `source: ${skill.source || "ava"}`,
    ...(skill.learned ? [`learned: ${skill.learned}`] : []),
    "---",
  ];
  return `${front.join("\n")}\n${skill.body || ""}\n`;
}

/** The prompt for the periodic memory nudge (Hermes-style). */
export const MEMORY_NUDGE_PROMPT =
  "Memory nudge: if this turn taught one durable fact that will save asking again, save it once in memory/facts.jsonl; if nothing new was learned, skip it.";

/**
 * When a memory nudge is due: every `every` turns, at most once per turn.
 * `lastTurn` is the last turn a nudge was posted.
 */
export function memoryNudge({ turn = 0, every = 10, lastTurn = 0 } = {}) {
  const n = Math.trunc(Number(turn) || 0);
  const step = Math.max(1, Math.trunc(Number(every) || 10));
  if (n <= 0 || n % step !== 0) return { due: false, turn: n, line: "" };
  if (Number(lastTurn) >= n) return { due: false, turn: n, line: "" };
  return { due: true, turn: n, key: `nudge:${n}`, line: MEMORY_NUDGE_PROMPT };
}
