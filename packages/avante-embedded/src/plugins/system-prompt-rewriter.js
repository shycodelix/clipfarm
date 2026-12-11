/* system-prompt-rewriter — compiles the prompt per model family and per
   surface. It strips boilerplate and injects only the skills, contract
   invariants and output schema the task needs. Telegram, the Terminal and a CI
   worker get different prompts because they are different readers. */

const SURFACES = ["telegram", "terminal", "ci"];

export const systemPromptRewriter = {
  id: "system-prompt-rewriter",
  summary: "Builds the prompt for one model family and one surface, and drops boilerplate.",
  licence: "MIT",
  create() {
    return {
      prompt({ surface = "terminal", family = "generic", task = "text", skills = [], contract = [], schema = null, boilerplate = [] } = {}) {
        if (!SURFACES.includes(surface)) throw new Error(`unknown surface ${surface}`);
        const lines = [];
        lines.push(`surface: ${surface}`);
        lines.push(`task: ${task}`);
        if (skills.length) lines.push(`skills: ${skills.join(", ")}`);
        if (contract.length) lines.push(`contract:\n${contract.map((rule) => `- ${rule}`).join("\n")}`);
        if (schema) lines.push(`output: ${schema}`);
        // Boilerplate is named by the caller and removed, not guessed at here.
        for (const phrase of boilerplate) {
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            if (lines[i].includes(phrase)) lines.splice(i, 1);
          }
        }
        return { family, surface, text: lines.join("\n") };
      },
    };
  },
};
