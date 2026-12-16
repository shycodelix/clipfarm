/* reasoning-effort-router — the thinking budget follows the task.
   minimal for a status ask, low for one file, medium for a normal change,
   high for Rust/WASM/3D, a compiler failure or any VerifyBeforeClose
   escalation. A manual pick always wins. */

export const reasoningEffortRouter = {
  id: "reasoning-effort-router",
  summary: "Scales the thinking budget by task; a manual pick wins.",
  licence: "MIT",
  create() {
    return {
      effort({ task = "text", failed = false, core = false, manual = null } = {}) {
        if (manual) return { effort: manual, reason: "manual pick" };
        if (core || failed) return { effort: "high", reason: core ? "engine-core work" : "a gate failed" };
        if (task === "code") return { effort: "low", reason: "one file" };
        if (task === "deep") return { effort: "medium", reason: "a normal change" };
        return { effort: "minimal", reason: "a status ask" };
      },
    };
  },
};
