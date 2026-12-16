/* ---------------------------------------------------------------------------
   @avante/media — probe shapes and export planning.

   Pure planning maths only: no decoding, no clock. The FFmpeg half (probe,
   extract, cut, normalise, export) is native work; a surface asks this
   module *what* to render (crop rect, audio filter, output name) and hands
   the plan to a native host. Crop rects never leave the source, so an
   export is native-resolution by construction.
   --------------------------------------------------------------------------- */

/** Aspect ratios clipfarm renders, as width/height. */
export const ASPECTS = Object.freeze({ "9:16": 9 / 16, "16:9": 16 / 9, "1:1": 1 });

/** Platform loudness targets in LUFS. */
export const LOUDNESS_TARGETS = Object.freeze({
  youtube_shorts: -14,
  tiktok: -14,
  instagram_reels: -14,
});

/** Largest rect of `aspect` inside a source, slid by `focus`, even-trimmed. */
export function cropRect(source, aspect, focus = { x: 0.5, y: 0.5 }) {
  const ratio = ASPECTS[aspect] ?? ASPECTS["9:16"];
  const { width, height } = source ?? {};
  if (!(width > 0) || !(height > 0)) throw new RangeError("source needs width and height");
  const sourceRatio = width / height;
  let cropW = sourceRatio > ratio ? Math.floor(height * ratio) : width;
  let cropH = sourceRatio > ratio ? height : Math.floor(width / ratio);
  cropW = Math.max(2, cropW & ~1);
  cropH = Math.max(2, cropH & ~1);
  const clamp01 = (v) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));
  const x = Math.round((width - cropW) * clamp01(focus.x)) & ~1;
  const y = Math.round((height - cropH) * clamp01(focus.y)) & ~1;
  return { x: Math.min(x, width - cropW) & ~1, y: Math.min(y, height - cropH) & ~1, width: cropW, height: cropH };
}

/** The loudnorm filter string for a clip, limiter ceiling included. */
export function loudnormFilter(platformOrLufs = "tiktok") {
  const target =
    typeof platformOrLufs === "number"
      ? platformOrLufs
      : (LOUDNESS_TARGETS[platformOrLufs] ?? -14);
  return `loudnorm=I=${target}:TP=-1.5:LRA=11`;
}

/**
 * One export plan: crop, filters, audio, subtitle sidecar and file name.
 * `slug` is injected by the caller so this module needs no clock or locale.
 */
export function planExport({ source, aspect = "9:16", focus, platform = "tiktok", index = 0, slug = "clip" } = {}) {
  const crop = cropRect(source, aspect, focus);
  const filters = [];
  if (!(crop.x === 0 && crop.y === 0 && crop.width === source.width && crop.height === source.height)) {
    filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`);
  }
  return Object.freeze({
    aspect,
    crop,
    videoFilter: filters.join(","),
    audioFilter: loudnormFilter(platform),
    codec: "libx264",
    container: "mp4",
    fileName: `${String(index + 1).padStart(2, "0")}-${slug}.mp4`,
    subtitleName: `${String(index + 1).padStart(2, "0")}-${slug}.srt`,
  });
}
