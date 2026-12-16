/* ---------------------------------------------------------------------------
   The game-studio loop: design → build → playtest → capture → next game.

   Pattern adapted from openai/plugins game-studio (plugin manifest MIT at
   b81fd9eb): one ordered loop, local high scores, and an explicit next game.
   Pure state so the panel, CLI and bot can show the same loop.
   --------------------------------------------------------------------------- */

export const GAME_LOOP_STAGES = Object.freeze(["design", "build", "playtest", "capture"]);
export const MAX_SCORES = 10;

const stageIndex = (stage) => GAME_LOOP_STAGES.indexOf(stage);
const cleanScore = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

export function createGameProject({ id, title, idea = "" } = {}) {
  if (!title) throw new Error("a game project needs a title");
  return {
    id: String(id || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game"),
    title: String(title),
    idea: String(idea || ""),
    stage: "design",
    completed: [],
    scores: [],
    previous: null,
    readyForNext: false,
  };
}

/** Finish the current stage. The loop never skips a stage. */
export function finishStage(project, { stage = project.stage, evidence = "", now = Date.now() } = {}) {
  const current = stage || project.stage;
  if (current !== project.stage) throw new Error(`cannot finish ${current}; the project is at ${project.stage}`);
  if (!GAME_LOOP_STAGES.includes(current)) throw new Error(`the loop is already complete at ${project.stage}`);
  if ((current === "playtest" || current === "capture") && !String(evidence || "").trim()) {
    throw new Error(`${current} needs evidence before the stage closes`);
  }
  const completed = [...project.completed, { stage: current, evidence: String(evidence || ""), at: Number.isFinite(Number(now)) ? Number(now) : Date.now() }];
  const at = stageIndex(current);
  const next = GAME_LOOP_STAGES[at + 1] || null;
  return { ...project, completed, stage: next || "next", readyForNext: next === null };
}

/** Add a local high score; the table is sorted high-to-low, stable and capped at ten. */
export function addHighScore(project, { name = "player", score, at = Date.now() } = {}) {
  const points = cleanScore(score);
  if (!points) throw new Error("a high score must be a positive number");
  const entry = { name: String(name || "player").slice(0, 24), score: points, at: Number.isFinite(Number(at)) ? Number(at) : Date.now() };
  const scores = [...project.scores, entry]
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, MAX_SCORES);
  return { ...project, scores };
}

export function highScoreTable(project) {
  return [...(project.scores || [])].sort((a, b) => b.score - a.score || a.at - b.at).slice(0, MAX_SCORES);
}

/** Only after capture: start the next game in the same studio, carrying the last id. */
export function nextGame(project, { id, title, idea = "" } = {}) {
  if (!project.readyForNext) throw new Error("capture is not finished; the next game cannot start yet");
  if (!id || !title) throw new Error("the next game needs an id and a title");
  return { ...createGameProject({ id, title, idea }), previous: project.id };
}

export function gameStudioView(project) {
  return {
    id: project.id,
    title: project.title,
    stage: project.stage,
    done: project.completed.map((entry) => entry.stage),
    left: GAME_LOOP_STAGES.filter((stage) => !project.completed.some((entry) => entry.stage === stage)),
    readyForNext: Boolean(project.readyForNext),
    scores: highScoreTable(project),
  };
}
