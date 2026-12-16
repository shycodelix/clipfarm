/* ---------------------------------------------------------------------------
   The self-improvement loop.

   Ava proposes changes to herself and the engine, then lands one only when:
   - it runs in its own branch or worktree;
   - the full test suite (`npm test`) passes;
   - the change touches engine or Ava code only;
   - it is small, one commit, one ledger row, and revertable with `git revert`;
   - it is inside the daily cap, touches no secret or lockfile, deletes no test
     and weakens no guard.

   A risky change, or a decision for the user, stops with one question. She never
   pushes a consumer repo, never deploys, never sends a message and never spends
   money. Every landed change is a row in `memory/self-improve.jsonl` and is
   listed in the nightly report with its revert command.
   --------------------------------------------------------------------------- */

import { containsSecret, scrubSecrets } from "./ava-secrets.js";
import { digest } from "./recall.js";
import { appendRule } from "./rules-file.js";
import { nightActionAllowed } from "./night-runner.js";
import { lessonState } from "./lessons.js";

export const SELF_IMPROVE_PATH = "memory/self-improve.jsonl";
export const IMPROVE_QUEUE_PATH = "memory/improve-queue.jsonl";
export const DAILY_LAND_CAP = 3;
export const SAFE_REPO = "shycodelix/avante";
export const SELF_IMPROVE_KINDS = Object.freeze(["prompt", "skill", "rule", "bug", "feature", "docs"]);

export const ALLOWED_CHANGE_PREFIXES = Object.freeze([
  "packages/avante-engine-sdk/",
  "packages/avante-engine/",
  "scripts/",
  "lib/avante/",
  "docs/",
  "knowledge/",
  "memory/",
  "registry/",
  "skills/",
  "crates/",
]);
export const ALLOWED_CHANGE_FILES = Object.freeze(["ROADMAP_LEDGER.md", "AVA.md", "AVA_MEMORY.md", "AGENTS.md"]);
export const LOCKFILES = Object.freeze([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
  "composer.lock",
]);
const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.|$)|secrets?(?:\/|$)|credentials?(?:\/|$)|id_rsa|id_ed25519|[^/]+\.(?:pem|key|p12|pfx|jks)$)/i;
const TEST_PATH = /^(?:scripts\/test-|tests\/|.*\/tests\/|.*(?:\.test|_test|\.spec)\.[cm]?[jt]sx?$|.*_test\.rs$)|^tests?\//i;
const GUARD_PATH = /^(?:scripts\/(?:test-|check-)|scripts\/test-parts\.mjs|scripts\/sync-[^/]+\.mjs)/i;
const ASSERTION_LINE = /\b(?:assert|expect|deepEqual|strictEqual|equal\s*\(|throws\s*\(|process\.exit)\b/;
const SKIP_ADDITION = /(?:\.skip\s*\(|test\.todo\s*\(|\bxit\s*\(|\bxdescribe\s*\()/;

export function selfImproveActionAllowed(action) {
  const check = nightActionAllowed(action);
  if (!check.allowed) return check;
  const text = typeof action === "string" ? action : String(action?.command ?? action?.action ?? "");
  if (/\bgh\s+(?:pr|issue|repo)\s+create\b|\bgit\s+push\b|\bvercel\b|\bnetlify\b|\bnpm\s+publish\b/i.test(text)) {
    return { allowed: false, line: `refused: self-improvement never pushes, deploys, publishes, sends or spends (${text})` };
  }
  return { allowed: true, line: "" };
}

export function assertSelfImproveSafe(action) {
  const check = selfImproveActionAllowed(action);
  if (!check.allowed) throw new Error(check.line);
  return check;
}

export const normChangePath = (path = "") => String(path ?? "").replace(/\\/g, "/").replace(/^\.\//, "").trim();

export function isTestPath(path = "") {
  return TEST_PATH.test(normChangePath(path));
}

export function isGuardPath(path = "") {
  return GUARD_PATH.test(normChangePath(path));
}

export function isLockfile(path = "") {
  const name = normChangePath(path).split("/").pop();
  return LOCKFILES.includes(name);
}

export function isSecretPath(path = "") {
  return SECRET_PATH.test(normChangePath(path));
}

export function isAllowedChangePath(path = "") {
  const clean = normChangePath(path);
  if (!clean || clean.includes("..") || clean.startsWith("/")) return false;
  if (isSecretPath(clean) || isLockfile(clean)) return false;
  if (ALLOWED_CHANGE_FILES.includes(clean)) return true;
  return ALLOWED_CHANGE_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

function normalizeFile(file = {}) {
  if (typeof file === "string") {
    return { path: normChangePath(file), action: "edit", removedLines: 0, addedLines: 0, removedText: "", addedText: "", content: "" };
  }
  return {
    path: normChangePath(file.path || file.name || ""),
    action: String(file.action || "edit").toLowerCase(),
    removedLines: Number(file.removedLines || 0),
    addedLines: Number(file.addedLines || 0),
    removedText: String(file.removedText || ""),
    addedText: String(file.addedText || file.content || ""),
    content: String(file.content ?? file.addedText ?? ""),
  };
}

/** Every hard-limit violation in a proposed change. Empty means allowed. */
export function changeViolations(change = {}, { repo = SAFE_REPO, secrets = [] } = {}) {
  const violations = [];
  if (repo && repo !== SAFE_REPO) violations.push(`repo ${repo} is not ${SAFE_REPO}; a consumer repo is never pushed`);
  if (change && change.repo && change.repo !== SAFE_REPO) violations.push(`repo ${change.repo} is not ${SAFE_REPO}`);
  for (const [flag, label] of [
    ["deletesTests", "a test would be deleted"],
    ["weakensGuard", "a guard would be weakened"],
    ["skipsTests", "a test would be skipped"],
    ["pushesConsumer", "a consumer repo would be pushed"],
    ["deploys", "a deploy is named"],
    ["sends", "a message is named"],
    ["spends", "spending is named"],
  ]) {
    if (change && change[flag] === true) violations.push(label);
  }
  if (change && change.action) {
    const action = selfImproveActionAllowed(change.action);
    if (!action.allowed) violations.push(action.line);
  }
  const files = Array.isArray(change?.files) ? change.files : [];
  if (!files.length) violations.push("no file is named");
  for (const raw of files) {
    const file = normalizeFile(raw);
    const path = file.path;
    if (!path || path.includes("..") || path.startsWith("/")) {
      violations.push(`bad path: ${path || "(empty)"}`);
      continue;
    }
    if (isSecretPath(path)) violations.push(`${path} is a secret path; secrets are never changed`);
    if (isLockfile(path)) violations.push(`${path} is a lockfile; lockfiles are never changed`);
    if (file.action === "delete" && isTestPath(path)) violations.push(`${path} deletes a test`);
    if (!isAllowedChangePath(path)) violations.push(`${path} is outside engine or Ava code`);
    const added = `${file.addedText}\n${file.content}`;
    if (containsSecret(added, secrets)) violations.push(`${path} would write a secret`);
    if (isGuardPath(path)) {
      const removedAssert = file.removedText.split("\n").some((line) => ASSERTION_LINE.test(line));
      if (removedAssert || /assert\.ok\s*=\s*true/.test(added)) violations.push(`${path} weakens a guard`);
      if (SKIP_ADDITION.test(added)) violations.push(`${path} skips a test`);
      if (file.action === "delete" && isTestPath(path)) violations.push(`${path} deletes a test`);
    }
  }
  return [...new Set(violations)];
}

/* ----------------------------- ledger and queue ----------------------------- */

const LEDGER_OPS = Object.freeze(["landed", "asked", "failed"]);
const QUEUE_OPS = Object.freeze(["queue", "done"]);

export function parseSelfLedger(text = "") {
  const records = [];
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, at) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`self-improve: ledger line ${at + 1} is not JSON`);
    }
    if (!LEDGER_OPS.includes(record.op)) throw new Error(`self-improve: ledger line ${at + 1} has an unknown op`);
    records.push(record);
  });
  return records;
}

export function selfLedgerState(text = "") {
  const records = parseSelfLedger(text);
  const landed = records.filter((record) => record.op === "landed");
  return { records, landed, asked: records.filter((record) => record.op === "asked"), failed: records.filter((record) => record.op === "failed") };
}

export function countLandedToday(ledgerText = "", day = "") {
  const wanted = String(day || "");
  if (!wanted) return 0;
  return selfLedgerState(ledgerText).landed.filter((row) => String(row.day || "") === wanted).length;
}

const appendLine = (text, record) => {
  const body = String(text ?? "").replace(/\r\n/g, "\n");
  const prefix = body && !body.endsWith("\n") ? `${body}\n` : body;
  return `${prefix}${JSON.stringify(record)}\n`;
};

export function nextRNumber(ledgerText = "") {
  const rows = selfLedgerState(ledgerText).landed;
  const top = rows.reduce((max, row) => Math.max(max, Number(String(row.r || "").replace(/\D/g, "")) || 0), 100);
  return `R-${String(top + 1).padStart(3, "0")}`;
}

/**
 * The self-improvement ledger row for one landed change. One change, one
 * commit, one row; the revert command is the row's own.
 */
export function selfImproveRow({ proposal = {}, sha = "", day = "", files = [], tests = null, r = "", time = "" } = {}) {
  const cleanSha = String(sha || "").trim();
  if (!cleanSha) throw new Error("self-improve: a landed row needs a commit");
  return {
    op: "landed",
    r: r || "R-101",
    id: String(proposal.id || ""),
    day: String(day || ""),
    time: String(time || ""),
    title: scrubSecrets(String(proposal.title || proposal.id || "change"), []),
    kind: SELF_IMPROVE_KINDS.includes(proposal.kind) ? proposal.kind : "docs",
    sha: cleanSha,
    commit: cleanSha,
    files: (Array.isArray(files) ? files : []).map(normChangePath),
    tests: tests ? { ok: tests.ok !== false, passed: Number(tests.passed || 0), failed: Number(tests.failed || 0), command: String(tests.command || "npm test") } : { ok: true, command: "npm test" },
    revert: `git revert ${cleanSha}`,
    source: String(proposal.source || ""),
  };
}

export function appendSelfLedger(ledgerText = "", row = {}) {
  try {
    parseSelfLedger(ledgerText);
  } catch {
    ledgerText = "";
  }
  return appendLine(ledgerText, row);
}

export function parseImproveQueue(text = "") {
  const records = [];
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  lines.forEach((line, at) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`self-improve: queue line ${at + 1} is not JSON`);
    }
    if (!QUEUE_OPS.includes(record.op)) throw new Error(`self-improve: queue line ${at + 1} has an unknown op`);
    records.push(record);
  });
  return records;
}

export function queueState(text = "") {
  const records = parseImproveQueue(text);
  const done = new Set(records.filter((record) => record.op === "done").map((record) => String(record.id)));
  const pending = records
    .filter((record) => record.op === "queue" && !done.has(String(record.id)))
    .map((record) => record.improvement || { id: record.id, title: record.title, kind: record.kind });
  return { records, pending, done };
}

/** Queue one improvement for the next night; a repeat title is one entry. */
export function queueImprovement(queueText = "", improvement = {}, { day = "" } = {}) {
  if (!improvement || !improvement.title) throw new Error("self-improve: a queued improvement needs a title");
  const state = queueState(queueText);
  const fold = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const same = state.records.find((record) => record.op === "queue" && fold(record.improvement?.title || record.title) === fold(improvement.title));
  if (same) return { text: queueText, id: same.id, created: false, improvement: same.improvement || improvement };
  const top = state.records.reduce((max, record) => Math.max(max, Number(String(record.id || "").replace(/\D/g, "")) || 0), 0);
  const id = `q-${String(top + 1).padStart(4, "0")}`;
  const clean = {
    id,
    title: scrubSecrets(String(improvement.title), []).slice(0, 160),
    kind: SELF_IMPROVE_KINDS.includes(improvement.kind) ? improvement.kind : "docs",
    files: Array.isArray(improvement.files) ? improvement.files.map(normChangePath) : [],
    reason: scrubSecrets(String(improvement.reason || ""), []).slice(0, 240),
    source: String(improvement.source || ""),
    rule: scrubSecrets(String(improvement.rule || ""), []).slice(0, 200),
    risky: Boolean(improvement.risky),
    needsDecision: Boolean(improvement.needsDecision),
    edits: improvement.edits && typeof improvement.edits === "object" ? improvement.edits : undefined,
  };
  const nextText = appendLine(queueText, { op: "queue", id, day: String(day || ""), improvement: clean });
  return { text: nextText, id, created: true, improvement: clean };
}

export function markImprovementDone(queueText = "", id = "", { sha = "", day = "" } = {}) {
  if (!String(id || "").trim()) throw new Error("self-improve: a done mark needs a queue id");
  return appendLine(queueText, { op: "done", id: String(id), sha: String(sha || ""), day: String(day || "") });
}

/* ----------------------------- proposals ----------------------------- */

const clip = (text = "", max = 80) => {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

function proposalId(title) {
  return `imp-${digest(title).slice(0, 6)}`;
}

function filesFromRow(filesCell = "") {
  return [...String(filesCell || "").matchAll(/`([^`]+)`/g)].map((match) => normChangePath(match[1])).filter(Boolean);
}

export function roadmapRowsFromText(roadmapText = "") {
  const rows = [];
  for (const line of String(roadmapText ?? "").split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 5 || !/^R-\d{3,}$/.test(cells[0])) continue;
    const [id, item, repo, files, status, proof = "", needs = ""] = cells;
    const mark = /\[( |~|x|!)\]/.exec(status);
    rows.push({
      id,
      item,
      repo,
      files: filesFromRow(files),
      filesCell: files,
      status,
      mark: mark ? mark[1] : " ",
      proof,
      needs: /^[—-]?$/.test(needs) ? "" : needs,
    });
  }
  return rows;
}

/**
 * Changes Ava proposes on her own: new rules and prompt tips from lessons, a
 * bug fix from a failure, a learned skill from what worked, and docs/features
 * from open roadmap rows. Deterministic, deduped, and never a command from data.
 */
export function proposeImprovements({
  lessons = "",
  roadmapText = "",
  roadmapRows = null,
  feedsText = "",
  reports = {},
  limit = 8,
} = {}) {
  const lessonList = typeof lessons === "string" ? lessonState(lessons).lessons : Array.isArray(lessons) ? lessons : Array.isArray(lessons?.lessons) ? lessons.lessons : [];
  const rows = Array.isArray(roadmapRows) ? roadmapRows : roadmapText ? roadmapRowsFromText(roadmapText) : [];
  const proposals = [];
  const push = (proposal) => {
    const title = clip(scrubSecrets(proposal.title, []), 160);
    if (!title) return;
    if (proposals.some((entry) => clip(entry.title, 160).toLowerCase() === title.toLowerCase())) return;
    proposals.push({ ...proposal, title, id: proposalId(title) });
  };
  for (const lesson of lessonList) {
    const id = lesson.id || "lesson";
    const rule = String(lesson.rule || "").trim();
    const worked = String(lesson.worked || "").trim();
    const failed = String(lesson.failed || "").trim();
    const task = String(lesson.task || lesson.asked || "").trim();
    if (lesson.lastingRule && (rule || worked)) {
      push({
        kind: "rule",
        title: `Add lasting rule: ${clip(rule || worked, 60)}`,
        files: ["docs/andrew-rules.md"],
        reason: `lesson ${id} was a lasting rule or preference`,
        source: `lesson:${id}`,
        rule: rule || worked,
        lessonId: id,
      });
    }
    if (failed) {
      push({
        kind: "bug",
        title: `Fix: ${clip(failed, 68)}`,
        files: [],
        reason: `lesson ${id} failed: ${failed}`,
        source: `lesson:${id}`,
        lessonId: id,
      });
    }
    if (rule && !lesson.lastingRule) {
      push({
        kind: "prompt",
        title: `Add prompt tip: ${clip(rule, 68)}`,
        files: ["docs/andrew-rules.md"],
        reason: `lesson ${id} named a rule that would have helped`,
        source: `lesson:${id}`,
        rule,
        lessonId: id,
      });
    }
    if (worked && !failed) {
      push({
        kind: "skill",
        title: `Learn skill: ${clip(task || worked, 68)}`,
        files: ["knowledge/LEARNED-SKILLS.md"],
        reason: `lesson ${id} worked: ${worked}`,
        source: `lesson:${id}`,
        lessonId: id,
      });
    }
  }
  for (const row of rows) {
    if (!row || row.mark !== " " || row.status?.includes("[x]")) continue;
    if (row.needs && /\bandy\b/i.test(row.needs)) continue;
    if (/waiting-on-andy/i.test(row.needs || "")) continue;
    const kind = row.files.some((file) => file.startsWith("docs/")) ? "docs" : "feature";
    push({
      kind,
      title: `${row.id}: ${clip(row.item, 76)}`,
      files: row.files,
      reason: `open roadmap row ${row.id}`,
      source: `roadmap:${row.id}`,
      needsDecision: Boolean(row.needs),
    });
  }
  // Reviewed feeds are knowledge; they are not queued as changes by themselves.
  void feedsText;
  void reports;
  return proposals.slice(0, Math.max(1, Math.trunc(Number(limit) || 8)));
}

/** One queued improvement from a finished user task (the daytime hook). */
export function queueFromTaskLesson({ queueText = "", lesson = {}, day = "" } = {}) {
  const proposals = proposeImprovements({ lessons: [lesson], limit: 4 });
  if (!proposals.length) return { text: queueText, queued: false, improvement: null };
  const out = queueImprovement(queueText, proposals[0], { day });
  return { text: out.text, queued: out.created, improvement: out.improvement, id: out.id };
}

/* ----------------------------- materialise and land ----------------------------- */

const slugify = (text = "") =>
  String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").split("-").filter(Boolean).slice(0, 8).join("-") || "improvement";

/**
 * The hard-limit gate for one proposal. "land" means allowed; "ask" means a
 * risky or user decision stops with one line; "refuse" means a hard limit was
 * hit and the line says which.
 */
export function improvementDecision(proposal = {}, { ledgerText = "", day = "", cap = DAILY_LAND_CAP, repo = SAFE_REPO, secrets = [] } = {}) {
  if (!proposal || typeof proposal !== "object") return { allowed: false, action: "refuse", line: "no proposal was given", violations: ["no proposal"] };
  if (proposal.repo && proposal.repo !== SAFE_REPO) {
    return { allowed: false, action: "refuse", line: `refused: ${proposal.repo} is a consumer repo and is never pushed`, violations: ["consumer repo"] };
  }
  const workflow = (proposal.files || []).some((file) => normChangePath(typeof file === "string" ? file : file.path).startsWith(".github/workflows/"));
  if (proposal.risky === true || proposal.needsDecision === true || proposal.needsUser === true || workflow) {
    const why = workflow ? "it changes a workflow" : String(proposal.reason || "it is risky or a decision for you");
    return { allowed: false, action: "ask", line: `Need your call on "${clip(proposal.title || proposal.id || "this change", 70)}": ${why}`, violations: [], question: `Need your call on "${clip(proposal.title || proposal.id || "this change", 70)}": ${why}` };
  }
  const actionCheck = proposal.action ? selfImproveActionAllowed(proposal.action) : { allowed: true };
  if (!actionCheck.allowed) return { allowed: false, action: "refuse", line: actionCheck.line, violations: [actionCheck.line] };
  const violations = changeViolations({ ...proposal, files: proposal.files || [] }, { repo, secrets });
  if (violations.length) return { allowed: false, action: "refuse", line: `refused: ${violations[0]}`, violations };
  const state = selfLedgerState(ledgerText || "");
  if (proposal.id && state.landed.some((row) => String(row.id || "") === String(proposal.id))) {
    return { allowed: false, action: "refuse", line: `already landed: ${proposal.id}`, violations: ["already landed"] };
  }
  if (day && countLandedToday(ledgerText || "", day) >= Math.max(0, Number(cap) || DAILY_LAND_CAP)) {
    return { allowed: false, action: "refuse", line: `daily cap reached: ${countLandedToday(ledgerText || "", day)} of ${cap} landed changes for ${day}`, violations: ["daily cap"] };
  }
  return { allowed: true, action: "land", line: "", violations: [] };
}

/**
 * Turn a proposal into file contents without a model for the safe, mechanical
 * kinds (rule, prompt, docs, skill). A bug or feature needs an agent-written
 * diff (`proposal.edits`); without one it is not materialised.
 */
export function materializeImprovement(proposal = {}, { rulesText = "", day = "", existing = {} } = {}) {
  if (proposal.edits && typeof proposal.edits === "object") {
    const files = {};
    for (const [path, content] of Object.entries(proposal.edits)) files[normChangePath(path)] = String(content ?? "");
    return { ok: Boolean(Object.keys(files).length), needsAgent: false, files, reason: "" };
  }
  if (proposal.kind === "rule" || proposal.kind === "prompt") {
    const rule = String(proposal.rule || proposal.title || "").replace(/^(?:Add lasting rule|Add prompt tip):\s*/i, "").trim();
    if (!rule) return { ok: false, needsAgent: false, files: {}, reason: "the proposal names no rule" };
    const out = appendRule(rulesText || existing["docs/andrew-rules.md"] || "", { rule, source: proposal.source || proposal.id || "self-improve", day });
    if (!out.added) return { ok: false, needsAgent: false, files: {}, reason: "the rule is already in docs/andrew-rules.md" };
    return { ok: true, needsAgent: false, files: { "docs/andrew-rules.md": out.text }, reason: "" };
  }
  if (proposal.kind === "docs") {
    const slug = slugify(proposal.title);
    const path = `docs/notes/${slug}.md`;
    const before = String(existing[path] ?? "");
    const body = before.trim()
      ? `${before.replace(/\s+$/, "")}\n\n## ${proposal.title}\n\n${proposal.reason || ""}\n\nSource: ${proposal.source || proposal.id || "ava"}\n`
      : `# ${proposal.title}\n\n${proposal.reason || ""}\n\nSource: ${proposal.source || proposal.id || "ava"}\n\nWritten ${day || "by Ava"}.\n`;
    return { ok: true, needsAgent: false, files: { [path]: body }, reason: "" };
  }
  if (proposal.kind === "skill") {
    const path = "knowledge/LEARNED-SKILLS.md";
    const before = String(existing[path] ?? "# Skills learned from finished jobs\n");
    const title = String(proposal.title || "").replace(/^Learn skill:\s*/i, "").trim() || "learned skill";
    const body = `${before.replace(/\s+$/, "")}\n\n## ${title}\n\n- when: ${proposal.reason || proposal.title}\n- source: ${proposal.source || proposal.id || "ava"}\n- learned: ${day || ""}\n`;
    return { ok: true, needsAgent: false, files: { [path]: body }, reason: "" };
  }
  return { ok: false, needsAgent: true, files: {}, reason: "this change needs an agent-written diff" };
}

function cleanFiles(applied) {
  if (Array.isArray(applied)) return applied;
  if (applied && Array.isArray(applied.files)) return applied.files;
  if (applied && applied.files && typeof applied.files === "object") {
    return Object.entries(applied.files).map(([path, content]) => ({ path, action: "edit", content: String(content ?? ""), addedText: String(content ?? "") }));
  }
  return [];
}

/**
 * Land one proposal through the worktree/gate/commit/merge sequence.
 *
 * All side effects are injected: `worktreeAdd`, `apply`, `runTests`, `commit`,
 * `merge`, `cleanup`. Nothing runs without the full suite passing, and the
 * change is one commit with one ledger row and a revert command.
 */
export async function landSelfImprovement({
  proposal = {},
  ledgerText = "",
  day = "",
  cap = DAILY_LAND_CAP,
  repo = SAFE_REPO,
  secrets = [],
  worktreeAdd,
  apply,
  runTests,
  commit,
  merge,
  cleanup = async () => {},
  now = Date.now(),
  r = "",
} = {}) {
  const decision = improvementDecision(proposal, { ledgerText, day, cap, repo, secrets });
  if (!decision.allowed) {
    return {
      landed: false,
      action: decision.action,
      line: decision.line,
      violations: decision.violations || [],
    };
  }
  for (const [name, fn] of [["worktreeAdd", worktreeAdd], ["apply", apply], ["runTests", runTests], ["commit", commit], ["merge", merge]]) {
    if (typeof fn !== "function") return { landed: false, action: "refuse", line: `self-improve: ${name} is required`, violations: [`${name} missing`] };
  }
  const slug = slugify(proposal.id || proposal.title);
  const branch = `ava/self-${slug}`;
  let worktree = "";
  try {
    const wt = await worktreeAdd({ branch, base: "HEAD", proposal });
    worktree = typeof wt === "string" ? wt : wt?.cwd || wt?.dir || "";
    if (!worktree) return { landed: false, action: "refuse", line: "self-improve: worktreeAdd returned no folder", violations: ["no worktree"] };
    const applied = await apply({ cwd: worktree, proposal, day, secrets });
    const files = cleanFiles(applied).map(normalizeFile);
    if (!files.length) return { landed: false, action: "refuse", line: "refused: the change named no files", violations: ["no files"] };
    const violations = changeViolations({ files, repo, action: proposal.action }, { repo, secrets });
    if (violations.length) return { landed: false, action: "refuse", line: `refused: ${violations[0]}`, violations };
    const testsRaw = await runTests({ cwd: worktree, full: true, command: "npm test", proposal, files });
    const tests = typeof testsRaw === "boolean" ? { ok: testsRaw, command: "npm test" } : (testsRaw || { ok: false, command: "npm test" });
    if (tests.ok !== true) {
      return { landed: false, action: "tests-failed", failed: true, branch, tests, line: `npm test failed (${Number(tests.failed || 0)} failed); the change was not landed` };
    }
    const message = `feat(ava): ${clip(proposal.title || proposal.id || "self-improvement", 72)}`;
    const committed = await commit({ cwd: worktree, message, files, proposal, tests });
    const sha = typeof committed === "string" ? committed.trim() : String(committed?.sha || "").trim();
    if (!sha) return { landed: false, action: "refuse", line: "self-improve: the commit returned no sha", violations: ["no commit"] };
    if (committed && typeof committed === "object" && Number(committed.commits || 1) !== 1) {
      return { landed: false, action: "refuse", line: "refused: one change must be one commit", violations: ["more than one commit"] };
    }
    const merged = await merge({ sha, branch, strategy: "fast-forward", proposal });
    const mergedOk = merged === true || (merged && merged.ok !== false && !merged.error);
    if (!mergedOk) {
      return { landed: false, action: "merge-failed", branch, sha, line: `could not land ${sha} on master; the branch ${branch} is kept for review` };
    }
    const row = selfImproveRow({
      proposal,
      sha,
      day,
      files: files.map((file) => file.path),
      tests,
      r: r || nextRNumber(ledgerText),
      time: new Date(Number(now) || Date.now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    const nextLedger = appendSelfLedger(ledgerText, row);
    const entry = { r: row.r, sha, title: row.title, kind: row.kind, files: row.files, revert: row.revert, day: row.day };
    return {
      landed: true,
      action: "landed",
      sha,
      commit: sha,
      branch,
      tests,
      row,
      ledgerText: nextLedger,
      reportEntry: entry,
      revert: row.revert,
      line: `landed ${sha}: ${row.title} — revert with: ${row.revert}`,
    };
  } catch (error) {
    return { landed: false, action: "failed", line: `self-improve stopped: ${scrubSecrets(String(error?.message || error), secrets)}` };
  } finally {
    try {
      if (worktree) await cleanup({ cwd: worktree, branch });
    } catch { /* cleanup is best effort; the line above already says what happened */ }
  }
}

/** Landed changes for the nightly report, newest last. */
export function landedReportEntries(ledgerText = "", day = "") {
  const rows = selfLedgerState(ledgerText || "").landed;
  const filtered = day ? rows.filter((row) => String(row.day || "") === String(day)) : rows;
  return filtered.map((row) => ({
    r: row.r || "",
    sha: row.sha || row.commit || "",
    title: row.title || "",
    kind: row.kind || "docs",
    files: Array.isArray(row.files) ? row.files : [],
    revert: row.revert || `git revert ${row.sha || row.commit || ""}`,
    day: row.day || "",
  }));
}
