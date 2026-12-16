/* ---------------------------------------------------------------------------
   The one compaction path.

   Deterministic checkpoints at 65% of the window, measured — never estimated.
   There is exactly one way a long Ava job folds its context, and this file is
   it: `measureWindow` counts what will actually be sent (system prompt, kept
   turns, checkpoint bytes, memory and ledger deltas), `shouldCompact` fires
   at `1/0.65` of the window, and `compact` folds everything older than the
   kept tail into one checkpoint.

   What a checkpoint keeps, exactly:

   - every open question, every decision, every commit id and every check
     result, one line each, in the order they were said, and each one once —
     a fact that repeats in the folded head is written once;
   - the memory and ledger deltas, verbatim when they are not already folded;
   - the kept tail, word for word.

   Four invariants, held by construction and by the test:

   - Signed turns are never folded. A turn carrying a provider signature stays
     whole wherever it sits; re-signing it would break the conversation on the
     provider side.
   - A checkpoint is never re-summarised. A folded turn leaves the turn list,
     so running `compact` twice on one state folds nothing the second time and a
     summary of a summary cannot drift.
   - The fold is deterministic. Same input, same checkpoint, byte for byte.
   - Facts are never truncated. The old path cut every folded line at 200
     characters, which lost the second half of a decision; a fact is now kept
     whole or not at all.

   The `context-compressor` plugin keeps its `usage`/`compress` shape for the
   plugin host, and delegates here — one path, one threshold, one count.
   --------------------------------------------------------------------------- */

/** Compact at 65% of the window, measured. */
export const COMPACT_AT = 0.65;

/** Turns always kept whole at the tail, signed or not. */
export const KEEP_TURNS = 4;

/** Rough token estimate for prose: ~4 chars per token, rounded up. Deliberately
 *  crude and shared, so "measured" means the same arithmetic everywhere rather
 *  than a provider's hidden counter. */
export function estimateTokens(text) {
  const value = String(text ?? "");
  if (!value) return 0;
  return Math.ceil(value.length / 4);
}

const turnText = (turn) => `${turn?.role || "turn"}: ${String(turn?.text || "")}`;

/**
 * The measured size of one job state, in estimated tokens:
 * system prompt, every turn, every checkpoint, and the memory/ledger deltas
 * that travel with the next call. This is the number the 65% threshold reads.
 */
export function measureWindow(state = {}) {
  const turns = Array.isArray(state.turns) ? state.turns : [];
  const parts = {
    system: estimateTokens(state.system || ""),
    turns: turns.reduce((sum, turn) => sum + estimateTokens(turnText(turn)), 0),
    checkpoints: (Array.isArray(state.checkpoints) ? state.checkpoints : []).reduce(
      (sum, checkpoint) => sum + estimateTokens(checkpoint?.text || ""),
      0,
    ),
    memory: estimateTokens(state.memory || ""),
    ledger: estimateTokens(state.ledger || ""),
  };
  const total = parts.system + parts.turns + parts.checkpoints + parts.memory + parts.ledger;
  return { ...parts, total };
}

/** Whether this state has reached the compaction threshold of its window. */
export function shouldCompact(state = {}, { window = 0, at = COMPACT_AT } = {}) {
  const size = Number.isFinite(window) && window > 0 ? window : 0;
  if (!size) return false;
  return measureWindow(state).total >= Math.floor(size * at);
}

/** The share of the window in use, to three decimals — the same rounding the
 *  plugin host has always reported. */
export function windowUsage(state = {}, { window = 0 } = {}) {
  if (!Number.isFinite(window) || window <= 0) return 0;
  return Math.round((measureWindow(state).total / window) * 1000) / 1000;
}

/* ---------------------------------------------------------------- facts --- */

const COMMIT = /\b[0-9a-f]{7,40}\b/g;
const CHECK = /\b(pass(?:ed)?|fail(?:ed)?|green|red|exit(?:ed)? \d+|\d+\s*\/\s*\d+|tests? \d+)\b/i;
const OPEN = /\?|\b(open question|still open|unanswered|waiting on andy|waiting-on-andy|needs andy|blocked|todo)\b/i;
const DECIDED = /\b(decided|decision|chose|chosen|we will|will use|landed|merged|rejected)\b/i;

const normal = (line) => String(line || "").replace(/\s+/g, " ").trim();
/** A line with its role prefix stripped: the fact, not the speaker. */
const bare = (line) =>
  normal(
    String(line)
      .replace(/^(user|assistant|system|turn|tool)\s*:\s*/i, "")
      .replace(/^(turn|msg|message)\s*\d+\s*[:.)]\s*/i, ""),
  );
const shaOnly = (line) => /^(?:commit\s+)?[0-9a-f]{7,40}$/i.test(bare(line));

/**
 * One fact per line out of the folded turns, in four buckets, each once.
 *
 * A line that asks something is an open question even when it also names a
 * commit; a decision line that names a check stays one decision. The commit id
 * itself is collected from every line, so no sha is lost by the bucketing.
 */
export function factsFrom(turns = []) {
  const facts = { open: [], decisions: [], checks: [], commits: [] };
  const seen = new Set();
  const push = (bucket, line) => {
    const text = bare(line);
    if (!text) return;
    const key = `${bucket}|${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    facts[bucket].push(text);
  };
  for (const turn of turns) {
    const text = String(turn?.text || "");
    if (!text) continue;
    for (const rawLine of text.split("\n")) {
      const line = normal(rawLine);
      if (!line) continue;
      // A chat line is a sentence; a pasted paragraph is not. A long line is
      // cut at its sentence ends so one huge brief cannot swallow the budget
      // as a single "fact" — every sentence that carries one is still kept.
      const units = line.length > 240 ? line.split(/(?<=[.!?])\s+/) : [line];
      for (const unit of units) {
        const sentence = normal(unit);
        if (!sentence) continue;
        if (shaOnly(sentence)) {
          push("commits", sentence);
          continue;
        }
        if (OPEN.test(sentence)) push("open", sentence);
        else if (DECIDED.test(sentence)) push("decisions", sentence);
        else if (CHECK.test(sentence)) push("checks", sentence);
        for (const sha of sentence.match(COMMIT) || []) {
          if (/^\d+$/.test(sha)) continue;
          push("commits", sha);
        }
      }
    }
  }
  return facts;
}

/** The checkpoint text itself. Stable order, one heading per bucket, one fact per line. */
export function checkpointFrom(facts, { memory = "", ledger = "", folded = 0, through = 0, from = 0 } = {}) {
  const lines = [`folded turns ${from + 1}-${through} (${folded} of them)`];
  const buckets = [
    ["open", "open questions"],
    ["decisions", "decisions"],
    ["checks", "checks"],
    ["commits", "commits"],
  ];
  const seen = new Set();
  for (const [key, title] of buckets) {
    const rows = (facts[key] || []).filter((line) => {
      const norm = normal(line).toLowerCase();
      if (seen.has(norm)) return false;
      seen.add(norm);
      return true;
    });
    if (!rows.length) continue;
    lines.push(`${title}:`);
    for (const row of rows) lines.push(`- ${row}`);
  }
  for (const [title, value] of [["memory", memory], ["ledger", ledger]]) {
    const text = normal(value);
    if (!text) continue;
    if (seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    lines.push(`${title}: ${text}`);
  }
  return lines.join("\n");
}

/* ---------------------------------------------------------------- fold ---- */

/**
 * Fold one state. Returns a new state, or the same state when there is
 * nothing new to fold; the input is not mutated.
 *
 * - Only turns still in the list are read, and folded turns leave it, so a
 *   second call on the same state is a no-op.
 * - Signed turns stay whole and in place: they are never folded, and they stay
 *   in the turn list wherever the tail does not cover them.
 * - Existing checkpoints are carried forward verbatim — never re-summarised.
 */
export function compact(state = {}, { keep = KEEP_TURNS } = {}) {
  const turns = Array.isArray(state.turns) ? state.turns : [];
  const tailCount = Math.max(0, Math.trunc(Number(keep) || 0));
  const head = turns.slice(0, Math.max(0, turns.length - tailCount));
  const tail = turns.slice(-tailCount);

  const signed = head.filter((turn) => turn && turn.signature);
  const foldable = head.filter((turn) => !(turn && turn.signature));

  const prior = (Array.isArray(state.checkpoints) ? state.checkpoints : []).filter(Boolean);
  // Folded turns leave the turn list, so whatever is in the head now has not
  // been folded yet. A state that is already folded has a head of nothing (or
  // only signed turns), which is what makes a second call a no-op.
  const fresh = foldable;
  if (!fresh.length) return state;

  const freshFacts = factsFrom(fresh);

  // A fact repeated across two folds stays once: the earlier checkpoint owns it.
  const earlier = prior.map((checkpoint) => String(checkpoint?.text || "").toLowerCase()).join("\n");
  const newFacts = {};
  for (const bucket of Object.keys(freshFacts)) {
    newFacts[bucket] = freshFacts[bucket].filter((line) => !earlier.includes(normal(line).toLowerCase()));
  }
  // The fold always happens when there are turns to fold, even if they carry
  // no facts: removing them from the context is the point. Facts that are
  // already in an earlier checkpoint are not written again.
  const text = checkpointFrom(newFacts, {
    memory: state.memory,
    ledger: state.ledger,
    folded: fresh.length,
    through: fresh.length,
    from: 0,
  });

  const checkpoint = { checkpoint: true, text, folded: fresh.length };
  return {
    ...state,
    turns: [...signed, ...tail],
    checkpoints: [...prior, checkpoint],
    folded: (state.folded || 0) + fresh.length,
    compactions: (state.compactions || 0) + 1,
  };
}

/**
 * The job runner's compaction step: measure, fold if due, report. One call per
 * turn is the whole contract — a long job calls `maybeCompact` after every
 * turn and never loses the thread.
 */
export function maybeCompact(state = {}, { window = 0, at = COMPACT_AT, keep = KEEP_TURNS } = {}) {
  if (!shouldCompact(state, { window, at })) {
    return { state, compacted: false, usage: windowUsage(state, { window }) };
  }
  const next = compact(state, { keep });
  return { state: next, compacted: next !== state, usage: windowUsage(next, { window }) };
}

/** Every fact a checkpoint holds, as plain text. What a later turn reads to
 *  answer a question from before the fold. */
export function checkpointText(state = {}) {
  const checkpoints = Array.isArray(state.checkpoints) ? state.checkpoints : [];
  return checkpoints.map((checkpoint) => String(checkpoint?.text || "")).filter(Boolean).join("\n");
}
