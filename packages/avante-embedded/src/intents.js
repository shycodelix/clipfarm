/* ---------------------------------------------------------------------------
   Intent to gate (master brief section 21.4).

   A skill is picked by intent, and an intent is not finished until its gate
   has run. The old router named the skill and left the gate to memory; this
   module makes the gate part of the row. `registry/intents.json` is the data.
   --------------------------------------------------------------------------- */

export const DEFAULT_INTENTS = [
  { id: "3d", when: "3D, shaders, open world, garage", skills: ["three.js", "wgpu", "mengto-3d"], gate: "node scripts/check-avante.mjs" },
  { id: "rust", when: "Rust, WASM, SoA, engine core", skills: ["rust-anything", "karpaty-llm-wiki"], gate: "cargo check --workspace --locked" },
  { id: "web", when: "Desktop OS, Liquid Glass, web, esports", skills: ["frontend-design", "impeccable", "unslop"], gate: "node scripts/design-lint.mjs packages/avante-engine/src" },
  { id: "video", when: "video, audio, clipfarm", skills: ["video-editing", "remocn"], gate: "node --test scripts/test-media-golden.mjs" },
  { id: "absorb", when: "absorb a repo or agent", skills: ["absorb"], gate: "node scripts/check-licences.mjs" },
];

/** The intent whose words best match a prompt, or `null`. Whole words only. */
export function intentFor(prompt, intents = DEFAULT_INTENTS) {
  const text = ` ${String(prompt || "").toLowerCase().replace(/[^a-z0-9. /-]+/g, " ")} `;
  let best = null;
  let bestScore = 0;
  for (const intent of intents) {
    const words = intent.when.toLowerCase().split(/[^a-z0-9.]+/).filter((word) => word.length > 2);
    const score = words.reduce((sum, word) => sum + (new RegExp(`\\b${word.replace(/\./g, "\\.")}\\b`).test(text) ? 1 : 0), 0);
    if (score > bestScore) {
      best = intent;
      bestScore = score;
    }
  }
  return bestScore >= 1 ? best : null;
}

/** The gate a prompt's intent names, or `null` when no intent matches. */
export function gateFor(prompt, intents = DEFAULT_INTENTS) {
  return intentFor(prompt, intents)?.gate || null;
}
