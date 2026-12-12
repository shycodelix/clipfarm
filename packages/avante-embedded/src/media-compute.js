/* ---------------------------------------------------------------------------
   @avante/media-compute — the browser half of `avante_runtime::media`.

   The Rust functions and these must agree number for number, because the same
   clip can be indexed natively in Tauri and in a tab. The SDK's `media-compute`
   is the fallback path: when a Worker is available the work goes there, and
   when it is not these still answer.
   --------------------------------------------------------------------------- */

/** Peak amplitude per bucket, laid out proportionally over the signal. */
export function peaks(samples, buckets) {
  if (!buckets || buckets <= 0 || samples.length === 0) return new Float32Array(0);
  const out = new Float32Array(buckets);
  const len = samples.length;
  for (let index = 0; index < len; index += 1) {
    const bucket = Math.floor((index * buckets) / len);
    const amplitude = Math.abs(samples[index]);
    if (amplitude > out[bucket]) out[bucket] = amplitude;
  }
  return out;
}

/** Root-mean-square loudness of a normalised signal. */
export function rms(samples) {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) sum += samples[index] * samples[index];
  return Math.sqrt(sum / samples.length);
}

/** Fold interleaved channels down to mono; 0 or 1 channels is a copy. */
export function downmix(interleaved, channels) {
  if (channels <= 1 || interleaved.length === 0) return Float32Array.from(interleaved);
  const frames = Math.floor(interleaved.length / channels);
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const base = frame * channels;
    for (let channel = 0; channel < channels; channel += 1) sum += interleaved[base + channel];
    out[frame] = sum / channels;
  }
  return out;
}

/** Absolute difference between neighbouring frames of a brightness series. */
export function meanAbsDiff(luma) {
  if (luma.length < 2) return new Float32Array(0);
  const out = new Float32Array(luma.length - 1);
  for (let index = 1; index < luma.length; index += 1) out[index - 1] = Math.abs(luma[index] - luma[index - 1]);
  return out;
}

/** Frame indices where a new shot begins (the first frame of the new shot). */
export function sceneCuts(luma, threshold = 0.2) {
  const cuts = [];
  const diffs = meanAbsDiff(luma);
  for (let index = 0; index < diffs.length; index += 1) {
    if (diffs[index] >= threshold) cuts.push(index + 1);
  }
  return cuts;
}

/** Cut list plus duration, as the segments a timeline can scrub. */
export function timelineSegments(luma, { duration = 0, threshold = 0.2, fps = 30 } = {}) {
  const cuts = sceneCuts(luma, threshold);
  const bounds = [0, ...cuts];
  return bounds.map((start, index) => {
    const end = bounds[index + 1] ?? luma.length;
    return {
      index,
      startFrame: start,
      endFrame: end,
      start: fps > 0 ? start / fps : 0,
      end: fps > 0 ? end / fps : 0,
      seconds: fps > 0 ? (end - start) / fps : 0,
    };
  }).filter((segment) => segment.endFrame > segment.startFrame || duration === 0);
}

/**
 * Copy a signal into a fresh ArrayBuffer that a Worker can take without
 * detaching the caller's view. Transferring the source buffer directly would
 * blank the timeline that is still drawing it.
 */
export function toTransferable(samples) {
  const source = samples instanceof Float32Array ? samples : Float32Array.from(samples);
  const copy = new Float32Array(source.length);
  copy.set(source);
  return copy.buffer;
}

/** Rebuild a typed view from a transferred buffer (the other side of the above). */
export function fromTransferable(buffer) {
  return buffer instanceof Float32Array ? buffer : new Float32Array(buffer);
}

/* ---------------------------------------------------------------------------
   Clip scoring, captions and framing.

   `scoreWindow` is a faithful port of clipfarm's `clipfarm_core::analyze::score_window`
   (crates/clipfarm-core/src/analyze.rs): the same base score, the same additive
   terms in the same order, the same reasons and the same hook line, so a clip
   ranked in the desktop app and one ranked in a tab agree to the number. What it
   adds is an *attribution* — every term is tagged with the signal it belongs to
   (hook, pacing, retention) so a surface can show a breakdown instead of one
   opaque number, and `clarity` is reported from the transcript's own word
   confidences rather than invented as a scoring term.
   --------------------------------------------------------------------------- */

/**
 * How far a clip edge may sit from a cut point and still count as built. A
 * quarter second is within a viewer's tolerance of "it cut on the beat".
 */
export const CUT_SLACK = 0.24;

/**
 * The cut point nearest `time`, inside `±slack`. `null` when there is none, so
 * a caller keeps its own edge rather than being silently moved.
 */
export function snapToCut(signals, time, slack = CUT_SLACK) {
  if (!(slack > 0) || !signals || signals.length === 0) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const signal of signals) {
    const distance = Math.abs(signal - time);
    if (distance <= slack && distance < bestDistance) {
      best = signal;
      bestDistance = distance;
    }
  }
  return best;
}

/** The score a window starts from before any of its signals are read. */
export const CLIP_SCORE_BASE = 28;

/** Where a window's points came from, for a breakdown panel. */
export const CLIP_SIGNALS = Object.freeze(["hook", "pacing", "clarity", "retention"]);

/** Sum of each signal's possible points; used to scale the 0–100 display only. */
const SIGNAL_SPAN = Object.freeze({ hook: 24, pacing: 18, retention: 17 });

const REACTION_MARKERS = ["haha", "laugh", "applause", "crowd"];
const STRONG_OPENERS = ["never", "nobody", "the truth", "how ", "why ", "actually"];
const FILLERS = new Set(["um", "uh", "erm", "uhh", "umm", "hmm", "mm", "er"]);

function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

/**
 * Index just past the first word that ends after `time`.
 *
 * Caption words arrive in time order, so the window's slice is two binary
 * searches away. The previous version filtered the whole transcript per
 * candidate window, which is the difference between O(windows × words) and
 * O(windows × log words) on a 20-minute scan.
 */
function lowerBound(words, time) {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (words[middle].end <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The words spoken inside [start, end), in transcript order. */
function wordsBetween(words, start, end) {
  const out = [];
  for (let index = lowerBound(words, start); index < words.length && words[index].start < end; index += 1) {
    out.push(words[index]);
  }
  return out;
}

/** The words in a slice joined by single spaces, as the scorer reads them. */
function joined(list) {
  return list.map((word) => word.text).join(" ");
}

function textBetween(words, start, end) {
  return joined(wordsBetween(words, start, end));
}

/** Seconds of speech inside the window, from VAD or transcript segment bounds. */
function speechOverlap(speech, start, end) {
  let total = 0;
  for (const segment of speech) {
    total += Math.max(0, Math.min(segment.end, end) - Math.max(segment.start, start));
  }
  return total;
}

/**
 * Score one candidate window and say where the points went.
 *
 * `total` is the number clipfarm's Rust scorer returns for the same inputs.
 * `hook`/`pacing`/`retention` are that window's points for each signal, spread
 * onto 0–100 for display (50 is "no terms fired"); `clarity` is the mean word
 * confidence when the transcript carries one, otherwise `null` — it is a
 * measurement, never a score, so it does not move `total`.
 */
export function scoreWindow(options = {}) {
  const {
    start = 0,
    end = 0,
    words = [],
    speech = [],
    nicheKeywords = [],
    nicheLabel = "clip",
    peakDb = -60,
    maxSeconds = 60,
    // Cut points the recording offers: scene changes, loudness jumps and the
    // ends of words. A clip whose edges both land on one is a built cut.
    pacingSignals = [],
    // A profile's pacing: a clip cut at this cadence counts as fast pacing.
    cutEvery = 0,
    // The shared half of a scan: see `clipContext`. Passing it turns N scans of
    // the transcript into one per batch.
    context = null,
  } = options;

  const duration = Math.max(end - start, 0.1);
  const slice = context
    ? sliceBetween(context, start, end)
    : { words: wordsBetween(words, start, end), lower: null, spoken: null };
  const windowWords = slice.words;
  const text = (slice.lower ? slice.lower.join(" ") : joined(windowWords)).toLowerCase();
  const opening = context
    ? joined(windowWords.filter((word) => word.end <= start + 8))
    : textBetween(words, start, start + 8);
  const openingLower = opening.toLowerCase();
  const pace = windowWords.length / duration;
  // The density either came from the caller's spans or from the sweep above;
  // both answer "spoken seconds inside this window".
  const spokenSeconds = slice.spoken ?? speechOverlap(speech, start, end);
  const density = clamp(spokenSeconds / duration, 0, 1);

  const terms = [];
  const reasons = [];
  const add = (id, signal, delta, reason) => {
    terms.push({ id, signal, delta });
    // The Rust scorer only records a reason for the terms a person can act on,
    // so the silent terms stay silent here too and the two reasons match.
    if (reason) reasons.push(reason);
  };

  if (duration >= 18 && duration <= 52) add("platform-length", "retention", 9, "platform-length");

  if (density >= 0.72) add("dense-speech", "pacing", 8, "almost no dead air");
  else if (density < 0.4) add("loose-speech", "pacing", -6, "loose pacing");

  if (peakDb > -24) add("high-energy", "pacing", 5, "high energy");
  if (openingLower.includes("?")) add("opens-with-question", "hook", 6, "opens with a question");

  const keywordHits = nicheKeywords.filter((keyword) => text.includes(String(keyword).toLowerCase())).length;
  if (keywordHits > 0) {
    add("niche-keywords", "hook", Math.min(keywordHits, 3) * 3, `${keywordHits} niche hook words`);
  }

  if (REACTION_MARKERS.some((marker) => text.includes(marker))) {
    add("reaction", "hook", 5, "reaction in the clip");
  }
  if (STRONG_OPENERS.some((opener) => openingLower.startsWith(opener))) {
    add("strong-opening", "hook", 4, "strong opening line");
  }
  const builtCuts =
    snapToCut(pacingSignals, start, 0.24) !== null && snapToCut(pacingSignals, end, 0.24) !== null;
  if (builtCuts) add("built-cuts", "pacing", 5, "beats built into the edit");
  if (pace >= 2.2 && pace <= 5.2) add("speech-pace", "pacing", 5, null);
  // The profile's own cadence, which is a claim about the feed rather than
  // about this clip: a 6 s feed rewards a 6 s cut, a podcast feed does not.
  if (cutEvery > 0 && duration <= cutEvery * 1.25) {
    add("profile-cadence", "pacing", 4, `faster than ${cutEvery}s cuts`);
  }
  if (duration > maxSeconds) add("over-ceiling", "retention", -8, null);

  const total = clamp(
    terms.reduce((sum, term) => sum + term.delta, CLIP_SCORE_BASE),
    0,
    100,
  );
  const pointsFor = (signal) => terms.reduce((sum, term) => (term.signal === signal ? sum + term.delta : sum), 0);
  const display = (signal) => Math.round(clamp(50 + (50 * pointsFor(signal)) / SIGNAL_SPAN[signal], 0, 100));

  // Clarity: only the transcripts that kept a confidence per word can answer;
  // guessing it from punctuation would be a different claim than the one the
  // number makes.
  const confident = windowWords.filter((word) => typeof word.probability === "number" && word.probability > 0);
  const clarity = confident.length
    ? Math.round((confident.reduce((sum, word) => sum + word.probability, 0) / confident.length) * 100)
    : null;

  return {
    start,
    end,
    duration,
    density,
    pace,
    total,
    hook: display("hook"),
    pacing: display("pacing"),
    clarity,
    retention: display("retention"),
    terms,
    reasons: reasons.length ? reasons : ["solid, unremarkable pacing"],
    hookLine: hookLine(opening, nicheLabel, start),
  };
}

/**
 * The line a creator reads first: the opening words, cut at a word boundary,
 * with a trailing ellipsis when the sentence had not finished. Same rule as
 * Rust's `hook`, including its fallback phrasing for a silent window.
 */
export function hookLine(opening, nicheLabel = "clip", start = 0) {
  const trimmed = String(opening ?? "").trim();
  if (!trimmed) {
    const minutes = Math.floor(start / 60);
    const seconds = Math.floor(start % 60);
    const stamp = minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
    return `the ${String(nicheLabel).toLowerCase()} moment at ${stamp}`;
  }
  let line = trimmed.split(/\s+/).slice(0, 11).join(" ");
  line = line.replace(/[,;:]+$/, "");
  if (!/[.!?]$/.test(line)) line += "…";
  return line;
}

/** Defaults clipfarm uses when it rebuilds captions after an edit. */
export const CAPTION_DEFAULTS = Object.freeze({ maxChars: 42, maxSeconds: 3.6, maxGap: 0.5 });

/**
 * Group word timestamps into caption lines, exactly as
 * `clipfarm_core::captions::build_captions` does: break on the character budget,
 * on a pause longer than `maxGap`, on a line older than `maxSeconds`, and always
 * after sentence punctuation.
 */
export function captionLines(words, options = {}) {
  const { maxChars, maxSeconds, maxGap } = { ...CAPTION_DEFAULTS, ...options };
  const lines = [];
  let current = [];
  let charCount = 0;

  const flush = () => {
    if (current.length === 0) return;
    const start = current[0].start;
    const end = current[current.length - 1].end;
    lines.push({
      start,
      end,
      text: current.map((word) => word.text).join(" ").replace(/ {2}/g, " "),
      words: current.map((word) => word.text),
    });
    current = [];
  };

  for (const word of words) {
    const cleaned = String(word.text ?? "").trim();
    if (!cleaned) continue;
    const extra = cleaned.length + (current.length ? 1 : 0);
    const tooLong = charCount + extra > maxChars;
    const last = current[current.length - 1];
    const tooSlow = last ? word.start - last.end > maxGap : false;
    const first = current[0];
    const tooTall = first ? word.end - first.start > maxSeconds : false;
    if (current.length > 0 && (tooLong || tooSlow || tooTall)) {
      flush();
      charCount = 0;
    }
    charCount += cleaned.length + (current.length ? 1 : 0);
    current.push({ text: cleaned, start: word.start, end: word.end });
    if (/[.!?]$/.test(cleaned)) {
      flush();
      charCount = 0;
    }
  }
  flush();
  return lines;
}

/** Words with the disfluencies dropped, for captions and for scoring text. */
export function withoutFillers(words) {
  return words.filter((word) => {
    const cleaned = String(word.text ?? "")
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
      .toLowerCase();
    return !FILLERS.has(cleaned);
  });
}

/**
 * Conservative UI keep-out for short-form video, as fractions of the frame.
 * These are the platform chrome edges a caption must not sit under; a template
 * can move them, and the point of keeping them here is that every surface uses
 * the same numbers instead of each designer re-guessing them.
 */
export const SAFE_ZONES = Object.freeze({
  "9:16": Object.freeze({ top: 0.12, bottom: 0.24, left: 0.05, right: 0.14 }),
  "4:5": Object.freeze({ top: 0.1, bottom: 0.22, left: 0.05, right: 0.13 }),
  "1:1": Object.freeze({ top: 0.1, bottom: 0.2, left: 0.05, right: 0.12 }),
  "16:9": Object.freeze({ top: 0.06, bottom: 0.12, left: 0.04, right: 0.06 }),
});

/** Where a caption may be drawn for an aspect, in pixels of a given canvas. */
export function captionBox(aspect, width, height, placement = "lower-third") {
  const zone = SAFE_ZONES[aspect] ?? SAFE_ZONES["9:16"];
  const x = width * zone.left;
  const width2 = width * (1 - zone.left - zone.right);
  // A third of the safe band is a caption line's worth at any size; the band
  // itself is the limit a template should never cross.
  const bandTop = height * (1 - zone.bottom) - height * 0.18;
  const y = placement === "center" ? height / 2 - height * 0.09 : Math.max(height * zone.top, bandTop);
  return { x, y, width: width2, height: height * 0.18, zone };
}

/**
 * Framing templates. Every one of them is a *crop* of the source — no scale, no
 * resample — so a 4K source exports 4K pixels and a phone's own recording is
 * never stretched to fill.
 */
export const REFRAME_PRESETS = Object.freeze({
  "full-crop": Object.freeze({ mode: "crop", focus: { x: 0.5, y: 0.5 }, label: "Full-screen dynamic crop" }),
  "focus-left": Object.freeze({ mode: "crop", focus: { x: 0.3, y: 0.42 }, label: "Speaker on the left" }),
  "focus-right": Object.freeze({ mode: "crop", focus: { x: 0.7, y: 0.42 }, label: "Speaker on the right" }),
  "split-facecam": Object.freeze({ mode: "split", focus: { x: 0.5, y: 0.2 }, label: "Facecam over gameplay" }),
  "blurred-backdrop": Object.freeze({ mode: "fit", focus: { x: 0.5, y: 0.5 }, label: "Full frame on a blurred backdrop" }),
});

const ASPECT_RATIOS = Object.freeze({ "9:16": 9 / 16, "4:5": 4 / 5, "1:1": 1, "16:9": 16 / 9 });

/**
 * The half of a scan that does not depend on the window: the transcript in time
 * order with a lowercased copy for keyword probes, and the speech spans sorted
 * so a window starts reading at the first span it can touch.
 *
 * Built once per project and passed to every `scoreWindow` call as `context`;
 * a scan of 2,000 candidate windows then reads the transcript once, not 2,000
 * times.
 */
export function clipContext({ words = [], speech = [] } = {}) {
  const sorted = words.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const lower = sorted.map((word) => String(word.text ?? "").toLowerCase());
  const spans = speech.map(({ start, end }) => [start, end]).sort((a, b) => a[0] - b[0]);
  // `prefix[i]` is the total length of the first `i` spans, so the spans that
  // sit wholly inside a window are one subtraction rather than a walk.
  const prefix = new Float64Array(spans.length + 1);
  for (let index = 0; index < spans.length; index += 1) {
    prefix[index + 1] = prefix[index] + Math.max(0, spans[index][1] - spans[index][0]);
  }
  return { words: sorted, lower, spans, prefix };
}

/** First span index that starts at or after `time`, by binary search. */
function firstSpanStartingFrom(context, time) {
  let low = 0;
  let high = context.spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (context.spans[middle][0] < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** First span index whose end is after `time`, by binary search. */
function firstSpanEndingAfter(context, time) {
  let low = 0;
  let high = context.spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (context.spans[middle][1] <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** First word index whose end is after `time`, by binary search. */
function sliceStart(context, time) {
  let low = 0;
  let high = context.words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (context.words[middle].end <= time) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The window's slice of a `clipContext`: the words that overlap `[start, end)`,
 * their lowercased text, and the speech seconds inside it.
 */
function sliceBetween(context, start, end) {
  const first = sliceStart(context, start);
  let last = first;
  while (last < context.words.length && context.words[last].start < end) last += 1;
  const words = context.words.slice(first, last);
  const lower = context.lower.slice(first, last);

  return { words, lower, spoken: spokenBetween(context, start, end) };
}

/**
 * Seconds of speech inside `[start, end)`, in two binary searches and a bounded
 * correction.
 *
 * The prefix sum holds every span's own length, so the spans that begin inside
 * the window are one subtraction. Only the edges are measured by hand: the
 * spans already running when the window opens (their fronts clip) and any span
 * that runs past its end (its tail is dropped). Walking the whole span list per
 * window is what made a 2,000-window scan do 2,000 sweeps; this reads the
 * transcript once and then answers a window with two searches.
 */
function spokenBetween(context, start, end) {
  const { spans, prefix } = context;
  let low = firstSpanEndingAfter(context, start);
  const high = firstSpanStartingFrom(context, end);
  let spoken = 0;
  // A span that started before the window opened still contributes its inside.
  for (; low < high && spans[low][0] < start; low += 1) {
    // A span that closed before the window opened contributes nothing, which is
    // the clamp the sweep applied to it too.
    spoken += Math.max(0, Math.min(spans[low][1], end) - start);
  }
  if (low < high) {
    spoken += prefix[high] - prefix[low];
    // The tail: spans that keep going after the window closes lose that part.
    for (let index = high - 1; index >= low && spans[index][1] > end; index -= 1) {
      spoken -= spans[index][1] - end;
    }
  }
  return spoken;
}

function aspectValue(aspect) {
  if (typeof aspect === "number" && aspect > 0) return aspect;
  const named = ASPECT_RATIOS[aspect];
  if (named) return named;
  throw new RangeError(`unknown aspect ${String(aspect)}`);
}

/**
 * The source-pixel rectangles each viewport shows for a template.
 *
 * Returns one rect for `crop`/`fit` and two for `split` (gameplay, then
 * facecam). Nothing here scales: a rect is always inside the source, which is
 * what makes "no downscaling" a property of the algorithm rather than a promise
 * in a comment.
 */
export function reframeCrops(source, aspect, preset = "full-crop", focus = null) {
  const { width, height } = source ?? {};
  if (!(width > 0) || !(height > 0)) throw new RangeError("source needs a width and a height");
  const template = REFRAME_PRESETS[preset] ?? REFRAME_PRESETS["full-crop"];
  const ratio = aspectValue(aspect);
  const at = focus ?? template.focus;

  if (template.mode === "fit") {
    return [{ x: 0, y: 0, width, height, mode: "fit", background: "blur" }];
  }

  if (template.mode === "split") {
    // The gameplay band takes the top two thirds; the facecam gets the band
    // above it at the same aspect, both cropped from the same source.
    const gameHeight = Math.round(height * 0.66);
    const camHeight = height - gameHeight;
    const camWidth = Math.min(width, Math.round(camHeight * ratio));
    const camX = Math.round((width - camWidth) * clamp(at.x, 0, 1));
    return [
      { x: Math.round((width - Math.min(width, Math.round(gameHeight * ratio))) / 2), y: 0, width: Math.min(width, Math.round(gameHeight * ratio)), height: gameHeight, mode: "crop" },
      { x: camX, y: gameHeight, width: camWidth, height: camHeight, mode: "crop" },
    ];
  }

  // Crop the largest rect of the target aspect that fits, then slide it inside
  // the source so the subject's focus point stays in frame.
  const sourceRatio = width / height;
  const cropWidth = sourceRatio > ratio ? Math.round(height * ratio) : width;
  const cropHeight = sourceRatio > ratio ? height : Math.round(width / ratio);
  const x = Math.round((width - cropWidth) * clamp(at.x, 0, 1));
  const y = Math.round((height - cropHeight) * clamp(at.y, 0, 1));
  return [{ x, y, width: cropWidth, height: cropHeight, mode: "crop" }];
}

/**
 * Score every candidate window of one project, reading the transcript once.
 *
 * The context is built here, not by the caller, so a surface that ranks a batch
 * cannot accidentally fall back to the per-window sweep.
 */
export function scoreWindows(windows, options = {}) {
  const { words = [], speech = [], ...shared } = options;
  const context = clipContext({ words, speech });
  return windows.map((window) =>
    scoreWindow({
      ...shared,
      start: window.start ?? window[0],
      end: window.end ?? window[1],
      context,
    }),
  );
}

/**
 * Caption lines as an SRT, with the clip's start as the zero point.
 *
 * `offset` is the clip's start in source time: a subtitle track burned beside a
 * clip begins at zero, not at whatever minute the moment came from.
 */
export function captionSrt(lines, offset = 0) {
  const stamp = (seconds) => {
    const total = Math.max(0, seconds - offset);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = Math.floor(total % 60);
    const millis = Math.round((total - Math.floor(total)) * 1000);
    // A rounded millisecond can carry into the next second; clamp it back so a
    // cue never reads `00:00:05,1000`.
    const millisClamped = Math.min(millis, 999);
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")},${String(millisClamped).padStart(3, "0")}`;
  };
  let previousEnd = -1;
  return lines
    .map((line, index) => {
      // Monotonic cues: an edit that moved a word earlier must not produce a
      // cue that starts before the one above it ends.
      const start = Math.max(line.start, previousEnd);
      const end = Math.max(line.end, start);
      previousEnd = end;
      return `${index + 1}\n${stamp(start)} --> ${stamp(end)}\n${line.text}\n`;
    })
    .join("\n");
}

/**
 * Run `worker` over `items` with at most `limit` in flight, preserving order.
 *
 * The export queue is the one place a batch job must not become an unthrottled
 * fan-out: twenty clips each spawning a decoder is how a laptop starts swapping.
 */
export async function mapPool(items, limit, worker) {
  const list = Array.from(items);
  if (!Number.isFinite(limit) || limit < 1) throw new RangeError("limit must be at least 1");
  const results = new Array(list.length);
  let next = 0;
  const lanes = new Array(Math.min(Math.floor(limit), list.length)).fill(0).map(async () => {
    while (next < list.length) {
      const index = next;
      next += 1;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

/**
 * One import for a Worker: `importScripts`-style consumers (and anyone tired of
 * a twelve-line import list) can take the module as a namespace object.
 */
export const MediaCompute = Object.freeze({
  peaks,
  rms,
  downmix,
  meanAbsDiff,
  sceneCuts,
  timelineSegments,
  toTransferable,
  fromTransferable,
  clipContext,
  snapToCut,
  scoreWindow,
  scoreWindows,
  hookLine,
  captionLines,
  withoutFillers,
  captionSrt,
  captionBox,
  reframeCrops,
  mapPool,
});
