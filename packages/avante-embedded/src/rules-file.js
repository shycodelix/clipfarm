/* ---------------------------------------------------------------------------
   The user's rules and preferences — one file, read on every turn.

   `docs/andrew-rules.md` is shared by Ava, Buffy and Freebuff so a lasting
   preference learned in one place is read in all of them. This module is pure:
   it parses the file, renders the block a prompt carries, and appends a learned
   rule without rewriting a line above it. Secrets are scrubbed before any text
   leaves, and a rule that holds a secret is refused.
   --------------------------------------------------------------------------- */

import { containsSecret, scrubSecrets } from "./ava-secrets.js";
import { utf8Length } from "./recall.js";

export const ANDREW_RULES_PATH = "docs/andrew-rules.md";
export const RULES_SECTION = "## Rules";
export const PREFERENCES_SECTION = "## Preferences";
export const LEARNED_SECTION = "## Learned rules";

function bulletLines(body = "") {
  return String(body)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter((line) => line && !/^\(none yet\)$/i.test(line));
}

/** Split the file into its `## ` sections, keeping the text. */
export function rulesSections(text = "") {
  const sections = {};
  let current = "";
  for (const raw of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const head = /^##\s+(.+)$/.exec(raw.trim());
    if (head) {
      current = head[1].trim();
      sections[current] = [];
      continue;
    }
    if (!current) continue;
    sections[current].push(raw);
  }
  const out = {};
  for (const [name, lines] of Object.entries(sections)) out[name] = lines.join("\n").trim();
  return out;
}

/** The rules, preferences and learned rules the file holds. */
export function parseRulesFile(text = "") {
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  const sections = rulesSections(raw);
  const rules = bulletLines(sections.Rules || "");
  const preferences = bulletLines(sections.Preferences || "");
  const learned = bulletLines(sections["Learned rules"] || "");
  return { raw, sections, rules, preferences, learned, count: rules.length + preferences.length + learned.length };
}

/**
 * The block a prompt carries every turn. Empty text (or a file with no rules)
 * gives the empty string, never a bare header.
 */
export function rulesBlock(text = "", { cap = 2048 } = {}) {
  const parsed = parseRulesFile(text);
  if (!parsed.count) return "";
  const safe = [];
  const add = (label, list) => {
    for (const item of list) {
      const clean = scrubSecrets(item, []).replace(/\s+/g, " ").trim();
      if (clean) safe.push(`- ${label}${label ? ": " : ""}${clean}`);
    }
  };
  add("rule", parsed.rules);
  add("preference", parsed.preferences);
  add("learned", parsed.learned);
  let lines = safe;
  const head = "<andrew-rules>\nthe user's standing rules and preferences; read them every turn.\n";
  const tail = "\n</andrew-rules>";
  let block = `${head}${lines.join("\n")}${tail}`;
  while (utf8Length(block) > cap && lines.length > 1) {
    lines = lines.slice(0, -1);
    block = `${head}${lines.join("\n")}${tail}`;
  }
  return utf8Length(block) > cap ? "" : block;
}

/** The rules text `status.json` publishes, scrubbed and bounded. */
export function rulesForStatus(text = "", { cap = 2048 } = {}) {
  const raw = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!raw) return "";
  return scrubSecrets(raw, []).slice(0, cap);
}

/**
 * Append one learned rule to `docs/andrew-rules.md`.
 *
 * - One line, never a list inside a rule.
 * - Deduplicated case-insensitively against every rule already in the file.
 * - A rule that looks like a secret is refused, not stored.
 * - The bytes above the Learned rules section are never rewritten.
 */
export function appendRule(text = "", { rule = "", source = "", day = "" } = {}) {
  const clean = scrubSecrets(String(rule ?? "").replace(/\s+/g, " ").trim(), []);
  if (!clean) throw new Error("rules: a learned rule needs words");
  if (containsSecret(String(rule ?? ""), [])) throw new Error("rules: a learned rule cannot hold a secret");
  const parsed = parseRulesFile(text);
  const fold = (value) => String(value).toLowerCase().replace(/\s+/g, " ").trim();
  const bare = (value) => fold(value).replace(/\s*\([^()]*\)\s*$/, "");
  const existing = [...parsed.rules, ...parsed.preferences, ...parsed.learned].find((entry) => bare(entry) === fold(clean));
  if (existing) return { text: String(text ?? ""), added: false, line: `- ${clean}`, rule: clean };
  const tail = source ? ` (${scrubSecrets(source, [])}${day ? `, ${day}` : ""})` : day ? ` (${day})` : "";
  const line = `- ${clean}${tail}`;
  let raw = String(text ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) raw = "# Andrew's rules and preferences\n";
  const sectionRe = /^##\s+Learned rules\s*$/m;
  if (!sectionRe.test(raw)) {
    if (!raw.endsWith("\n")) raw += "\n";
    raw += `\n${LEARNED_SECTION}\n${line}\n`;
    return { text: raw, added: true, line, rule: clean };
  }
  const lines = raw.split("\n");
  let headAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##\s+Learned rules\s*$/.test(lines[i].trim())) {
      headAt = i;
      break;
    }
  }
  let endAt = lines.length;
  for (let i = headAt + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) {
      endAt = i;
      break;
    }
  }
  const kept = [];
  for (let i = headAt + 1; i < endAt; i += 1) {
    if (/^-\s+\(none yet\)\s*$/i.test(lines[i].trim())) continue;
    kept.push(lines[i]);
  }
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  const next = [
    ...lines.slice(0, headAt + 1),
    ...kept,
    line,
    ...(endAt < lines.length ? ["", ...lines.slice(endAt)] : []),
  ];
  return { text: `${next.join("\n").replace(/\n+$/, "")}\n`, added: true, line, rule: clean };
}
