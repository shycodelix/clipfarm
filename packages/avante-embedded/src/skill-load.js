/* ---------------------------------------------------------------------------
   Node-side skill loader.

   The router stays pure so a browser can import it; this file is the one place
   that reads `registry/skills.json` and the Markdown a skill points at. Vendor
   skills are read from their own `vendor/<name>/.../SKILL.md` path as-is — no
   copy is ever written into Avante's MIT source tree.
   --------------------------------------------------------------------------- */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveSkill, skillPromptBlock, validateRegistry } from "./skills.js";
import { researchPicks, researchReadyReply, researchUnavailableReply, youtubeDataSource } from "./youtube-research.js";

export const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

export function readSkillRegistry(root = DEFAULT_ROOT) {
  const doc = JSON.parse(readFileSync(join(root, "registry/skills.json"), "utf8"));
  return validateRegistry(doc);
}

/** Read a skill's Markdown exactly as it sits on disk. */
export function loadSkillMarkdown(registry, name, { root = DEFAULT_ROOT } = {}) {
  const skill = resolveSkill(registry, name);
  if (!skill) throw new Error(`skill ${name} is not registered`);
  const path = resolve(root, skill.path);
  if (!path.startsWith(resolve(root))) throw new Error(`skill ${name} path escapes the repository`);
  if (!existsSync(path)) throw new Error(`skill ${name} file is missing at ${skill.path}`);
  return { skill, markdown: readFileSync(path, "utf8") };
}

/** Read a checklist file once for a picked skill; empty when it is missing. */
function checklistBlock(root, path) {
  if (!path) return "";
  const full = resolve(root, path);
  if (!full.startsWith(resolve(root)) || !existsSync(full)) return "";
  return `Design checklist (${path}) — read it while you build UI:\n${readFileSync(full, "utf8")}`;
}

/** The prompt block for one or more picked skills, Markdown unchanged. */
export function skillBlocksFor(root, registry, picks = []) {
  const blocks = [];
  for (const pick of picks) {
    const { skill, markdown } = loadSkillMarkdown(registry, pick.name, { root });
    blocks.push(skillPromptBlock(skill, markdown));
    const checklist = checklistBlock(root, skill.checklist);
    if (checklist) blocks.push(checklist);
  }
  return blocks;
}

/**
 * Run the thin `/research <niche or channel>` command.
 *
 * Reads the picked TubeLab skill Markdown as-is. When the skill needs
 * YouTube data and TubeLab MCP is not connected, answers in one line and
 * makes no claim. Never scrapes and never calls a paid API.
 */
export function runResearchTask({ root = DEFAULT_ROOT, registry = readSkillRegistry(root), target = "", env = process.env, entryPoint = "cli" } = {}) {
  const clean = String(target || "").replace(/\s+/g, " ").trim();
  if (!clean) {
    return { ok: false, action: "research", target: "", skills: [], reply: "usage: /research <niche or channel>" };
  }
  const picks = researchPicks(registry, clean, { entryPoint, repo: "avante" });
  if (!picks.length) {
    return { ok: false, action: "research", target: clean, skills: [], reply: `No YouTube research skill matched "${clean}", so /research makes no claim.` };
  }
  const pick = picks[0];
  const { skill, markdown } = loadSkillMarkdown(registry, pick.name, { root });
  const data = youtubeDataSource(env);
  const base = {
    action: "research",
    target: clean,
    skills: picks.map((item) => item.name),
    skill: skill.name,
    repo: skill.repo,
    licence: skill.licence,
    path: skill.path,
    why: pick.why,
    markdown,
    dataSource: data.source,
    connected: data.connected,
    apiCalled: false,
  };
  if (!data.connected) {
    return { ...base, ok: false, reply: researchUnavailableReply(skill.name, clean) };
  }
  const prompt = `${skillPromptBlock(skill, markdown)}\n\nResearch request: ${clean}`;
  return { ...base, ok: true, prompt, reply: researchReadyReply(skill.name, clean) };
}
