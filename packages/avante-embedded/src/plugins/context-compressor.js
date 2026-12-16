/* context-compressor — at 65% of the window, old turns, long logs and big file
   reads become one checkpoint plus the AVA_MEMORY.md / ROADMAP_LEDGER.md
   deltas. Provider signatures stay intact and a summary is never re-summarised.

   The fold itself is `compaction.js` — the one compaction path. This plugin
   keeps the host's `usage`/`compress` hook shape and delegates, so a host that
   disables this plugin disables the fold entirely rather than falling back to
   a second, divergent one. */

import { COMPACT_AT, KEEP_TURNS, shouldCompact, windowUsage, compact } from "../compaction.js";

export { COMPACT_AT, KEEP_TURNS };

export const contextCompressor = {
  id: "context-compressor",
  summary: "At 65% of the window, folds old turns into a checkpoint plus the memory deltas.",
  licence: "MIT",
  create({ at = COMPACT_AT, keep = KEEP_TURNS } = {}) {
    return {
      /** The share of the window in use, and whether it is time to fold.
       *  Measured over the whole state (system, turns, checkpoints, deltas),
       *  not estimated from a turn count. */
      usage({ tokens = 0, window = 0, state = null } = {}) {
        if (state) {
          return {
            ratio: windowUsage(state, { window }),
            compress: shouldCompact(state, { window, at }),
          };
        }
        if (!window) return { ratio: 0, compress: false };
        const ratio = tokens / window;
        return { ratio: Math.round(ratio * 1000) / 1000, compress: ratio >= at };
      },
      /**
       * Fold the old turns through the one compaction path. A turn that
       * carries a provider signature is kept whole; a checkpoint is carried
       * forward unchanged, so it is never summarised again.
       */
      compress({ turns = [], memory = "", ledger = "", checkpoints = [], system = "" } = {}) {
        const next = compact({ turns, memory, ledger, checkpoints, system }, { keep });
        return {
          checkpoint: next.checkpoints[next.checkpoints.length - 1],
          kept: next.turns,
          signed: next.turns.filter((turn) => turn && turn.signature).length,
          folded: next.folded,
        };
      },
    };
  },
};
