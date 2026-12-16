/* ---------------------------------------------------------------------------
   Ava's video-editing skill and the one job path every surface reaches.

   The engine is the editor now: clipfarm lives in vendor/clipfarm with its own
   build, and this module turns one request into one queued job that runs
   clipfarm + ffmpeg, tracks progress, can be cancelled, and returns the file
   with a one-line note. Telegram (@avanteenginebot), the Desktop OS chat, the
   CLI (scripts/ava-video.mjs) and the API handler below all call
   `handleVideoRequest` — same arguments, same job, same logs.

   Pure: the runner, the output writer and the clock are injected. No process,
   no filesystem, no network and no Date.now() at module scope, so the tests
   drive every branch, including cancellation, with fakes.
   --------------------------------------------------------------------------- */

/** The skill name registered in registry/skills.json. */
export const VIDEO_SKILL = "video-editing";

/** The desktop OS BOTS row for the video-editing skill (SESSIONS / BOTS). */
export const VIDEO_SKILL_BOT = Object.freeze({
  id: VIDEO_SKILL,
  name: "ClipfarmBot",
  handle: "@clipfarm",
  scope: "Video editing: /edit, /clip, /captions, /reframe, /status, /cancel",
  model: "clipfarm",
});

/** The one line a request without a file gets back. */
export const VIDEO_ASK_FOR_FILE = "send the video file or a link and I'll edit it.";

/** Export presets, mapped to clipfarm's own platform, aspect and quality flags. */
export const VIDEO_EXPORT_PRESETS = Object.freeze({
  tiktok: Object.freeze({ platform: "tiktok", aspect: "9:16", quality: "balanced" }),
  youtube_shorts: Object.freeze({ platform: "youtube_shorts", aspect: "9:16", quality: "high" }),
  reels: Object.freeze({ platform: "instagram_reels", aspect: "9:16", quality: "balanced" }),
  square: Object.freeze({ aspect: "1:1", quality: "balanced" }),
  landscape: Object.freeze({ aspect: "16:9", quality: "high" }),
});

/**
 * The eight things a user asks for, and the free/open-source tool that does
 * each one. Every tool is either clipfarm (MIT, vendored whole) or FFmpeg
 * (GPL-2.0-or-later, a separate executable the build never links).
 */
export const VIDEO_CATEGORIES = Object.freeze([
  Object.freeze({ id: "cut", label: "cut and trim", tool: "ffmpeg (cut) + clipfarm refine/export", licence: "GPL-2.0-or-later external binary + MIT", free: true }),
  Object.freeze({ id: "autoclip", label: "auto-clip from long video", tool: "clipfarm ingest/analyze/export", licence: "MIT", free: true }),
  Object.freeze({ id: "detect", label: "silence and scene detection", tool: "clipfarm VAD + scene_cuts (ffmpeg decode)", licence: "MIT + GPL-2.0-or-later external binary", free: true }),
  Object.freeze({ id: "captions", label: "captions and subtitles", tool: "clipfarm captions (libass ASS/SRT) + whisper.cpp (MIT)", licence: "MIT", free: true }),
  Object.freeze({ id: "reframe", label: "vertical reframe", tool: "clipfarm reframe + export --aspect", licence: "MIT", free: true }),
  Object.freeze({ id: "audio", label: "audio cleanup", tool: "clipfarm loudnorm + ffmpeg highpass/afftdn/loudnorm", licence: "MIT + GPL-2.0-or-later external binary", free: true }),
  Object.freeze({ id: "thumbnails", label: "thumbnails", tool: "clipfarm frame (exact PNG still)", licence: "MIT", free: true }),
  Object.freeze({ id: "export", label: "export presets", tool: "clipfarm export high|balanced|small, 9:16|16:9|1:1, H.264/AAC faststart", licence: "MIT", free: true }),
]);

/**
 * Researched and left out, with the reason written down. Remotion is not
 * free for companies; the other three carry licences this repository does not
 * copy into MIT code.
 */
export const VIDEO_REJECTED = Object.freeze([
  Object.freeze({ name: "Remotion", licence: "Remotion License (paid company licence for teams)", reason: "not free/open source for commercial teams: a paid company licence is required, so it is left out of the build" }),
  Object.freeze({ name: "supoclip", licence: "custom noncommercial", reason: "the licence bans commercial use, so it is left out" }),
  Object.freeze({ name: "reelsaw", licence: "AGPL-3.0", reason: "copyleft outside the permissive copy list; studied for ideas only, no code copied" }),
  Object.freeze({ name: "neonclipping", licence: "AGPL-3.0", reason: "copyleft outside the permissive copy list; studied for ideas only, no code copied" }),
]);

/** The one filter string for audio cleanup; clipfarm's export already normalises loudness. */
export const VIDEO_AUDIO_CLEANUP_FILTER = "highpass=f=80,afftdn,loudnorm=I=-14:TP=-1.5:LRA=11";

export const VIDEO_COMMAND_IDS = Object.freeze(["edit", "clip", "captions", "reframe", "status", "cancel"]);

/** The commands Ava answers, with one line each; the skill line rides on top. */
export function videoHelpText() {
  return [
    `Ava video editing — skill: ${VIDEO_SKILL}`,
    "/edit <file or link> [instruction] — cut a video into a short (captions on, 9:16, loudness normalised)",
    "/clip <url or file> <what you want> — cut one clip from it",
    "/captions <file or link> — add burned-in captions and an SRT sidecar",
    "/reframe <file or link> — reframe vertical 9:16 (or 16:9 / 1:1 square)",
    "/status [job-id] — the video job queue and the latest status line",
    "/cancel [job-id] — cancel a queued or running video job",
    "plain words also work: \"edit this video\", \"cut a clip from this\", \"add captions\"",
  ].join("\n");
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/i;
const VIDEO_FILE_RE = /\.(?:mp4|mov|mkv|webm|m4v|avi|ts|m2ts|mpeg|mpg)(?:[?#].*)?$/i;

function cleanToken(value) {
  return String(value ?? "")
    .trim()
    .replace(/^["'([<]+/, "")
    .replace(/["')\]>]+$/, "")
    .replace(/[.,;:!?]+$/, "");
}

function isUrl(value) {
  return /^https?:\/\//i.test(value);
}

function looksLikeSource(value) {
  const token = cleanToken(value);
  if (!token) return false;
  return isUrl(token) || VIDEO_FILE_RE.test(token) || token.includes("/") || token.includes("\\") || /^[A-Za-z]:/.test(token);
}

/** One attachment (string or Telegram/API object) as a source path or link. */
export function attachmentSource(item) {
  if (!item) return "";
  if (typeof item === "string") return cleanToken(item);
  if (typeof item !== "object") return "";
  const value = item.url || item.path || item.file_path || item.local_path || item.file_name || item.file_id || "";
  return cleanToken(value);
}

function firstAttachment(attachments = []) {
  for (const item of Array.isArray(attachments) ? attachments : []) {
    const source = attachmentSource(item);
    if (source) return source;
  }
  return "";
}

/** The first URL or video path in a sentence, if any. */
export function findSourceInText(text = "") {
  const source = String(text ?? "");
  const url = URL_RE.exec(source);
  if (url) return cleanToken(url[0]);
  for (const raw of source.split(/\s+/)) {
    const token = cleanToken(raw);
    if (looksLikeSource(token)) return token;
  }
  return "";
}

function removeFirstSource(text, source) {
  const sourceText = String(text ?? "");
  if (!source) return sourceText.trim();
  const at = sourceText.indexOf(source);
  if (at < 0) return sourceText.trim();
  return `${sourceText.slice(0, at)} ${sourceText.slice(at + source.length)}`.replace(/\s+/g, " ").trim();
}

/** Read the simple options a plain-language instruction carries. */
export function videoArgs(kind = "edit", instruction = "", source = "") {
  const text = String(instruction ?? "").toLowerCase();
  const clipMatch = /\b(\d{1,2})\s*(?:clips?|shorts?)\b/.exec(text);
  const clips = Math.max(1, Math.min(10, clipMatch ? Number(clipMatch[1]) : 1));
  const nicheMatch = /\b(podcast|interview|gaming|game|fitness|gym|tech|technology|comedy|funny|education|edu)\b/.exec(text);
  const nicheAlias = { interview: "podcast", game: "gaming", gym: "fitness", technology: "tech", funny: "comedy", edu: "education" };
  const niche = nicheMatch ? nicheAlias[nicheMatch[1]] || nicheMatch[1] : "generic";
  const platformMatch = /\b(youtube shorts|youtube|shorts|tiktok|tik tok|instagram reels|reels|instagram)\b/.exec(text);
  let platform = "tiktok";
  if (platformMatch) {
    const value = platformMatch[1];
    platform = value.includes("youtube") || value === "shorts" ? "youtube_shorts" : value.includes("reel") || value.includes("instagram") ? "instagram_reels" : "tiktok";
  }
  const quality = /\b(high|best|quality high)\b/.test(text) ? "high" : /\b(small|tiny|low|smallest)\b/.test(text) ? "small" : "balanced";
  let aspect = "9:16";
  if (/\b(16:9|landscape|horizontal|wide)\b/.test(text)) aspect = "16:9";
  else if (/\b(1:1|square)\b/.test(text)) aspect = "1:1";
  else if (/\b(9:16|vertical|portrait)\b/.test(text)) aspect = "9:16";
  const captionsOff = /\b(?:captions?|subtitles?)\s+(?:off|no)\b|\bno captions?\b|\bwithout captions?\b|\bhide captions?\b/.test(text);
  const captions = !captionsOff && (kind === "captions" || /\b(captions?|subtitles?)\b/.test(text));
  const thumbnail = /\b(thumbnail|thumb)\b/.test(text);
  const audioCleanup = /\b(audio clean|clean audio|audio cleanup|denoise|noise|normalize|loudness)\b/.test(text);
  const trimMatch = /\b(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/.exec(text);
  return {
    clips,
    niche,
    platform,
    quality,
    aspect,
    captions,
    captionsOff,
    thumbnail,
    audioCleanup,
    trimSeconds: trimMatch ? Number(trimMatch[1]) : null,
    exportPreset: quality === "high" ? "high" : quality === "small" ? "small" : "balanced",
  };
}

/** Build a normalized request, so text and structured API callers agree. */
function requestOf(kind, source, instruction, attachments = []) {
  const cleanInstruction = String(instruction ?? "").trim();
  if (kind === "status" || kind === "cancel") {
    return {
      kind,
      source: "",
      instruction: "",
      args: { jobId: cleanInstruction.replace(/^#/, "") },
      missingSource: false,
    };
  }
  const useSource = cleanToken(source) || firstAttachment(attachments);
  if (!useSource) {
    return {
      kind,
      source: "",
      instruction: cleanInstruction,
      args: {},
      missingSource: true,
      ask: VIDEO_ASK_FOR_FILE,
    };
  }
  return {
    kind,
    source: useSource,
    instruction: cleanInstruction,
    args: videoArgs(kind, cleanInstruction, useSource),
    missingSource: false,
  };
}

/**
 * Parse one request. Returns `null` when the text is not a video request at
 * all (a normal prompt), so every surface can call this before its own router.
 */
export function parseVideoRequest(input, { attachments = [] } = {}) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const command = typeof input.command === "string" ? input.command.replace(/^\//, "").toLowerCase() : "";
    if (command) {
      if (!VIDEO_COMMAND_IDS.includes(command)) return null;
      const extra = Array.isArray(input.attachments) ? input.attachments : attachments;
      const source = typeof input.source === "string" ? input.source : "";
      const instruction = String(input.instruction ?? input.text ?? input.jobId ?? "").trim();
      return requestOf(command, source, instruction, extra);
    }
  }
  const text = typeof input === "string" ? input.trim() : String(input?.text ?? "").trim();
  const extra = Array.isArray(input?.attachments) ? input.attachments : attachments;
  if (!text) return null;

  const slash = /^\/(edit|clip|captions|reframe|status|cancel)\b([\s\S]*)$/i.exec(text);
  if (slash) {
    const kind = slash[1].toLowerCase();
    const rest = slash[2].trim();
    if (kind === "status" || kind === "cancel") return requestOf(kind, "", rest, extra);
    const source = findSourceInText(rest);
    const instruction = source ? removeFirstSource(rest, source) : rest;
    return requestOf(kind, source, instruction, extra);
  }

  const phrase = String(text);
  let kind = "";
  let instruction = "";
  if (/^(?:please\s+|can you\s+|could you\s+)?(?:add|make)\s+(?:captions?|subtitles?)\b/i.test(phrase) || /^(?:please\s+)?caption\s+(?:this|the|it)\b/i.test(phrase)) {
    kind = "captions";
  } else if (/^(?:please\s+|can you\s+|could you\s+)?(?:reframe|make\s+(?:this|it|the\s+video)\s+vertical|vertical\s+(?:this|it))\b/i.test(phrase)) {
    kind = "reframe";
  } else if (/^(?:please\s+|can you\s+|could you\s+)?(?:cut|make)\s+(?:a|me\s+a)\s+clip(?:\s+from\s+(?:this|the|that))?\b/i.test(phrase) || /^(?:please\s+)?clip\s+(?:this|that|it)\b/i.test(phrase)) {
    kind = "clip";
  } else if (/^(?:please\s+|can you\s+|could you\s+)?(?:edit|trim|cut)\s+(?:this|the|my|a)\s+(?:video|clip|reel|vod)\b/i.test(phrase)) {
    kind = "edit";
  }
  if (!kind) return null;
  const source = findSourceInText(phrase) || firstAttachment(extra);
  const stripped = source ? removeFirstSource(phrase, source) : phrase;
  instruction = stripped.replace(/^(?:please\s+|can you\s+|could you\s+)?(?:edit|trim|cut)\s+(?:this|the|my|a)\s+(?:video|clip|reel|vod)\s*/i, "")
    .replace(/^(?:please\s+|can you\s+|could you\s+)?(?:cut|make)\s+(?:a|me\s+a)\s+clip(?:\s+from\s+(?:this|the|that))?\s*/i, "")
    .replace(/^(?:please\s+|can you\s+|could you\s+)?(?:add|make)\s+(?:captions?|subtitles?)\s*/i, "")
    .replace(/^(?:please\s+|can you\s+|could you\s+)?(?:reframe|make\s+(?:this|it|the\s+video)\s+vertical|vertical\s+(?:this|it))\s*/i, "")
    .trim();
  return requestOf(kind, source, instruction, extra);
}

function refineInstructionFor(kind, instruction, args) {
  const text = String(instruction ?? "").trim();
  const parts = [];
  if (text) parts.push(text);
  const saysCaptionsOn = /\bcaptions?\s+on\b|\badd captions?\b|\bburn captions?\b|\bshow captions?\b/i.test(text);
  if ((kind === "captions" || (args.captions && !args.captionsOff)) && !saysCaptionsOn) parts.push("captions on");
  if (kind === "reframe") {
    if (args.aspect === "16:9") parts.push("horizontal");
    else if (args.aspect === "9:16" && !/\bvertical\b|\b9:16\b/i.test(text)) parts.push("vertical");
  }
  if (args.thumbnail && /\bthumbnail|thumb\b/i.test(parts.join(" "))) {
    return parts.filter((part) => !/\bthumbnail|thumb\b/i.test(part)).join(", ");
  }
  return parts.join(", ");
}

/**
 * The exact steps a request becomes. Pure data: tool, category and argv.
 * `{project}` is filled from `clipfarm ingest --json` by the runner.
 */
export function planVideoJob(request, { outDir = "out", projectId = "{project}" } = {}) {
  if (!request || !["edit", "clip", "captions", "reframe"].includes(request.kind)) {
    return { kind: request?.kind || "", steps: [], note: "" };
  }
  const args = request.args || videoArgs(request.kind, request.instruction, request.source);
  const steps = [];
  steps.push({
    stage: "ingest",
    tool: "clipfarm",
    category: "autoclip",
    argv: [
      "ingest", request.source,
      "--niche", args.niche,
      "--platform", args.platform,
      "--clips", String(args.clips),
      "--json",
    ],
  });
  const refine = refineInstructionFor(request.kind, request.instruction, args);
  if (refine) {
    steps.push({
      stage: "refine",
      tool: "clipfarm",
      category: request.kind === "reframe" ? "reframe" : "cut",
      argv: ["refine", projectId, "1", refine],
    });
  }
  if (args.clips > 1 && args.aspect === "9:16") {
    steps.push({
      stage: "export",
      tool: "clipfarm",
      category: "export",
      argv: ["export-all", projectId, "--quality", args.quality, "--out", outDir, "--json"],
    });
  } else {
    const outFile = `${outDir}/${request.kind}.mp4`;
    const exportArgv = ["export", projectId, "1", "--rendered", "--quality", args.quality];
    if (request.kind === "reframe" || args.aspect !== "9:16") exportArgv.push("--aspect", args.aspect);
    exportArgv.push("--out", outFile);
    steps.push({
      stage: "export",
      tool: "clipfarm",
      category: request.kind === "reframe" ? "reframe" : "export",
      argv: exportArgv,
    });
    if (args.audioCleanup) {
      steps.push({
        stage: "audio",
        tool: "ffmpeg",
        category: "audio",
        argv: [
          "-hide_banner", "-y", "-i", outFile,
          "-af", VIDEO_AUDIO_CLEANUP_FILTER,
          "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
          `${outDir}/clean.mp4`,
        ],
      });
    }
  }
  if (args.thumbnail) {
    steps.push({
      stage: "thumbnail",
      tool: "clipfarm",
      category: "thumbnails",
      argv: ["frame", projectId, "1", "--at", "0", "--out", `${outDir}/thumb.png`],
    });
  }
  return { kind: request.kind, steps, note: videoDoneNote(request) };
}

/** The one line returned with a finished edit. */
export function videoDoneNote(request, { files = [] } = {}) {
  if (!request) return "video job done";
  const args = request.args || {};
  const verb = request.kind === "captions" ? "captioned" : request.kind === "reframe" ? "reframed" : request.kind === "clip" ? "clipped" : "edited";
  const bits = [verb, `${args.clips || 1} clip${(args.clips || 1) === 1 ? "" : "s"}`];
  if (args.captions || request.kind === "captions") bits.push("captions burned in");
  bits.push(`aspect ${args.aspect || "9:16"}`);
  bits.push(`${args.quality || "balanced"} export`);
  if (args.audioCleanup) bits.push("audio cleaned + loudness normalized");
  if (args.thumbnail) bits.push("thumbnail");
  if (request.instruction) bits.push(`asked: ${String(request.instruction).replace(/\s+/g, " ").slice(0, 60)}`);
  const tail = files.length ? ` → ${files.map((file) => file.name || String(file)).join(", ")}` : "";
  return `${bits.join(", ")}${tail}`;
}

/* ---------- the job queue ---------- */

export const VIDEO_JOB_STATUS = Object.freeze(["queued", "running", "done", "failed", "cancelled"]);

export class VideoCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "VideoCancelledError";
  }
}

function snapshot(job) {
  return { ...job, args: { ...(job.args || {}) }, logs: [...(job.logs || [])], outputs: (job.outputs || []).map((entry) => ({ ...entry })) };
}

/** One job's status line: id, status, progress and what it is doing. */
export function videoJobLine(job) {
  if (!job) return "no video jobs yet.";
  const what = `${job.kind}${job.source ? ` ${job.source}` : ""}`;
  if (job.status === "queued") return `${job.id} · queued · ${what}`;
  if (job.status === "running") return `${job.id} · running ${job.progress || 0}% · ${what}${job.statusLine ? ` — ${job.statusLine}` : ""}`;
  if (job.status === "done") {
    const file = job.output || job.outputs?.[0]?.path || "output ready";
    return `${job.id} · done · ${file}${job.note ? ` — ${job.note}` : ""}`;
  }
  if (job.status === "failed") return `${job.id} · failed · ${job.error || "unknown error"}`;
  if (job.status === "cancelled") return `${job.id} · cancelled`;
  return `${job.id} · ${job.status}`;
}

/** "2 done · 1 running · 0 queued" — the queue strip for /status. */
export function videoQueueSummary(jobs = []) {
  const count = (status) => jobs.filter((job) => job.status === status).length;
  return `${count("running")} running · ${count("queued")} queued · ${count("done")} done · ${count("failed")} failed · ${count("cancelled")} cancelled`;
}

/**
 * The one job queue. `runner(job, ctx)` does the work and returns
 * `{ ok, outputs?: [{ tempPath, name }], note?, error? }`; `ctx.checkCancelled`
 * throws `VideoCancelledError` at every checkpoint. Outputs are committed only
 * after the final cancellation check, and `writeOutput` must be synchronous,
 * so a job cancelled before that point never writes an output file.
 */
export function createVideoQueue({
  runner,
  writeOutput = null,
  now = () => Date.now(),
  jobs = [],
  prefix = "vid",
  onChange = null,
  onFinish = null,
  outDir = "out",
} = {}) {
  if (typeof runner !== "function") throw new Error("video queue: a runner is required");
  let records = Array.isArray(jobs) ? jobs.map((job) => ({ logs: [], outputs: [], args: {}, ...job })) : [];
  let seq = records.reduce((max, job) => {
    const value = Number(String(job.id || "").replace(/^\D+/, ""));
    return Number.isFinite(value) ? Math.max(max, value) : max;
  }, 0);
  const listeners = new Set();
  if (typeof onChange === "function") listeners.add(onChange);

  const find = (id) => records.find((job) => job.id === String(id || "")) || null;
  const replace = (job) => {
    records = records.map((entry) => (entry.id === job.id ? job : entry));
    return job;
  };
  const notify = (job) => {
    const copy = snapshot(job);
    for (const listener of listeners) {
      try { listener(copy); } catch { /* a listener is not a reason to lose the job */ }
    }
  };
  const pushLog = (job, line) => {
    job.logs = [...(job.logs || []), String(line)];
    return job;
  };

  const fail = (job, message) => {
    const error = String(message || "video edit failed").replace(/\s+/g, " ").trim();
    job.status = "failed";
    job.error = error;
    job.finishedAt = now();
    pushLog(job, `job ${job.id} failed: ${error}`);
    replace(job);
    notify(job);
    return job;
  };

  const finishCancelled = (job) => {
    job.status = "cancelled";
    job.cancelled = true;
    if (!job.finishedAt) job.finishedAt = now();
    if (!(job.logs || []).some((line) => line === `job ${job.id} cancelled`)) pushLog(job, `job ${job.id} cancelled`);
    replace(job);
    notify(job);
    return job;
  };

  const finishRun = (job) => {
    if (typeof onFinish === "function") {
      try { onFinish(snapshot(job)); } catch { /* cleanup is best effort */ }
    }
    return snapshot(job);
  };

  const queue = {
    enqueue(request) {
      if (!request || typeof request !== "object") throw new Error("video queue: a request is required");
      seq += 1;
      const job = {
        id: `${prefix}-${seq}`,
        kind: request.kind,
        source: request.source || "",
        instruction: request.instruction || "",
        args: { ...(request.args || {}) },
        status: "queued",
        progress: 0,
        statusLine: "queued",
        createdAt: now(),
        startedAt: null,
        finishedAt: null,
        note: "",
        error: "",
        output: "",
        outputs: [],
        cancelled: false,
        logs: [],
        request: { ...request, args: { ...(request.args || {}) } },
      };
      pushLog(job, `job ${job.id} queued: ${job.kind}${job.source ? ` ${job.source}` : ""}`);
      records = [...records, job];
      notify(job);
      return snapshot(job);
    },

    async run(id) {
      const job = find(id);
      if (!job) throw new Error(`video queue: no job ${id}`);
      if (job.status !== "queued") return snapshot(job);
      if (job.cancelled) return snapshot(finishCancelled(job));
      job.status = "running";
      job.startedAt = now();
      job.statusLine = "starting";
      pushLog(job, `job ${job.id} running`);
      replace(job);
      notify(job);
      const ctx = {
        outDir,
        isCancelled: () => Boolean(job.cancelled) || job.status === "cancelled",
        checkCancelled() {
          if (ctx.isCancelled()) throw new VideoCancelledError();
        },
        progress(value, message = "") {
          if (ctx.isCancelled()) return false;
          const percent = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
          job.progress = percent;
          if (message) job.statusLine = String(message);
          pushLog(job, `job ${job.id} ${percent}%${message ? `: ${message}` : ""}`);
          replace(job);
          notify(job);
          return true;
        },
      };
      let result;
      try {
        result = await runner(snapshot(job), ctx);
      } catch (error) {
        if (ctx.isCancelled() || error instanceof VideoCancelledError) return finishRun(finishCancelled(job));
        return finishRun(fail(job, error?.message || error));
      }
      if (ctx.isCancelled()) return finishRun(finishCancelled(job));
      if (!result || result.ok === false) return finishRun(fail(job, result?.error || "video edit failed"));
      const outputs = Array.isArray(result.outputs) ? result.outputs.filter(Boolean) : [];
      const written = [];
      try {
        // Synchronous by contract: once the final check passes, no await can
        // interleave a cancel before the files are written.
        ctx.checkCancelled();
        for (const output of outputs) {
          const name = String(output.name || `${job.id}-output`);
          let destination = output.tempPath || output.path || name;
          if (typeof writeOutput === "function") {
            destination = writeOutput({ job: snapshot(job), output: { ...output }, name });
            if (destination && typeof destination === "object") destination = destination.path || destination.name || name;
          }
          written.push({ name, path: String(destination || name) });
        }
      } catch (error) {
        if (ctx.isCancelled() || error instanceof VideoCancelledError) return finishRun(finishCancelled(job));
        return finishRun(fail(job, error?.message || "could not write output"));
      }
      if (ctx.isCancelled()) return finishRun(finishCancelled(job));
      job.status = "done";
      job.progress = 100;
      job.statusLine = "done";
      job.finishedAt = now();
      job.outputs = written;
      job.output = written[0]?.path || "";
      job.note = String(result.note || videoDoneNote(job.request, { files: written })).replace(/\s+/g, " ").trim();
      pushLog(job, `job ${job.id} done: ${job.output}${job.note ? ` — ${job.note}` : ""}`);
      replace(job);
      notify(job);
      return finishRun(job);
    },

    cancel(id = "") {
      const target = id ? find(id) : [...records].reverse().find((job) => job.status === "queued" || job.status === "running");
      if (!target) return { ok: false, job: null, line: id ? `no video job ${id}` : "no video job to cancel" };
      if (target.status !== "queued" && target.status !== "running") {
        return { ok: false, job: snapshot(target), line: `${target.id} is ${target.status}, nothing to cancel` };
      }
      target.cancelled = true;
      finishCancelled(target);
      return { ok: true, job: snapshot(target), line: videoJobLine(target) };
    },

    status(id = "") {
      const target = id ? find(id) : records[records.length - 1];
      if (id && !target) return `no video job ${id}`;
      if (!target) return "no video jobs yet.";
      if (!id) return `${videoJobLine(target)} · queue: ${videoQueueSummary(records)}`;
      return videoJobLine(target);
    },

    get(id) {
      const target = find(id);
      return target ? snapshot(target) : null;
    },

    list() {
      return records.map(snapshot);
    },

    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return queue;
}

/* ---------- the one handler every surface calls ---------- */

export async function handleVideoRequest(input, { queue, surface = "api", attachments = [], run = true } = {}) {
  if (!queue || typeof queue.enqueue !== "function") throw new Error("video: a job queue is required");
  const request = parseVideoRequest(input, { attachments });
  if (!request) return null;
  if (request.kind === "status") {
    const line = queue.status(request.args.jobId || "");
    return { ok: true, kind: "status", surface, request, job: null, line };
  }
  if (request.kind === "cancel") {
    const out = queue.cancel(request.args.jobId || "");
    return { ok: out.ok, kind: "cancel", surface, request, job: out.job, line: out.line };
  }
  if (request.missingSource) {
    return { ok: false, kind: request.kind, surface, request, job: null, missingSource: true, ask: VIDEO_ASK_FOR_FILE, line: VIDEO_ASK_FOR_FILE };
  }
  const queued = queue.enqueue(request);
  if (!run) {
    return { ok: true, kind: request.kind, surface, request, job: queued, line: queued.status, note: "" };
  }
  const done = await queue.run(queued.id);
  return {
    ok: done.status === "done",
    kind: request.kind,
    surface,
    request,
    job: done,
    line: videoJobLine(done),
    note: done.note || "",
    output: done.output || "",
    files: done.outputs || [],
  };
}

/* ---------- the four entry adapters ---------- */

/** Telegram update → the same request. Attachments are document/video file names. */
export async function telegramVideoUpdate({ update, queue, run = true } = {}) {
  const message = update?.message || update?.edited_message || update || {};
  const text = String(message.text ?? message.caption ?? "").trim();
  const attachments = [];
  for (const key of ["document", "video", "animation", "audio"]) {
    const item = message[key];
    if (item) attachments.push(item.file_name || item.file_path || item.url || item.file_id || "");
  }
  if (!text && attachments.length === 0) return null;
  return handleVideoRequest({ text, attachments }, { queue, surface: "telegram", run });
}

/** Desktop OS terminal line → the same request. */
export async function desktopVideoLine({ line, attachments = [], queue, run = true } = {}) {
  return handleVideoRequest({ text: String(line ?? ""), attachments }, { queue, surface: "desktop", run });
}

/** The CLI's argv → the same request. */
export function parseCliVideoArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") return { text: "help", attachments: [] };
  if (args[0] === "help") return { text: "help", attachments: [] };
  const attachments = [];
  const rest = [];
  let text = "";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--attach" || arg === "--file") {
      attachments.push(args[index + 1] ?? "");
      index += 1;
    } else if (arg === "--text") {
      text = String(args[index + 1] ?? "");
      index += 1;
    } else {
      rest.push(arg);
    }
  }
  if (!text && rest.length) {
    const command = rest[0].replace(/^\//, "");
    text = `/${command}${rest.length > 1 ? ` ${rest.slice(1).join(" ")}` : ""}`;
  }
  return { text, attachments };
}

export async function cliVideoInvoke({ argv, queue, run = true } = {}) {
  const { text, attachments } = parseCliVideoArgs(argv);
  if (text === "help") return { ok: true, kind: "help", surface: "cli", request: null, job: null, line: videoHelpText() };
  return handleVideoRequest({ text, attachments }, { queue, surface: "cli", run });
}

/** `POST /api/video` body → the same request; returns a JSON-ready response. */
export async function videoApiHandler({ body, queue, run = true } = {}) {
  const source = body && typeof body === "object" ? body : {};
  const input = { text: String(source.text ?? ""), attachments: Array.isArray(source.attachments) ? source.attachments : [] };
  if (source.command) {
    input.command = source.command;
    input.source = source.source ?? "";
    input.instruction = source.instruction ?? source.text ?? "";
    if (source.jobId) input.jobId = source.jobId;
  }
  const result = await handleVideoRequest(input, { queue, surface: "api", run });
  if (!result) return { status: 400, body: { ok: false, line: "not a video request" } };
  const ok = result.ok || result.kind === "status" || result.kind === "cancel";
  const status = ok ? 200 : result.missingSource ? 400 : 500;
  return {
    status,
    body: {
      ok: result.ok,
      kind: result.kind,
      line: result.line,
      note: result.note || "",
      output: result.output || null,
      request: result.request,
      job: result.job || null,
    },
  };
}
