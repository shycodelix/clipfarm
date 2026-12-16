/* ---------------------------------------------------------------------------
   Handoff — a standalone brief for an agent that knows nothing.

   Ava's work lives in `memory/threads/<chat>.jsonl`, a fold and a prompt. A new
   chat knows none of it. A handoff is one plain Markdown file that says the goal,
   what is done, what is left, the files that matter, the open question and the
   last turns of the thread — built from those files, never from a model.

   Two steps, on purpose:

     --plan <chat>      the goal and the ordered list of what is left, and stop
     --approve <id>     the full document, only after a yes

   Nothing here invents a fact. A section with no facts says so and `--check`
   fails when a handoff has no goal, no done list, no left list or no file list.

   Secrets: every line is scrubbed before it is written. A token-shaped string is
   replaced with `[redacted]`, and the count is reported. The scrub cannot know a
   secret that does not look like one — that limit is in `docs/ava-handoff.md`.
   --------------------------------------------------------------------------- */

import { manilaStamp, manilaMinute } from "./reminders.js";
import { cutText, tailTurns } from "./thread.js";

/** Where the handoffs live, relative to the repo root. */
export const HANDOFF_DIR = "memory/handoffs";

/** How many turns of the thread a handoff carries, and how long one may be. */
export const HANDOFF_TURNS = 12;
export const HANDOFF_CUT = 300;

/** How many done rows, left rows and files a handoff carries. */
export const DONE_ROWS = 8;
export const LEFT_ROWS = 8;
export const FILE_ROWS = 12;

/** The sections `--check` needs. The open question is optional on purpose. */
export const REQUIRED_SECTIONS = ["## Goal", "## What is done", "## What is left", "## The files that matter"];

/* ---------------------------------------------------------------- the scrub --- */

/**
 * The shapes a secret takes when it leaks into a file.
 *
 * A bare 40-character hex string is not here on purpose: that is a commit id, and
 * a handoff is useless without its commits.
 */
const SECRETS = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?[A-Za-z0-9_\-./+]{12,}["']?/gi,
  /\b(?:TELEGRAM_BOT_TOKEN|CONVEX_DEPLOY_KEY|GH_PAT|GITHUB_TOKEN|OPENAI_API_KEY)\s*=\s*\S+/g,
];

/** Replace every token-shaped string with `[redacted]`. */
export function scrub(text) {
  let out = String(text ?? "");
  let count = 0;
  for (const pattern of SECRETS) {
    out = out.replace(pattern, () => {
      count += 1;
      return "[redacted]";
    });
  }
  return { text: out, count };
}

/* --------------------------------------------------------------- the ledger --- */

const MARK = {
  done: /\[x\]/,
  open: /\[ \]/,
  claimed: /\[~\]/,
  waiting: /\[!\]/,
};

/** A ledger table row, read: id, item, repo, files, mark, status, proof. */
export function ledgerRows(text = "") {
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.startsWith("| R-")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 5) continue;
    const [id, item, repo, files, status, proof = "", needs = ""] = cells;
    const need = /^[—-]?$/.test(needs) ? "" : needs;
    const mark = MARK.done.test(status) ? "x" : MARK.open.test(status) ? " " : MARK.claimed.test(status) ? "~" : MARK.waiting.test(status) ? "!" : "";
    const sha = (status.match(/\b([0-9a-f]{7,40})\b/) || [])[1] || "";
    rows.push({ id, item, repo, files, status, proof, needs: need, mark, sha });
  }
  return rows;
}

/** The newest done rows, newest first, by row number. */
export function doneRows(text, max = DONE_ROWS) {
  return ledgerRows(text)
    .filter((row) => row.mark === "x")
    .sort((a, b) => Number(b.id.replace(/\D/g, "")) - Number(a.id.replace(/\D/g, "")))
    .slice(0, max);
}

/** The rows still to do, in the order the ledger lists them. */
export function leftRows(text, max = LEFT_ROWS) {
  return ledgerRows(text).filter((row) => row.mark === " ").slice(0, max);
}

/** The files the done and left rows name, deduped, in order. */
export function filesFrom(rows, max = FILE_ROWS) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    for (const raw of String(row.files || "").split(",")) {
      const name = raw.replace(/`/g, "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out.slice(0, max);
}

/* ------------------------------------------------------------ the document --- */

/** The file name for a handoff: chat, then the minute, then `.md`. */
export function handoffName(chat, now = Date.now(), suffix = "") {
  const safe = String(chat || "chat").replace(/[^a-zA-Z0-9._-]+/g, "-");
  const stamp = manilaStamp(now).slice(0, 19).replace(/[-:]/g, "").replace("T", "T");
  return `${safe}-${stamp}${suffix}.md`;
}

/** Every file that is a full handoff (not a plan). */
export function isPlan(path) {
  return String(path).endsWith(".plan.md");
}

/**
 * The full document.
 *
 * A section with nothing to say still exists, and says that it has nothing: a
 * brief that silently drops a section is a brief a fresh agent cannot trust.
 */
export function buildHandoff({ chat = "main", goal = "", journal = "", ledger = "", status = {}, now = Date.now(), turns = HANDOFF_TURNS } = {}) {
  const { turns: recent } = tailTurns(String(journal ?? ""), turns);
  const done = doneRows(ledger);
  const left = leftRows(ledger);
  const files = filesFrom([...done, ...left]);
  const openTask = (Array.isArray(status.tasks) ? status.tasks : []).find((task) => task.state === "open" && task.next);
  const lines = [];

  lines.push(`# Handoff: ${chat}`, "");
  lines.push(`Written ${manilaStamp(now).slice(0, 16).replace("T", " ")} Manila by \`scripts/ava-handoff.mjs\`.`);
  lines.push("You are a fresh agent. You know nothing about this repo or this person. Read this whole");
  lines.push("brief before you touch anything.", "");

  lines.push("## Goal", "");
  lines.push(goal.trim() || `Continue the work of the chat \`${chat}\`. No goal was given, so read the thread below and ask before you start.`, "");

  lines.push("## What is done", "");
  if (done.length) {
    for (const row of done) lines.push(`- ${row.id} — ${row.item}${row.sha ? ` (commit ${row.sha})` : ""}`);
  } else {
    lines.push("- Nothing is recorded as done in the ledger yet.");
  }
  lines.push("");

  lines.push("## What is left", "");
  if (left.length) {
    left.forEach((row, index) => lines.push(`${index + 1}. ${row.id} — ${row.item}${row.needs ? ` (needs ${row.needs})` : ""}`));
  } else {
    lines.push("1. Nothing is ordered in the ledger. Ask what to do first.");
  }
  lines.push("");

  lines.push("## The files that matter", "");
  if (files.length) {
    for (const file of files) lines.push(`- \`${file}\``);
  } else {
    lines.push("- No file is named in the ledger. Find one by reading the thread.");
  }
  lines.push("");

  if (openTask) {
    lines.push("## Open question", "");
    lines.push(`- ${openTask.title}: ${openTask.next}`);
    lines.push("");
  }

  lines.push("## The thread so far", "");
  lines.push(`The last ${recent.length} turn(s), oldest first, each cut to ${HANDOFF_CUT} characters.`, "");
  if (recent.length) {
    for (const turn of recent) {
      const who = turn.role === "assistant" || /^(ava|buffy)$/i.test(turn.who || "") ? "Ava" : "Andy";
      lines.push(`**${who}** (${turn.day || "before"}): ${cutText(turn.text, HANDOFF_CUT)}`);
      lines.push("");
    }
  } else {
    lines.push("_The thread is empty._", "");
  }

  lines.push("## Done looks like", "");
  lines.push("- Every item in *What is left* is either done with a check that ran, or named as blocked.");
  lines.push("- The checks that must pass: `node --test scripts/test-ava.mjs scripts/test-ava-autonomy.mjs`, `npm run typecheck`, `node scripts/check-avante.mjs`.");
  lines.push("- A row in `ROADMAP_LEDGER.md` marked `[x] <sha> <time>` with the proof column filled in.", "");

  lines.push("## Leave alone", "");
  lines.push("- `.github/workflows/` — the push token cannot write it.");
  lines.push("- `licenses.json`, `LICENSES/`, `SECURITY.md`, `.env` and any secret.");
  lines.push("- Do not rewrite a journal line, a watcher line or a reminder line: those files are append-only.");
  lines.push("- Do not send money or open an account. Those items wait for Andy.", "");

  return scrub(lines.join("\n")).text;
}

/** The plan: the goal and the ordered left list, and nothing else. */
export function buildPlan({ chat = "main", goal = "", ledger = "", now = Date.now() } = {}) {
  const left = leftRows(ledger);
  const lines = [
    `# Handoff plan: ${chat}`,
    "",
    `id: ${handoffName(chat, now, ".plan").replace(/\.md$/, "")}`,
    "",
    "## Goal",
    "",
    goal.trim() || `Continue the work of the chat \`${chat}\`.`,
    "",
    "## What is left, in order",
    "",
  ];
  if (left.length) left.forEach((row, index) => lines.push(`${index + 1}. ${row.id} — ${row.item}`));
  else lines.push("1. Nothing is ordered in the ledger.");
  lines.push("", "Approve this plan to get the full handoff:", "`node scripts/ava-handoff.mjs --approve <id>`", "");
  return scrub(lines.join("\n")).text;
}

/** The id a plan carries: its file name without `.plan.md`. */
export function planId(chat, now = Date.now()) {
  // `main-20261214T093556`: the file is `<id>.plan.md`, and `--approve` takes the id.
  return handoffName(chat, now).replace(/\.md$/, "");
}

/* --------------------------------------------------------------- the check --- */

/** Every problem with a handoff, or none. `--check` is this function. */
export function checkHandoff(text = "") {
  const body = String(text ?? "");
  const problems = [];
  if (!body.trim()) return ["the handoff is empty"];
  for (const section of REQUIRED_SECTIONS) {
    if (!body.includes(section)) problems.push(`no "${section}" section`);
  }
  const section = (name) => {
    const at = body.indexOf(name);
    if (at < 0) return "";
    const rest = body.slice(at + name.length);
    const next = rest.indexOf("\n## ");
    return next < 0 ? rest : rest.slice(0, next);
  };
  const hasItem = (name) => /^\s*(?:-|\d+\.)\s+\S/m.test(section(name));
  if (body.includes("## Goal") && !hasItem("## Goal") && !section("## Goal").trim()) problems.push('the "## Goal" section is empty');
  if (body.includes("## What is done") && !hasItem("## What is done")) problems.push('the "## What is done" section has no list');
  if (body.includes("## What is left") && !hasItem("## What is left")) problems.push('the "## What is left" section has no list');
  if (body.includes("## The files that matter") && !hasItem("## The files that matter")) problems.push('the "## The files that matter" section has no list');
  if (!/^# Handoff: \S/m.test(body)) problems.push("no `# Handoff: <chat>` title");
  if (/gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}/.test(body)) problems.push("a token-shaped string is still in the document");
  return problems;
}

/** The first line of the goal, for a chat reply. */
export function goalLine(text = "") {
  const at = String(text).indexOf("## Goal");
  if (at < 0) return "";
  const after = String(text).slice(at + "## Goal".length).trim().split("\n").map((line) => line.trim()).filter(Boolean);
  return (after[0] || "").slice(0, 120);
}

/* ------------------------------------------------------------- the command --- */

/**
 * `/handoff` as text in and text out.
 *
 *   /handoff                 a handoff for this chat
 *   /handoff <goal>          a handoff for this chat with that goal
 *
 * `write()` is the caller's file writer: this function stays pure so a test can
 * read the reply without touching the disk.
 */
export function handoffCommand(input, { chat = "main", journal = "", ledger = "", status = {}, now = Date.now(), write } = {}) {
  const match = /^\/handoff\b\s*([\s\S]*)$/i.exec(String(input ?? "").trim());
  if (!match) return { reply: "That was not a /handoff command.", wrote: null };
  const goal = (match[1] || "").trim();
  const text = buildHandoff({ chat, goal, journal, ledger, status, now });
  const name = handoffName(chat, now);
  const path = `${HANDOFF_DIR}/${name}`;
  if (typeof write === "function") write(path, text);
  return { reply: `Handoff written: ${path}\nGoal: ${goalLine(text)}`, wrote: path, text };
}
