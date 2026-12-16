/* ---------------------------------------------------------------------------
   Desktop GUI parity — the data model a desktop shell renders.

   Two tabs, `SESSIONS` and `BOTS`. The sessions tab has a search box, the rail
   groups (pinned, projects, chats), the cron jobs list, the model picker with
   use hints, file diff cards and live status for engine, model and cache. The
   bots tab lists the bots and their scopes. The look tokens are the pixel
   desktop's own (`--px-*` from `app/pixel-os.css`): square corners, hard
   bevels, stepped shadows.

   Pure functions over plain objects. No DOM, no filesystem, no clock unless
   passed in. The static preview that draws this model is
   `examples/ava-desktop/index.html`.
   --------------------------------------------------------------------------- */

import { scrubSecrets } from "./ava-secrets.js";
import { diffCard } from "./cards.js";
import { fullAccessSwitch } from "./full-access.js";
import { machineSelector } from "./local-lane.js";
import { manilaStamp, nextCronSlot } from "./reminders.js";
import { desktopSkillList } from "./skills.js";

export const DESKTOP_TABS = Object.freeze([
  Object.freeze({ id: "sessions", label: "SESSIONS" }),
  Object.freeze({ id: "bots", label: "BOTS" }),
]);

/** The desktop OS tokens, from `shycodelix-site/app/pixel-os.css`. */
export const DESKTOP_TOKENS = Object.freeze({
  ink: "#120b1e",
  bar: "#123564",
  barLight: "#1b4c7f",
  face: "#efe9d8",
  face2: "#fbf7ea",
  line: "#2a2140",
  green: "#39d353",
  amber: "#ffd76a",
  cyan: "#7fd1ff",
  red: "#e5484d",
  tang: "#ff7a1a",
  fontPixel: "'Press Start 2P', monospace",
  fontMicro: "'Silkscreen', monospace",
  fontBody: "'DM Sans', system-ui, sans-serif",
});

export const RAIL_ORDER = Object.freeze(["pinned", "projects", "chats", "bots", "cron"]);
export const RAIL_LABELS = Object.freeze({
  pinned: "PINNED",
  projects: "PROJECTS",
  chats: "SESSIONS",
  bots: "TELEGRAM chats",
  cron: "CRON JOBS",
});
export const DESKTOP_SHORTCUTS = Object.freeze([
  "New session",
  "Capabilities",
  "Messaging",
  "Inbox",
  "Artifacts",
  "Scheduled jobs",
]);

const clean = (value, max = 240) => {
  const text = scrubSecrets(String(value ?? ""), []).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function ageOf(now, then) {
  const seconds = Math.max(0, Math.round(((Number(now) || 0) - (Number(then) || 0)) / 1000));
  if (!Number.isFinite(seconds) || seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** Filter sessions by words in the title, project, chat or id. */
export function searchSessions(sessions = [], query = "") {
  const list = Array.isArray(sessions) ? sessions : [];
  const terms = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return list.map((session) => ({ ...session }));
  return list
    .map((session) => {
      const hay = `${session.title || ""} ${session.project || ""} ${session.chat || ""} ${session.id || ""}`.toLowerCase();
      const hits = terms.filter((term) => hay.includes(term)).length;
      return { session, hits };
    })
    .filter((entry) => entry.hits === terms.length)
    .sort((a, b) => b.hits - a.hits || String(a.session.id).localeCompare(String(b.session.id)))
    .map((entry) => ({ ...entry.session }));
}

/**
 * Group sessions for the rail. A row lands in the first group it qualifies
 * for, in RAIL_ORDER, so a pinned project session appears once, under pinned.
 */
export function groupSessions(sessions = [], { query = "", now = Date.now() } = {}) {
  const groups = { pinned: [], projects: [], chats: [], bots: [] };
  for (const session of searchSessions(sessions, query)) {
    if (!session || typeof session !== "object") continue;
    const row = {
      id: clean(session.id || session.title || "session", 80),
      title: clean(session.title || session.id || "Untitled", 120),
      ...(session.project ? { project: clean(session.project, 80) } : {}),
      ...(session.chat ? { chat: clean(session.chat, 80) } : {}),
      ...(session.kind ? { kind: clean(session.kind, 40) } : {}),
      age: ageOf(now, session.updatedAt),
      ...(session.active ? { active: true } : {}),
      ...(session.stopped ? { stopped: true } : {}),
    };
    const kind = String(session.kind || "").toLowerCase();
    if (kind === "bot" || kind === "telegram") groups.bots.push(row);
    else if (session.pinned) groups.pinned.push(row);
    else if (session.project) groups.projects.push(row);
    else groups.chats.push(row);
  }
  return groups;
}

/** The rail as an ordered list of non-empty groups for a renderer. */
export function railList(sessions = [], { query = "", now = Date.now(), jobs = [] } = {}) {
  const groups = groupSessions(sessions, { query, now });
  if (Array.isArray(jobs) && jobs.length) {
    groups.cron = cronJobsList(jobs, now).map((job) => ({
      id: job.id,
      title: job.title,
      age: job.state,
      kind: "cron",
      ...(job.paused ? { stopped: true } : {}),
    }));
  } else {
    groups.cron = [];
  }
  return RAIL_ORDER
    .filter((id) => groups[id].length)
    .map((id) => ({ id, label: RAIL_LABELS[id] || id.toUpperCase(), rows: groups[id] }));
}

/** Desktop answer shape: short headline, bullets and inline code. */
export function formatDesktopAnswer(text = "") {
  const source = String(text ?? "");
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const headline = lines.length ? lines[0].replace(/^#+\s*/, "").slice(0, 160) : "";
  const bullets = lines.slice(1)
    .filter((line) => /^[-*•]\s+/.test(line))
    .map((line) => line.replace(/^[-*•]\s+/, "").slice(0, 300));
  const inlineCode = [...source.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const blocks = [
    ...(headline ? [{ type: "headline", text: headline }] : []),
    ...bullets.map((text) => ({ type: "bullet", text })),
    ...inlineCode.map((text) => ({ type: "inlineCode", text })),
  ];
  return { headline, bullets, inlineCode, blocks };
}

/**
 * The "N files changed" card at the end of a turn. Each file has its own
 * +N -N delta and a Review button whose real diff view carries the patch.
 */
export function changedFilesCard(files = []) {
  const input = Array.isArray(files) ? files : Array.isArray(files?.files) ? files.files : [];
  const rows = input.filter(Boolean).map((file, index) => {
    const path = trimLine(file.path || file.name || `file-${index + 1}`, 400);
    const card = file.before !== undefined || file.after !== undefined || file.patch
      ? diffCard({ path, before: file.before || "", after: file.after || "", patch: file.patch || "" })
      : null;
    const additions = Math.max(0, Math.trunc(Number(file.additions ?? card?.additions ?? 0) || 0));
    const deletions = Math.max(0, Math.trunc(Number(file.deletions ?? card?.deletions ?? 0) || 0));
    const patch = scrubSecrets(String(file.patch ?? card?.patch ?? ""), []);
    const diffLines = patch.split(/\r?\n/).filter((line) => line.length > 0).map((line) => ({
      text: line,
      kind: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "context",
    }));
    return {
      path,
      additions,
      deletions,
      delta: `+${additions} -${deletions}`,
      summary: `+${additions} −${deletions}`,
      patch,
      diffLines,
      reviewLabel: "Review",
      action: "review_diff",
      openable: true,
    };
  });
  const additions = rows.reduce((sum, row) => sum + row.additions, 0);
  const deletions = rows.reduce((sum, row) => sum + row.deletions, 0);
  return {
    kind: "files-changed",
    title: `${rows.length} file${rows.length === 1 ? "" : "s"} changed`,
    count: rows.length,
    files: rows,
    additions,
    deletions,
    delta: `+${additions} -${deletions}`,
    review: { label: "Review", action: "review_diff", openable: rows.length > 0 },
    diffView: rows.map((row) => ({ path: row.path, delta: row.delta, patch: row.patch, lines: row.diffLines })),
  };
}

function trimLine(value, max = 160) {
  const flat = scrubSecrets(String(value ?? ""), []).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The cron jobs list. Each row names its schedule, its state and the next
 * fire in Manila time (or says paused).
 */
export function cronJobsList(jobs = [], now = Date.now()) {
  return (Array.isArray(jobs) ? jobs : []).map((job, index) => {
    const id = clean(job.id || `job-${index + 1}`, 80);
    const schedule = clean(job.schedule || job.cron || "", 80);
    const paused = Boolean(job.paused || job.enabled === false);
    const nextAt = paused || !schedule ? 0 : nextCronSlot(schedule, Number(now) + 1000);
    const state = paused ? "paused" : nextAt ? `next ${manilaStamp(nextAt).slice(0, 16).replace("T", " ")} Manila` : "no next slot";
    return {
      id,
      title: clean(job.title || job.prompt || id, 120),
      schedule,
      paused,
      nextAt,
      next: nextAt ? manilaStamp(nextAt) : "",
      state,
      lastRun: job.lastRun ? clean(job.lastRun, 40) : "",
    };
  });
}

/**
 * Model picker rows: name, tag, a short use hint and the effort level. The
 * same hints the local lane picker uses: light, reasoning, fast code.
 */
export function modelPickerRows(lanes = [], { current = "", effort = "Auto" } = {}) {
  const rows = (Array.isArray(lanes) ? lanes : []).filter((lane) => lane && lane.enabled !== false).map((lane) => {
    const id = String(lane.id || lane.name || "lane");
    const local = lane.type === "local" || lane.providerType === "local";
    const roles = Array.isArray(lane.roles) ? lane.roles : [];
    const hint = ["light", "reasoning", "fast code"].includes(lane.hint)
      ? lane.hint
      : roles.includes("code-lead") ? "fast code" : roles.includes("deep-read") || roles.includes("escalation") ? "reasoning" : "light";
    const tag = local ? "local" : lane.tier === "free" ? "cloud · free" : "cloud";
    const level = clean(effort && effort !== "Auto" ? effort : lane.effort || "Medium", 20);
    const name = clean(lane.display || lane.name || id, 80);
    const why = local ? "runs on the person's own computer" : `fills the ${roles.join(", ") || "lane"} job`;
    return {
      id,
      name,
      tag,
      hint,
      effort: level,
      why,
      current: id === current,
      line: `${name} · ${tag} · ${hint} · ${level}`,
    };
  });
  const selected = rows.find((row) => row.current) || rows[0] || null;
  return {
    rows,
    selected: selected ? selected.id : null,
    selectedWhy: selected ? selected.why : "",
    sendRow: selected ? selected.line : "",
  };
}

/** Live status rows for engine, model and cache, scrubbed of any secret. */
export function liveStatus({ engine = {}, model = {}, cache = {} } = {}) {
  const safe = (value) => clean(value, 120);
  const engineUp = engine.up !== false && engine.running !== false && engine.ok !== false;
  const engineValue = engineUp
    ? `${safe(engine.name || "engine")} · ${safe(engine.version || "ready")}${engine.pid ? ` · pid ${safe(engine.pid)}` : ""}`
    : `down${engine.reason ? ` · ${safe(engine.reason)}` : ""}`;
  const modelName = safe(model.id || model.name || model.model || "none selected");
  const modelValue = `${modelName}${model.effort ? ` · effort ${safe(model.effort)}` : ""}${model.lane ? ` · ${safe(model.lane)}` : ""}`;
  const entries = Number(cache.entries);
  const hitRate = Number(cache.hitRate);
  const cacheValue = [
    Number.isFinite(entries) ? `${entries} entries` : "0 entries",
    Number.isFinite(hitRate) ? `${Math.round(Math.max(0, Math.min(1, hitRate)) * 100)}% hit` : "no reads yet",
    cache.bytes !== undefined ? `${safe(cache.bytes)} B` : "",
  ].filter(Boolean).join(" · ");
  const rows = [
    { id: "engine", label: "Engine", value: engineValue, state: engineUp ? "ok" : "down" },
    { id: "model", label: "Model", value: modelValue, state: modelName && modelName !== "none selected" ? "ok" : "warn" },
    { id: "cache", label: "Cache", value: cacheValue, state: hitRate > 0 || entries > 0 ? "ok" : "idle" },
  ];
  return { rows, line: rows.map((row) => `${row.label.toLowerCase()}: ${row.value}`).join(" · ") };
}

/** The bots tab: each bot's handle, what it is for and which model answers. */
export function botsList(bots = [], { active = "" } = {}) {
  return (Array.isArray(bots) ? bots : []).map((bot, index) => ({
    id: clean(bot.id || `bot-${index + 1}`, 80),
    name: clean(bot.name || bot.handle || bot.id || "Bot", 80),
    handle: clean(bot.handle || `@${bot.id || "bot"}`, 60),
    scope: clean(bot.scope || bot.tag || "general", 160),
    model: clean(bot.model || "", 80),
    active: Boolean(active && (bot.id === active || bot.handle === active)),
  }));
}

/** The desktop chat's skill list: the same list Telegram, CLI and loops read. */
export function desktopSkills(registry) {
  return desktopSkillList(registry);
}

/**
 * The whole desktop panel at one moment: tabs, sessions rail, cron list,
 * picker, diff card and live status. `tab` picks SESSIONS or BOTS; a bot tab
 * still keeps the rail so switching back is instant.
 */
export function desktopView({
  tab = "sessions",
  query = "",
  sessions = [],
  jobs = [],
  bots = [],
  lanes = [],
  currentModel = "",
  effort = "Auto",
  fullAccess = false,
  machines = [],
  machine = "this",
  status = {},
  diff = null,
  changes = null,
  answer = "",
  now = Date.now(),
} = {}) {
  const active = DESKTOP_TABS.some((entry) => entry.id === tab) ? tab : "sessions";
  const picker = modelPickerRows(lanes, { current: currentModel, effort });
  const live = liveStatus({ ...status, model: { id: currentModel || picker.selected || "", effort, ...(status.model || {}) } });
  const engineUp = live.rows[0].state === "ok";
  const modelValue = live.rows[1].value;
  const cacheValue = live.rows[2].value;
  const openSessions = (Array.isArray(sessions) ? sessions : []).filter((session) => session && (session.active || session.open || session.tab));
  const tabRows = (openSessions.length ? openSessions : (Array.isArray(sessions) ? sessions.slice(0, 1) : []))
    .map((session) => ({ id: String(session.id || session.title || "session"), title: trimLine(session.title || session.id || "Untitled", 80), active: Boolean(session.active) }));
  const filesChanged = changes ? changedFilesCard(changes) : null;
  const access = fullAccessSwitch({ enabled: fullAccess });
  const machineRow = machineSelector({ machines, selected: machine });
  return {
    tabs: DESKTOP_TABS.map((entry) => ({ ...entry, active: entry.id === active })),
    tab: active,
    shortcuts: DESKTOP_SHORTCUTS.map((label, index) => ({ id: `shortcut-${index + 1}`, label })),
    rail: railList(sessions, { query, now, jobs }),
    sessions: active === "sessions" ? groupSessions(sessions, { query, now }) : groupSessions(sessions, { query, now }),
    sessionTabs: tabRows,
    newTab: { label: "+", action: "new_session" },
    promptBar: { placeholder: "Ask Ava…", value: "", sendLabel: "Send" },
    answer: formatDesktopAnswer(answer),
    cron: cronJobsList(jobs, now),
    picker,
    diff: diff && typeof diff === "object" ? diff : null,
    changes: filesChanged,
    filesChanged,
    status: live,
    fullAccess: access,
    machine: machineRow,
    composer: {
      promptBar: { placeholder: "Ask Ava…", value: "", sendLabel: "Send" },
      fullAccess: access,
      machine: machineRow,
    },
    statusBar: {
      alive: engineUp,
      engine: live.rows[0].value,
      model: modelValue,
      cache: cacheValue,
      fullAccess: access,
      line: `engine ${engineUp ? "alive" : "down"} · model ${modelValue} · cache ${cacheValue}${access.enabled ? " · full access on" : ""}`,
    },
    bots: botsList(bots, { active: active === "bots" ? currentModel : "" }),
  };
}
