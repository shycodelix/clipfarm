/* ---------------------------------------------------------------------------
   The model policy (master brief section 22).

   One table says what each lane is for; this module answers four questions
   from it, and nothing else: which lane takes this task, how many steps of the
   ensemble run, which lane checks the draft, and what the reply says.

   The table is `registry/models.json`. `DEFAULT_POLICY` is the same data in the
   module, because a browser surface cannot read a file and a Telegram worker
   should not hold two copies. `scripts/test-policy.mjs` fails when the two
   disagree, so the duplicate cannot drift.

    Andy's names are the names. Powerful / Balanced / Cheap are the old names,
   and they resolve to his modes rather than being shown anywhere.

   Free-first ranking sits on top of the pick: `rankLanes` orders the enabled
   lanes by measured quality per cost — free lanes first, then cheap
   open-weight lanes ranked by index over price, then paid only when the
   balance unlocks them — and `nextLane` walks that order once when a lane
   rate-limits or runs out of credit, then reports. The table it reads is
   `registry/models.json`, the one table in the repo; the ranking is computed
   from it, never hand-copied.
   --------------------------------------------------------------------------- */

/** The free-first order every pick walks: free, then cheap open-weight, then paid. */
export const LANE_RANK = Object.freeze(["free", "thirsty", "paid"]);

/**
 * A lane's measured quality per cost. `index` is the measured quality score
 * the registry carries; cost is the blended token price in cents per million,
 * floored so a free lane (price 0) ranks by quality alone and never divides
 * by zero. Higher is better.
 */
export function laneValue(lane) {
  const index = Number.isFinite(lane?.index) ? lane.index : 0;
  const cost = Math.max(0.01, (Number(lane?.price_in) || 0) + (Number(lane?.price_out) || 0));
  return Math.round((index / cost) * 1000) / 1000;
}

/**
 * The enabled lanes, ranked free-first by measured value. `allowPaid` gates
 * the paid tier: false (the default) stops the walk at the cheap lanes, so a
 * pick can never reach a paid lane the balance has not unlocked.
 */
export function rankLanes(policy, { allowPaid = false, role = null } = {}) {
  const tiers = allowPaid ? LANE_RANK : LANE_RANK.filter((tier) => tier !== "paid");
  return (policy?.models || [])
    .filter((lane) => lane?.enabled && tiers.includes(lane.tier) && (!role || lane.roles?.includes(role)))
    .sort((a, b) => {
      const tier = LANE_RANK.indexOf(a.tier) - LANE_RANK.indexOf(b.tier);
      if (tier) return tier;
      return laneValue(b) - laneValue(a) || b.index - a.index || a.id.localeCompare(b.id);
    });
}

/**
 * The next lane after `currentId` in the free-first order — the one step a
 * rate limit or credit error may take. Returns null at the end of the walk:
 * the router tries once more, then reports, never loops.
 */
export function nextLane(policy, currentId, options = {}) {
  const ranked = rankLanes(policy, options);
  const at = ranked.findIndex((lane) => lane.id === currentId);
  if (at < 0) return ranked[0] || null;
  return ranked[at + 1] || null;
}

/**
 * Record which lane won and why — the one line a surface appends next to the
 * pick. `why` names the tier it came from, so a reader can see the walk:
 * "free lane · quality 42 at 0.00¢" or "2nd free lane after a rate limit".
 */
export function laneReport(lane, { why = "" } = {}) {
  if (!lane) return "model: none (no lane won)";
  const cost = (Number(lane.price_in) || 0) + (Number(lane.price_out) || 0);
  const tier = lane.tier === "free" ? "free lane" : lane.tier === "paid" ? "paid lane (balance unlocked)" : "cheap lane";
  return `${tier} · quality ${lane.index} at ${cost.toFixed(2)}¢/M${why ? ` · ${why}` : ""}`;
}

/** Andy's modes, exactly as section 22.5 writes them. */
export const MODES = [
  { id: "ensemble", label: "Auto (Opus Ensemble)" },
  { id: "budget", label: "Auto (Budget / Free-Only)" },
  { id: "manual", label: "Manual <model_id>" },
];

/** The four effort values. `Auto` is the router choosing from the task. */
export const EFFORTS = ["Auto", "Low", "Balanced", "High"];

/** The five ensemble steps, in order. */
export const STEPS = ["plan", "draft", "check", "revise", "escalate"];

/** What each effort runs. `revise` implies the check that feeds it. */
export const EFFORT_STEPS = {
  Low: ["draft"],
  Balanced: ["plan", "draft", "check"],
  High: ["plan", "draft", "check", "revise"],
};

/** The task a prompt is: code, text or depth. */
export const TASKS = ["code", "text", "deep"];

/** The word that opens a code task. Matched as whole words only. */
const CODE_WORDS = ["fix", "patch", "refactor", "test", "tests", "implement", "commit", "diff", "rename"];
const DEEP_WORDS = ["why", "spec", "design", "architecture", "whole repo", "explain"];

/** The same data as `registry/models.json`. The test holds the two equal. */
export const DEFAULT_POLICY = {
  modes: MODES,
  efforts: [
    { id: "Auto" },
    { id: "Low" },
    { id: "Balanced" },
    { id: "High" },
  ],
  models: [
    { id: "z-ai/glm-5.4", index: 42, price_in: 0, price_out: 0, tier: "free", roles: ["code-lead"], enabled: true, never_for: ["long prose"] },
    { id: "deepseek/deepseek-v4.1-flash-1017", index: 32, price_in: 0, price_out: 0, tier: "free", roles: ["text"], enabled: true, never_for: ["multi-file code"] },
    { id: "gpt-6-luna", index: 30, price_in: 0, price_out: 0, tier: "free", roles: ["rescue"], enabled: true, never_for: ["first choice"] },
    { id: "kimi-k3.1-pro", index: 47, price_in: 0, price_out: 0, tier: "free", roles: ["deep-read"], enabled: true, never_for: ["cheap churn"] },
    { id: "claude-opus-5.5", index: 58, price_in: 15, price_out: 75, tier: "paid", roles: ["escalation"], enabled: true, never_for: ["routine work"] },
    { id: "meta/muse-ember-1.1:free", index: 41, price_in: 0, price_out: 0, tier: "free", roles: ["last-resort"], enabled: true, restricted: true, never_for: ["multi-file code", "anything a user waits on"] },
    // Probed 2026-12-11 at 2000 tokens: each of these answered 429
    // `free-models-per-day` with no text, so none is in the pool until a probe
    // produces real text. The registry carries the same note.
    { id: "recursive/flint-v1.1:free", index: 28, price_in: 0, price_out: 0, tier: "free", roles: ["text", "fallback"], enabled: false, never_for: ["multi-file code"] },
    { id: "nvidia/nemotron-3-ultra-550b-a55b:free", index: 35, price_in: 0, price_out: 0, tier: "free", roles: ["code-lead", "fallback"], enabled: false, never_for: ["long prose"] },
    { id: "google/gemma-4-31b-it:free", index: 27, price_in: 0, price_out: 0, tier: "free", roles: ["text", "fallback"], enabled: false, never_for: ["multi-file code"] },
    { id: "nvidia/nemotron-3.5-super-vl:free", index: 26, price_in: 0, price_out: 0, tier: "free", roles: ["deep-read", "fallback"], enabled: false, never_for: [] },
    { id: "nvidia/nemotron-3.5-lightning:free", index: 24, price_in: 0, price_out: 0, tier: "free", roles: ["text", "fallback"], enabled: false, never_for: [] },
    { id: "openrouter/free", index: 30, price_in: 0, price_out: 0, tier: "free", roles: ["fallback"], enabled: true, never_for: ["multi-file code"] },
    // APINEX free lanes share the policy's jobs. Their indices sit under the
    // OpenRouter twins so the balanced pick stays unchanged until OpenRouter is
    // cooling or spent; `/model` still lists and can pin them by id.
    { id: "free/glm-5.3-flash", index: 40, price_in: 0, price_out: 0, tier: "free", roles: ["code-lead"], enabled: true, restricted: false, never_for: ["long prose"] },
    { id: "free/glm-5.3", index: 39, price_in: 0, price_out: 0, tier: "free", roles: ["code-lead"], enabled: true, never_for: ["long prose"] },
    { id: "free/deepseek-v4.1-flash", index: 31, price_in: 0, price_out: 0, tier: "free", roles: ["text"], enabled: true, never_for: ["multi-file code"] },
    { id: "free/gpt-6-luna", index: 29, price_in: 0, price_out: 0, tier: "free", roles: ["rescue"], enabled: true, never_for: ["first choice"] },
    { id: "free/kimi-k3", index: 46, price_in: 0, price_out: 0, tier: "free", roles: ["deep-read"], enabled: true, never_for: ["cheap churn"] },
    { id: "free/deepseek-v4-pro-0813", index: 45, price_in: 0, price_out: 0, tier: "free", roles: ["deep-read"], enabled: true, never_for: ["cheap churn"] },
    { id: "free/muse-spark-1.3", index: 20, price_in: 0, price_out: 0, tier: "free", roles: ["last-resort"], enabled: true, restricted: true, never_for: ["multi-file code", "anything a user waits on"] },
  ],
};

/** The shapes the old names map to. Shown nowhere; accepted everywhere. */
export const LEGACY_MODES = {
  powerful: "ensemble",
  balanced: "budget",
  cheap: "budget",
};

/**
 * Check a policy before a pick trusts it. A bad row is a loud error: a lane
 * that silently does not exist looks exactly like a lane that was not picked.
 */
export function validatePolicy(doc) {
  if (!doc || !Array.isArray(doc.models) || doc.models.length === 0) {
    throw new Error("the policy has no models array");
  }
  const ids = new Set();
  for (const [index, lane] of doc.models.entries()) {
    const where = `models[${index}]${lane && lane.id ? ` (${lane.id})` : ""}`;
    if (!lane || typeof lane.id !== "string" || !lane.id.trim()) throw new Error(`${where} has no id`);
    if (ids.has(lane.id)) throw new Error(`${where} is a duplicate id`);
    ids.add(lane.id);
    if (!Array.isArray(lane.roles) || lane.roles.length === 0) throw new Error(`${where} names no role`);
    if (!["free", "thirsty", "paid"].includes(lane.tier)) throw new Error(`${where} has tier "${lane.tier}"`);
    if (typeof lane.enabled !== "boolean") throw new Error(`${where} has no enabled boolean`);
    if (!Number.isFinite(lane.index)) throw new Error(`${where} has no numeric index`);
  }
  for (const role of ["code-lead", "text", "rescue", "deep-read", "escalation"]) {
    if (!doc.models.some((lane) => lane.enabled && lane.roles.includes(role))) {
      throw new Error(`no enabled lane fills the ${role} job`);
    }
  }
  return true;
}

/** A lane by id or by its short name: `glm-5.4` finds `z-ai/glm-5.4`. */
export function findLane(policy, id) {
  const needle = String(id || "").trim().toLowerCase().replace(/:free$/, "");
  if (!needle) return null;
  const base = (lane) => lane.id.toLowerCase().replace(/:free$/, "");
  return (
    policy.models.find((lane) => base(lane) === needle) ||
    policy.models.find((lane) => base(lane).split("/").pop() === needle) ||
    policy.models.find((lane) => base(lane).split("/").pop().startsWith(needle)) ||
    null
  );
}

/** The enabled lane that fills a job, strongest index first, paid if allowed. */
export function laneFor(policy, role, { allowPaid = true } = {}) {
  const rows = policy.models
    .filter((lane) => lane.enabled && lane.roles.includes(role) && (allowPaid || lane.tier !== "paid"))
    .sort((a, b) => b.index - a.index || a.id.localeCompare(b.id));
  return rows[0] || null;
}

/**
 * What kind of task a prompt is.
 *
 * A path, a file name or a code word is code. A long paste or "why does this
 * happen" is depth. Anything else is text. Section 22.3, in that order.
 */
export function classifyTask(prompt) {
  const text = String(prompt || "");
  if (!text.trim()) return "text";
  if (/\b[\w-]+\.(m?[jt]sx?|rs|css|json|md|toml|yml|yaml|py|sh)\b/.test(text)) return "code";
  if (/(^|\s)\/[\w./-]+/.test(text)) return "code";
  const lower = ` ${text.toLowerCase().replace(/[^a-z0-9/ ]+/g, " ")} `;
  if (CODE_WORDS.some((word) => lower.includes(` ${word} `))) return "code";
  if (text.length > 2400) return "deep";
  if (DEEP_WORDS.some((word) => lower.includes(` ${word} `))) return "deep";
  return "text";
}

/** How many files a prompt names. Muse Ember is refused above one. */
export function namedFileCount(prompt) {
  const text = String(prompt || "");
  const paths = text.match(/\b[\w./-]+\.(m?[jt]sx?|rs|css|json|md|toml|yml|yaml|py|sh)\b/g) || [];
  return new Set(paths.map((path) => path.toLowerCase())).size;
}

/** Muse Ember: short text only. Never multi-file code, unless Andy pins it. */
export function laneAllows(lane, task, { prompt = "", pinned = false } = {}) {
  if (!lane) return false;
  if (lane.id === "meta/muse-ember-1.1:free") {
    if (pinned) return true;
    if (task === "code" && namedFileCount(prompt) > 1) return false;
    if (task === "code") return true; // one file is still "short"
    return true;
  }
  if (lane.roles.includes("escalation") && lane.tier === "paid" && !pinned) return true;
  return true;
}

/** The effort a task implies when the mode says `Auto`. Section 23.1. */
export function effortFor(task, { code = false, failed = false } = {}) {
  if (task === "code" && !failed) return "Low";
  if (task === "code") return "High";
  if (task === "deep") return "Balanced";
  return "Low";
}

/** The steps an effort runs. */
export function stepsFor(effort) {
  return [...(EFFORT_STEPS[effort] || EFFORT_STEPS.Balanced)];
}

/** The second, different lane that checks the draft. Never the draft's lane. */
export function checkLaneFor(policy, draftLane, task, { allowPaid = false } = {}) {
  const preference = task === "deep" ? ["deep-read", "text", "rescue"] : ["text", "deep-read", "rescue"];
  for (const role of preference) {
    const rows = policy.models
      .filter((lane) => lane.enabled && lane.roles.includes(role) && (!draftLane || lane.id !== draftLane.id))
      .sort((a, b) => b.index - a.index);
    const free = rows.find((lane) => lane.tier === "free" && lane.id !== "meta/muse-ember-1.1:free");
    if (free) return free;
    if (allowPaid && rows.length) return rows[0];
  }
  return null;
}

/** GLM failed twice: the diff and the error go to GPT 6 Luna, not a third try. */
export function loopDetected(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  const failures = list.filter((attempt) => attempt && attempt.ok === false);
  return failures.length >= 2;
}

/**
 * The pick. Answers the lane, the mode, the effort and the steps, so every
 * surface reports the resolved lane rather than the requested one.
 *
 * `pinned` is sticky per chat and is handed in by the caller; a pinned lane
 * that is cooling is refused with a reason, never swapped.
 */
export function pickLane(policy, {
  prompt = "",
  mode = "budget",
  effort = "Auto",
  pinned = null,
  cooling = [],
  attempts = [],
  allowPaid = false,
  modelId = null,
} = {}) {
  const warm = new Set(Array.isArray(cooling) ? cooling : []);
  const task = classifyTask(prompt);
  const failed = loopDetected(attempts);
  const resolvedEffort = EFFORTS.includes(effort) && effort !== "Auto" ? effort : effortFor(task, { failed });
  const steps = stepsFor(resolvedEffort);
  const modeId = LEGACY_MODES[String(mode).toLowerCase()] || String(mode).toLowerCase();

  if (modeId === "manual" || pinned) {
    const wanted = modelId || pinned;
    const lane = findLane(policy, wanted);
    if (!lane) return { ok: false, reason: `no lane named ${wanted}`, mode: "manual", task, effort: resolvedEffort };
    if (!lane.enabled) return { ok: false, reason: `${lane.id} is switched off`, mode: "manual", task, effort: resolvedEffort };
    if (warm.has(lane.id)) return { ok: false, reason: `${lane.id} is cooling, so it is not asked`, mode: "manual", task, effort: resolvedEffort };
    if (lane.tier === "paid" && !allowPaid) return { ok: false, reason: `${lane.id} is paid, and the balance does not allow a paid lane`, mode: "manual", task, effort: resolvedEffort };
    if (!laneAllows(lane, task, { prompt, pinned: true })) {
      return { ok: false, reason: `${lane.id} is not for ${task} work`, mode: "manual", task, effort: resolvedEffort };
    }
    return { ok: true, mode: "manual", modeLabel: MODES[2].label, task, effort: resolvedEffort, steps, lane, check: null, reasons: ["pinned"] };
  }

  const role = task === "code" ? "code-lead" : task === "deep" ? "deep-read" : "text";
  const draft = laneFor(policy, role, { allowPaid: false }) || laneFor(policy, "fallback", { allowPaid: false });
  if (!draft) return { ok: false, reason: `no free lane fills the ${role} job`, mode: modeId, task, effort: resolvedEffort };

  const check = modeId === "ensemble" || steps.includes("check")
    ? checkLaneFor(policy, draft, task, { allowPaid: modeId === "ensemble" && allowPaid })
    : null;

  const reasons = [`${task} work goes to the ${role} lane`];
  if (failed && modeId === "ensemble") reasons.push("two failures: the rescue lane is asked, not the lead again");
  return {
    ok: true,
    mode: modeId,
    modeLabel: modeId === "ensemble" ? MODES[0].label : MODES[1].label,
    task,
    effort: resolvedEffort,
    steps,
    lane: failed && modeId === "ensemble" ? laneFor(policy, "rescue") || draft : draft,
    check,
    reasons,
  };
}

/** The one line every reply carries. Section 22.5's form. */
export function formatPick(pick) {
  if (!pick || !pick.ok) return `model: none (${pick?.reason || "no pick"})`;
  const short = (lane) => (lane ? lane.id.split("/").pop().replace(/:free$/, "") : null);
  const chain = pick.check ? `${short(pick.lane)} → check: ${short(pick.check)}` : short(pick.lane);
  return `model: ${chain} (${pick.modeLabel}, effort ${pick.effort})`;
}

/** `/model`, `/model <id>`, `/model auto`, `/model powerful|balanced|cheap`. */
export function parseModelCommand(arg) {
  const text = String(arg || "").trim();
  if (!text) return { action: "list" };
  const word = text.toLowerCase();
  if (word === "auto") return { action: "auto" };
  if (["ensemble", "powerful", "budget", "balanced", "cheap"].includes(word)) {
    return { action: "mode", mode: LEGACY_MODES[word] || word };
  }
  if (EFFORTS.some((effort) => effort.toLowerCase() === word)) {
    return { action: "effort", effort: EFFORTS.find((effort) => effort.toLowerCase() === word) };
  }
  return { action: "pin", id: text };
}

/** The list `/model` renders: every lane, its job, the current pick and any status lines. */
export function modelListReply(policy, { current = null, statusLines = [] } = {}) {
  const lines = policy.models
    .filter((lane) => lane.enabled)
    .map((lane) => {
      const mark = current === lane.id ? "*" : " ";
      const tier = lane.tier === "free" ? "free" : lane.tier;
      return `${mark} ${lane.id} — ${lane.roles.join(", ")} — ${tier}`;
    });
  const extra = (Array.isArray(statusLines) ? statusLines : [statusLines]).filter(Boolean).map(String);
  return [...lines, ...extra].join("\n");
}
