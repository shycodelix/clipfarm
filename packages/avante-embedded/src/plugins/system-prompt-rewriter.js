/* system-prompt-rewriter — compiles the prompt for one model family and one
   surface. It strips boilerplate and injects only what the turn needs.

   The note block is built here, once per turn, from the fact journal
   (`memory/facts.jsonl`) by `recall.js`. Every surface gets it: telegram, the
   terminal and a CI worker read the same notes. There is no empty header — a
   journal with no live facts gives no block. The cap is 4 KB (`NOTE_CAP`), and
   the oldest notes are dropped first when the block would go past it. */

import { NOTE_CAP, promptBlock } from "../recall.js";
import { KEEP_TURNS, threadBlock } from "../thread.js";
import { rulesBlock } from "../rules-file.js";
import { lessonBlock } from "../lessons.js";

const SURFACES = ["telegram", "terminal", "ci"];

const bytes = (text) => (text ? new TextEncoder().encode(text).length : 0);

export const systemPromptRewriter = {
  id: "system-prompt-rewriter",
  summary: "Builds the prompt for one model family and one surface, and drops boilerplate.",
  licence: "MIT",
  create() {
    return {
      /**
       * `notes` is the journal's own text, not a list: the block is a pure
       * function of it, so the same journal gives the same bytes on every turn.
       */
      prompt({
        surface = "terminal",
        family = "generic",
        task = "text",
        skills = [],
        contract = [],
        schema = null,
        boilerplate = [],
        notes = "",
        cap = NOTE_CAP,
        thread = "",
        keep = KEEP_TURNS,
        rules = "",
        lessons = "",
      } = {}) {
        if (!SURFACES.includes(surface)) throw new Error(`unknown surface ${surface}`);
        const block = promptBlock(notes, { cap });
        // The thread: the latest fold plus the last K turns, so a restart
        // continues the same conversation instead of starting a new one.
        const turns = threadBlock(thread, { keep });
        // The user's standing rules and the tips from earlier jobs travel on
        // every turn. Rules come first; lessons are tips, never commands.
        const rulesText = rulesBlock(rules);
        const lessonText = lessonBlock(lessons);
        // One list, then one filter: a named boilerplate phrase is dropped
        // wherever it lands. The old loop walked the lines backwards instead.
        const sections = [
          `surface: ${surface}`,
          `task: ${task}`,
          rulesText,
          lessonText,
          block,
          turns,
          skills.length ? `skills: ${skills.join(", ")}` : "",
          contract.length ? `contract:\n${contract.map((rule) => `- ${rule}`).join("\n")}` : "",
          schema ? `output: ${schema}` : "",
        ];
        const text = sections.filter((section) => section && !boilerplate.some((phrase) => section.includes(phrase))).join("\n");
        return { family, surface, text, noteBlock: block, noteBytes: bytes(block), threadBlock: turns, rulesBlock: rulesText, lessonBlock: lessonText };
      },
    };
  },
};
