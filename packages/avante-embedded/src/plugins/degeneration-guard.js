/* degeneration-guard — spots token loops, repeated n-grams, stalls and
   truncation (Muse Ember cuts off mid-task), and the same patch failing twice.
   It kills the stream early, compacts, hands off to GPT 6 Luna, then escalates
   to Kimi or Opus. A cut reply is dropped, never shown as whole. */

export const LOOP_REPEATS = 3;
export const LOOP_WINDOW = 6;

/** The longest repeated word n-gram, and whether it repeats past the limit. */
export function repeatedNgram(words) {
  const list = Array.isArray(words) ? words : [];
  for (let size = Math.min(LOOP_WINDOW, Math.floor(list.length / 2)); size >= 2; size -= 1) {
    for (let start = 0; start + size <= list.length; start += 1) {
      const gram = list.slice(start, start + size).join(" ");
      let count = 0;
      for (let at = start; at + size <= list.length; at += 1) {
        if (list.slice(at, at + size).join(" ") === gram) count += 1;
      }
      if (count >= LOOP_REPEATS) return { gram, count };
    }
  }
  return null;
}

export const degenerationGuard = {
  id: "degeneration-guard",
  summary: "Catches a token loop, a stall, a cut reply or a patch that failed twice, and names the lane that takes over.",
  licence: "MIT",
  create({ forgiving = false } = {}) {
    const seen = new Set();
    return {
      check({ text = "", finishReason = null, lane = null, patch = null } = {}) {
        const words = String(text || "").trim().split(/\s+/).filter(Boolean);
        const repeat = repeatedNgram(words);
        if (finishReason === "length" || finishReason === "truncated") {
          return { state: "truncated", action: "drop and compact", handoff: forgiving ? null : "gpt-6-luna" };
        }
        if (repeat) {
          return { state: "loop", action: "kill the stream and compact", handoff: "gpt-6-luna", gram: repeat.gram };
        }
        if (patch) {
          const key = `${lane || "any"}:${String(patch)}`;
          if (seen.has(key)) return { state: "repeat-patch", action: "hand the diff and the error to the rescue lane", handoff: "gpt-6-luna" };
          seen.add(key);
        }
        return { state: "ok", action: "none", handoff: null };
      },
    };
  },
};
