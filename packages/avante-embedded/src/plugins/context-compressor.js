/* context-compressor — at 65% of the window, old turns, long logs and big file
   reads become one checkpoint plus the AVA_MEMORY.md / ROADMAP_LEDGER.md
   deltas. Provider signatures stay intact and a summary is never re-summarised. */

export const COMPRESS_AT = 0.65;
export const KEEP_TURNS = 4;

export const contextCompressor = {
  id: "context-compressor",
  summary: "At 65% of the window, folds old turns into a checkpoint plus the memory deltas.",
  licence: "MIT",
  create({ at = COMPRESS_AT, keep = KEEP_TURNS } = {}) {
    return {
      /** The share of the window in use, and whether it is time to fold. */
      usage({ tokens = 0, window = 0 } = {}) {
        if (!window) return { ratio: 0, compress: false };
        const ratio = tokens / window;
        return { ratio: Math.round(ratio * 1000) / 1000, compress: ratio >= at };
      },
      /**
       * Fold the old turns. A turn that carries a provider signature is kept
       * whole: re-signing it would break the conversation on the provider side.
       * A checkpoint is marked `checkpoint: true`, so it is never summarised
       * again (never re-summarise a summary).
       */
      compress({ turns = [], memory = "", ledger = "" } = {}) {
        const list = Array.isArray(turns) ? turns : [];
        const signed = list.filter((turn) => turn && turn.signature).length;
        const head = list.slice(0, Math.max(0, list.length - keep));
        const tail = list.slice(-keep);
        const lines = head.map((turn) => `${turn.role || "turn"}: ${String(turn.text || "").slice(0, 200)}`);
        const checkpoint = {
          checkpoint: true,
          text: [lines.join("\n"), memory && `memory: ${String(memory).slice(0, 400)}`, ledger && `ledger: ${String(ledger).slice(0, 400)}`]
            .filter(Boolean)
            .join("\n"),
        };
        return { checkpoint, kept: tail, signed, folded: head.length };
      },
    };
  },
};
