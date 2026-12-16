/* ---------------------------------------------------------------------------
   The authority ladder.

   Three rungs, one table, and every action lands on exactly one of them:
   `alone`, `tell` (decide, then say what was decided) and `ask`. The table is
   `registry/authority.json` — data, not prose — so a rule can be added in one
   place, a decision can name the rule it matched, and a test can walk every
   rule.

   A decision is one line: when, the rule, what it chose, why, and how to undo
   it. That line goes to `docs/decisions.log`, which only ever grows.

   An action no rule covers is a gap: it asks, and `learnRule()` writes the new
   rule into the table, so the next one of its kind is decided without Andy.

   Nothing here reads a file, so the browser surfaces can import it; the write
   half lives in `scripts/lib/decisions.mjs`.
   --------------------------------------------------------------------------- */

/** Where the table lives, relative to the repo root. */
export const AUTHORITY_PATH = "registry/authority.json";

/** Where every decision lands. */
export const DECISIONS_LOG = "docs/decisions.log";

/** The rungs, by id, in the order the ladder climbs. */
export const RUNGS = Object.freeze(["alone", "tell", "ask"]);

/** A value the table does not know is a broken table, not a quiet default. */
function assertTable(table) {
  if (!table || !Array.isArray(table.rules) || !table.rules.length) {
    throw new Error("authority: the ladder has no rules");
  }
  const rungs = new Set((table.rungs || []).map((rung) => rung.id));
  for (const id of RUNGS) if (!rungs.has(id)) throw new Error(`authority: the ladder is missing the ${id} rung`);
  const seen = new Set();
  for (const rule of table.rules) {
    if (!rule.id) throw new Error("authority: a rule has no id");
    if (seen.has(rule.id)) throw new Error(`authority: two rules share the id ${rule.id}`);
    seen.add(rule.id);
    if (!rungs.has(rule.rung)) throw new Error(`authority: rule ${rule.id} names a rung that does not exist`);
    if (!Array.isArray(rule.when?.kind) || !rule.when.kind.length) {
      throw new Error(`authority: rule ${rule.id} names no action kind`);
    }
  }
  return table;
}

/** Whether one rule's `when` holds for an action: the kind, then every condition. */
export function ruleMatches(rule, action = {}) {
  const when = rule?.when || {};
  const kinds = Array.isArray(when.kind) ? when.kind : [];
  if (!kinds.includes(action.kind)) return false;
  const lines = Number(action.lines);
  for (const [key, wanted] of Object.entries(when)) {
    if (key === "kind") continue;
    if (key === "minLines") {
      if (!Number.isFinite(lines) || lines < wanted) return false;
      continue;
    }
    if (key === "maxLines") {
      if (!Number.isFinite(lines) || lines > wanted) return false;
      continue;
    }
    if (action[key] !== wanted) return false;
  }
  return true;
}

/**
 * The rung one action lands on, and the rule that put it there.
 *
 * The first matching rule wins; the rules are written so that a more specific
 * rule (over 300 lines, not ours) sits above the general one. When no rule
 * matches, the answer is the fallback rung and `gap: true`: the caller asks,
 * then writes the rule.
 */
export function classify(action = {}, table) {
  const ladder = assertTable(table);
  for (const rule of ladder.rules) {
    if (ruleMatches(rule, action)) {
      return { rung: rule.rung, rule: rule.id, text: rule.text, gap: false, tells: rungTells(rule.rung, ladder) };
    }
  }
  const fallback = ladder.fallback || { id: "no-rule", rung: "ask", text: "no rule covers this action" };
  return { rung: fallback.rung, rule: fallback.id, text: fallback.text, gap: true, tells: rungTells(fallback.rung, ladder) };
}

/** Whether a rung tells Andy afterwards. `alone` does not. */
export function rungTells(rungId, table) {
  const rung = (table?.rungs || []).find((entry) => entry.id === rungId);
  return rung ? rung.tells === true : rungId !== "alone";
}

/**
 * Every rung an action could land on — the totality check. A correct table
 * gives exactly one; this exists so the test can say so out loud rather than
 * trusting the loop's shape.
 */
export function rungsFor(action = {}, table) {
  const ladder = assertTable(table);
  const hits = ladder.rules.filter((rule) => ruleMatches(rule, action)).map((rule) => rule.rung);
  return hits.length ? hits : [ladder.fallback?.rung || "ask"];
}

/** One line, never two: a newline inside a field would break the log's shape. */
const flat = (value) => String(value ?? "").replace(/\s*\n\s*/g, " ").trim();

/**
 * The line a decision leaves behind: time, rule, rung, what it chose, why, and
 * how to undo it. Stable field order, ` · ` between fields, so a reader and a
 * test can both split it.
 */
export function decisionLine(decision = {}, at = new Date()) {
  const time = at instanceof Date ? at.toISOString().replace(/\.\d{3}Z$/, "Z") : String(at);
  const fields = {
    rule: flat(decision.rule || "no-rule"),
    rung: flat(decision.rung || "ask"),
    action: flat(decision.action || ""),
    chose: flat(decision.chose || ""),
    why: flat(decision.why || ""),
    undo: flat(decision.undo || "nothing to undo"),
  };
  for (const [key, value] of Object.entries(fields)) {
    if (!value) throw new Error(`decisions: a decision needs a ${key}`);
  }
  return [
    time,
    `rule=${fields.rule}`,
    `rung=${fields.rung}`,
    `action=${fields.action}`,
    `chose=${fields.chose}`,
    `why=${fields.why}`,
    `undo=${fields.undo}`,
  ].join(" · ");
}

/** The log as records, one per line; blank lines are ignored, a broken line is named. */
export function parseDecisions(text = "") {
  return String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const parts = line.split(" · ");
      const out = { time: parts[0], raw: line, line: index + 1 };
      for (const part of parts.slice(1)) {
        const at = part.indexOf("=");
        if (at < 0) throw new Error(`decisions: line ${index + 1} has a field with no name`);
        out[part.slice(0, at)] = part.slice(at + 1);
      }
      return out;
    });
}

/** The rule to add after a gap: same shape as every other rule, so the table stays one table. */
export function ruleForGap(action = {}, { id, rung = "ask", text } = {}) {
  if (!action.kind) throw new Error("authority: a gap rule needs the action's kind");
  const kinds = Array.isArray(action.kind) ? action.kind : [action.kind];
  return {
    id: id || `gap-${kinds.join("-")}`.replace(/[^a-z0-9-]/gi, "-").toLowerCase(),
    rung,
    when: { kind: kinds },
    text: text || `Seen once and decided by Andy: ${kinds.join(", ")}.`,
  };
}

/** The table with one rule added, or the same table when the id is already there. */
export function withRule(table, rule) {
  const ladder = assertTable(table);
  if (ladder.rules.some((entry) => entry.id === rule.id)) return ladder;
  return { ...ladder, rules: [...ladder.rules, rule] };
}

/** Every rung the log holds, counted — the number a pass reports. */
export function decisionCounts(records = []) {
  const counts = { alone: 0, tell: 0, ask: 0, gap: 0 };
  for (const record of records) {
    if (record.rung in counts) counts[record.rung] += 1;
    if (record.rule === "no-rule") counts.gap += 1;
  }
  return counts;
}
