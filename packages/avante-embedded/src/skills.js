/* ---------------------------------------------------------------------------
   The skill router.

   A skill is data, not code. `registry/skills.json` says when a skill applies,
   what it costs and where it may run; this module reads that file and picks at
   most two skills for a piece of work. Nothing here knows the name of a single
   skill, so adding one is an edit to the JSON, never an edit here.

   The rules the pick follows, in order:
   - a skill runs only on a surface it lists (`applies_to`), never elsewhere;
   - a skill runs only inside its `scope`, and `scope: null` means any repo;
   - a skill that failed twice is `flaky`, and is skipped for a day, with the
     reason kept in the state file;
   - a keyword must match as a whole word, and one keyword is the floor, because
     a single shared word ("change", "build") is noise, not a match;
   - two skills in one `group` are two answers to one question, so only the
     better one runs;
   - among the rest, the strongest match wins, then the cheapest, then the
     narrower scope. A scoped skill beats a general one on a tie;
   - plain words like "use the review skill" pick that one skill for every
     entry point, and every registered skill names its repo, licence and path.
   --------------------------------------------------------------------------- */

import { isPermissiveAbsorbLicence } from "./absorb-ledger.js";

/** Cheapest first. A pick never prefers a heavy skill over a cheap one on a tie. */
export const COST_ORDER = { cheap: 0, normal: 1, heavy: 2 };

/** How long a skill that failed twice is skipped, in milliseconds. */
export const FLAKY_MS = 24 * 60 * 60 * 1000;

/** One request gets at most this many skills, even if a caller asks for more. */
export const MAX_SKILLS_PER_REQUEST = 2;

/** The four agent entry points; all four read the same skill list. */
export const SKILL_ENTRY_POINTS = Object.freeze(["telegram", "desktop", "cli", "engine"]);

/** The router surface each entry point uses for automatic picks. */
export const ENTRY_POINT_SURFACES = Object.freeze({
  telegram: "chat",
  desktop: "chat",
  cli: "command",
  engine: "heartbeat",
});

/** How many words of a skill's `when` may contribute to a match. */
const WHEN_WORDS = 12;

/**
 * The floor for a pick: one keyword match is worth three.
 *
 * A `when` word in common ("change", "works", "build") appears in most requests.
 * A skill is picked only when a real keyword matches. An empty pick is a better
 * answer than a guess.
 */
export const MIN_SCORE = 3;

const STOP = new Set([
  "a", "an", "and", "or", "the", "to", "of", "in", "on", "for", "is", "it", "be",
  "must", "that", "this", "with", "when", "are", "as", "at", "by", "from", "if",
]);

function words(text) {
  return String(text || "")
    .toLowerCase()
    .split(/[^a-z0-9_.:-]+/i)
    .filter((word) => word.length > 2 && !STOP.has(word));
}

/**
 * True when a keyword appears as itself, not inside a longer word.
 *
 * A plain substring test made "ui" match "build" and picked a design skill for
 * a Rust change. ASCII keywords need word edges; a keyword with a non-ASCII
 * character (读帖, 小宇宙) has no word edges, so it stays a substring test.
 */
export function keywordHit(haystack, keyword) {
  const needle = String(keyword || "").toLowerCase();
  if (!needle) return false;
  if (/[^\x00-\x7F]/.test(needle)) return haystack.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("\\b" + escaped + "\\b", "i").test(haystack);
}

/**
 * Check a registry before a pick trusts it.
 *
 * A bad row is a loud error, not a skipped row: a skill that silently does not
 * exist looks exactly like a skill that did not match.
 */
export function validateRegistry(doc) {
  if (!doc || !Array.isArray(doc.skills)) throw new Error("the registry has no skills array");
  const seen = new Set();
  for (const [index, skill] of doc.skills.entries()) {
    const where = `skills[${index}]${skill && skill.name ? ` (${skill.name})` : ""}`;
    if (!skill || typeof skill.name !== "string" || !skill.name.trim()) throw new Error(`${where} has no name`);
    if (seen.has(skill.name)) throw new Error(`${where} is a duplicate name`);
    seen.add(skill.name);
    if (typeof skill.when !== "string" || !skill.when.trim()) throw new Error(`${where} has no when`);
    if (!Array.isArray(skill.keywords)) throw new Error(`${where} has no keywords array`);
    if (!(skill.cost in COST_ORDER)) throw new Error(`${where} has cost "${skill.cost}"`);
    if (!Array.isArray(skill.applies_to) || skill.applies_to.length === 0) {
      throw new Error(`${where} names no surface in applies_to`);
    }
    if (skill.scope !== null && !Array.isArray(skill.scope)) {
      throw new Error(`${where} has scope ${JSON.stringify(skill.scope)}; use null or an array`);
    }
    if (skill.group !== undefined && (typeof skill.group !== "string" || !skill.group.trim())) {
      throw new Error(`${where} has an empty group; use a name or leave it out`);
    }
    if (typeof skill.repo !== "string" || !skill.repo.trim()) throw new Error(`${where} has no repo`);
    if (typeof skill.licence !== "string" || !skill.licence.trim()) throw new Error(`${where} has no licence`);
    if (typeof skill.path !== "string" || !skill.path.trim()) throw new Error(`${where} has no path`);
    if (skill.path.startsWith("/") || skill.path.includes("..")) throw new Error(`${where} has an unsafe path`);
    if (skill.aliases !== undefined) {
      if (!Array.isArray(skill.aliases) || skill.aliases.some((alias) => typeof alias !== "string" || !alias.trim())) {
        throw new Error(`${where} aliases must be a list of names`);
      }
    }
    if (skill.source === "vendored") {
      if (!isPermissiveAbsorbLicence(skill.licence)) throw new Error(`${where} vendored licence ${skill.licence} is not permissive`);
      if (!skill.path.startsWith("vendor/")) throw new Error(`${where} vendored path must stay under vendor/`);
    }
  }
  return doc;
}

const normalizeName = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Plain words that name one skill: "use the review skill", "load tdd skill".
 * Matches the skill name, an alias, or a short keyword phrase; null when the
 * words do not name a skill.
 */
export function explicitSkillPick(registry, text) {
  const source = String(text || "");
  const match = source.match(/\b(?:use|load|run|apply|switch\s+to|pick)\s+(?:the\s+)?(.+?)\s+skill\b/i);
  if (!match) return null;
  const wanted = normalizeName(match[1]);
  if (!wanted) return null;
  const skills = Array.isArray(registry?.skills) ? registry.skills : [];
  const exact = skills.filter((skill) => [skill.name, ...(skill.aliases || [])].some((name) => normalizeName(name) === wanted));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact.slice().sort((a, b) => a.name.localeCompare(b.name))[0];
  const partial = skills.filter((skill) => {
    const names = [skill.name, ...(skill.aliases || [])].map(normalizeName);
    const keywords = (skill.keywords || []).map(normalizeName);
    return names.some((name) => name.includes(wanted)) || keywords.includes(wanted);
  });
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) return partial.slice().sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))[0];
  return null;
}

/** The same list for every entry point. Telegram, desktop, CLI and loops agree. */
export function skillListFor(registry, entryPoint = "cli") {
  if (!SKILL_ENTRY_POINTS.includes(entryPoint)) throw new Error(`unknown skill entry point ${entryPoint}`);
  validateRegistry(registry);
  return registry.skills.map((skill) => ({ ...skill }));
}

export const telegramSkillList = (registry) => skillListFor(registry, "telegram");
export const desktopSkillList = (registry) => skillListFor(registry, "desktop");
export const cliSkillList = (registry) => skillListFor(registry, "cli");
export const engineSkillList = (registry) => skillListFor(registry, "engine");

/** Resolve the router surface for an entry point. */
export function surfaceForEntryPoint(entryPoint) {
  if (!SKILL_ENTRY_POINTS.includes(entryPoint)) throw new Error(`unknown skill entry point ${entryPoint}`);
  return ENTRY_POINT_SURFACES[entryPoint];
}

/** One skill row by name, for loading its Markdown as-is. */
export function resolveSkill(registry, name) {
  validateRegistry(registry);
  return registry.skills.find((skill) => skill.name === name) || null;
}

/** Wrap loaded Markdown without changing a word of it. */
export function skillPromptBlock(skill, markdown) {
  return `Skill ${skill.name} (repo ${skill.repo}, licence ${skill.licence}, path ${skill.path}):\n${String(markdown ?? "")}`;
}

/** True when the skill is out of the rotation right now. */
export function isFlaky(state, name, now = Date.now()) {
  const entry = state && state[name];
  return Boolean(entry && entry.flakyUntil && Date.parse(entry.flakyUntil) > now);
}

/**
 * Count one failure, and take the skill out of rotation on the second.
 *
 * The reason is kept with the count, because "flaky" with no reason is a fact
 * nobody can act on.
 */
export function recordFailure(state, name, reason, now = Date.now()) {
  const next = { ...(state || {}) };
  const entry = next[name] || { failures: 0 };
  const failures = (entry.failures || 0) + 1;
  next[name] = {
    failures,
    lastReason: String(reason || "").slice(0, 300),
    lastFailedAt: new Date(now).toISOString(),
    ...(failures >= 2 ? { flakyUntil: new Date(now + FLAKY_MS).toISOString() } : {}),
  };
  return next;
}

/** The reason a skill is skipped, or null when it may run. */
export function skipReason(skill, { repo, surface, state, now = Date.now() }) {
  if (!skill.applies_to.includes(surface)) return `not on the ${surface} surface`;
  if (skill.scope !== null && !skill.scope.includes(repo)) return `outside its scope (${repo})`;
  if (isFlaky(state, skill.name, now)) {
    const entry = state[skill.name] || {};
    return `flaky until ${entry.flakyUntil}: ${entry.lastReason || "no reason recorded"}`;
  }
  return null;
}

/** How strongly one skill matches a request. Below MIN_SCORE means it does not. */
export function scoreSkill(skill, text) {
  const haystack = String(text || "").toLowerCase().replace(/\s+/g, " ");
  const tokens = new Set(words(haystack));
  let score = 0;
  const hits = [];
  for (const keyword of skill.keywords) {
    if (keywordHit(haystack, keyword)) {
      score += 3;
      hits.push(String(keyword).toLowerCase());
    }
  }
  for (const word of words(skill.when).slice(0, WHEN_WORDS)) {
    if (tokens.has(word) && !hits.includes(word)) {
      score += 1;
      hits.push(word);
    }
  }
  return { score, hits };
}

/**
 * Pick at most `limit` skills for one request.
 *
 * Returns an empty list when nothing matches. An empty list is a real answer:
 * the router never pads a pick to look busy.
 */
export function pickSkills({
  registry,
  text,
  repo,
  surface = "command",
  limit = 2,
  state = {},
  now = Date.now(),
}) {
  validateRegistry(registry);
  const askedLimit = Number.isFinite(Number(limit)) ? Math.max(0, Math.trunc(Number(limit))) : MAX_SKILLS_PER_REQUEST;
  const capLimit = Math.min(MAX_SKILLS_PER_REQUEST, askedLimit);
  if (capLimit === 0) return [];
  const explicit = explicitSkillPick(registry, text);
  if (explicit && !skipReason(explicit, { repo, surface, state, now })) {
    return [{
      name: explicit.name,
      cost: explicit.cost,
      scope: explicit.scope,
      score: 99,
      why: "explicit request",
      explicit: true,
    }];
  }
  const scored = [];
  for (const skill of registry.skills) {
    const skipped = skipReason(skill, { repo, surface, state, now });
    if (skipped) continue;
    const { score, hits } = scoreSkill(skill, text);
    if (score < MIN_SCORE) continue;
    scored.push({ skill, score, hits });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const cost = COST_ORDER[a.skill.cost] - COST_ORDER[b.skill.cost];
    if (cost !== 0) return cost;
    // Narrower scope first: a skill that names this repo is a better fit than
    // one that will run anywhere.
    const narrow = Number(a.skill.scope === null) - Number(b.skill.scope === null);
    if (narrow !== 0) return narrow;
    return a.skill.name.localeCompare(b.skill.name);
  });

  const cap = capLimit;
  const usedGroups = new Set();
  const picked = [];
  for (const candidate of scored) {
    if (picked.length >= cap) break;
    const group = candidate.skill.group;
    if (group && usedGroups.has(group)) continue;
    if (group) usedGroups.add(group);
    picked.push(candidate);
  }
  return picked.map(({ skill, score, hits }) => ({
    name: skill.name,
    cost: skill.cost,
    scope: skill.scope,
    score,
    why: hits.slice(0, 6).join(", "),
  }));
}

/** Pick skills for one of the four entry points, on that entry point's surface. */
export function pickSkillsForEntryPoint({ entryPoint = "cli", ...options } = {}) {
  return pickSkills({ ...options, surface: surfaceForEntryPoint(entryPoint) });
}

/** The line a reply carries: `skills: rust-anything, ponytail`. */
export function skillsLine(picks) {
  const names = (picks || []).map((pick) => pick.name);
  return `skills: ${names.length ? names.join(", ") : "none"}`;
}

/** The long form, for `skills: why`. */
export function whyReport(picks) {
  if (!picks || picks.length === 0) return ["no skill matched; nothing was picked"];
  return picks.map(
    (pick) => `${pick.name} — cost ${pick.cost}, score ${pick.score}, matched: ${pick.why}`,
  );
}
