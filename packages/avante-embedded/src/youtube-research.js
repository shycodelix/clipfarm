/* ---------------------------------------------------------------------------
   YouTube research commands.

   A thin layer over the skill router for `/research <niche or channel>`.
   It picks a vendored TubeLab skill, reads its Markdown as-is, and refuses
   with one honest line when YouTube data is not connected. It never writes a
   scraper and never calls a paid API.
   --------------------------------------------------------------------------- */

import { pickSkillsForEntryPoint } from "./skills.js";

export const YOUTUBE_RESEARCH_REPO = "TubeLabHQ/youtube-research-skills";
export const YOUTUBE_RESEARCH_FOLDER = "vendor/youtube-research-skills";
export const TUBELAB_DATA_ENV = Object.freeze(["TUBELAB_API_KEY", "TUBELAB_MCP_TOKEN", "TUBELAB_MCP_API_KEY"]);

/** Parse `/research <niche or channel>`; anything else is null. */
export function parseResearchCommand(input) {
  const text = String(input || "").trim();
  const match = text.match(/^\/research(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  const target = String(match[1] || "").replace(/\s+/g, " ").trim();
  return { action: "research", target, missing: !target };
}

/** True only when the TubeLab MCP account credential is present. */
export function youtubeDataSource(env = {}) {
  const name = TUBELAB_DATA_ENV.find((key) => typeof env?.[key] === "string" && env[key].trim());
  return { connected: Boolean(name), source: "tubelab-mcp", envName: name || null };
}

/** The words the shared picker reads for a niche or channel target. */
export function researchPromptFor(target) {
  const clean = String(target || "").replace(/\s+/g, " ").trim();
  if (/^@|youtube\.com|youtu\.be|\bchannel\b|\bcompetitor\b/i.test(clean)) return `reverse engineer channel ${clean}`;
  return `find outlier videos in this niche ${clean}`;
}

/** Pick from the TubeLab repo only; explicit words in the target win. */
export function researchPicks(registry, target, { entryPoint = "cli", repo = "avante" } = {}) {
  const own = new Set((registry?.skills || []).filter((skill) => skill.repo === YOUTUBE_RESEARCH_REPO).map((skill) => skill.name));
  if (!own.size) return [];
  const clean = String(target || "").replace(/\s+/g, " ").trim();
  const direct = pickSkillsForEntryPoint({ registry, entryPoint, text: clean, repo, limit: 2 }).filter((pick) => own.has(pick.name));
  if (direct.length) return direct;
  return pickSkillsForEntryPoint({ registry, entryPoint, text: researchPromptFor(clean), repo, limit: 2 }).filter((pick) => own.has(pick.name));
}

/** One line, no claim, when the skill needs YouTube data that is not connected. */
export function researchUnavailableReply(skillName, target) {
  const clean = String(target || "").replace(/\s+/g, " ").trim();
  return `The ${skillName} skill needs YouTube data from TubeLab MCP, which is not connected, so /research "${clean}" makes no claim.`;
}

/** One line for a connected host: the skill is loaded, its tools do the work. */
export function researchReadyReply(skillName, target) {
  const clean = String(target || "").replace(/\s+/g, " ").trim();
  return `The ${skillName} skill is loaded as-is for /research "${clean}"; TubeLab MCP is connected, so run it with its tools without calling a paid API from this engine.`;
}
