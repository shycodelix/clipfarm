/* ---------------------------------------------------------------------------
   @avante/captions — word layout, highlight, safe area, frame contrast.

   The browser mirror of clipfarm's `captions` + `qa` modules. Layout is
   3–5 words per line with the current word marked for highlight; the safe
   area is the 9:16 platform chrome keep-out; contrast is measured against
   the frame colour the caption sits on, never against assumed white.
   --------------------------------------------------------------------------- */

/** 9:16 safe-area fractions (top, bottom, left, right chrome keep-out). */
export const SAFE_AREA_916 = Object.freeze({ top: 0.12, bottom: 0.24, left: 0.05, right: 0.14 });

/**
 * Group words into pop lines of at most `maxWords` (3–5). Each line keeps
 * its words with timings so a renderer can highlight the current one.
 *
 * A line is also broken before it would leave the safe box: adding the next
 * word must still satisfy `fitsSafeArea` at `width`/`fontSize` (the 1080px,
 * 48px phone defaults), so a legal five-word line wraps instead of running
 * outside the 9:16 chrome keep-out. Pass `width: null` to opt out of the
 * safe-area break and chunk by word count alone.
 */
export function popLines(words, maxWords = 4, { width = 1080, fontSize = 48 } = {}) {
  const cap = Math.min(5, Math.max(1, Math.floor(maxWords) || 4));
  const lines = [];
  const list = words ?? [];
  let chunk = [];
  const flush = () => {
    if (!chunk.length) return;
    lines.push({
      start: chunk[0].start,
      end: chunk[chunk.length - 1].end,
      text: chunk.map((word) => word.text).join(" "),
      words: chunk.map((word) => ({ text: word.text, start: word.start, end: word.end })),
    });
    chunk = [];
  };
  for (const word of list) {
    if (chunk.length) {
      const candidate = `${chunk.map((entry) => entry.text).join(" ")} ${word.text}`;
      const tooMany = chunk.length >= cap;
      const tooWide = width != null && fontSize != null && !fitsSafeArea(candidate, width, fontSize);
      if (tooMany || tooWide) flush();
    }
    chunk.push(word);
  }
  flush();
  return lines;
}

/** Index of the word being spoken at `time` within a line, or -1. */
export function activeWordIndex(line, time) {
  const words = line?.words ?? [];
  for (let index = 0; index < words.length; index += 1) {
    if (time >= words[index].start && time < words[index].end) return index;
  }
  return -1;
}

/** The number of characters that fit the safe box, at `width`/`fontSize`. */
export function safeAreaCharBudget(width, fontSize) {
  if (!Number.isFinite(width) || !Number.isFinite(fontSize) || width <= 0 || fontSize <= 0) return Number.POSITIVE_INFINITY;
  const boxWidth = width * (1 - SAFE_AREA_916.left - SAFE_AREA_916.right);
  return Math.floor(boxWidth / (fontSize * 0.62));
}

/** The largest font size at which `text` still fits the safe box. */
export function fitFontSize(text, width, fontSize) {
  const length = String(text).length;
  if (!length || !Number.isFinite(width) || width <= 0 || !Number.isFinite(fontSize) || fontSize <= 0) return fontSize;
  const boxWidth = width * (1 - SAFE_AREA_916.left - SAFE_AREA_916.right);
  return Math.min(fontSize, Math.floor(boxWidth / (length * 0.62)));
}

/**
 * Does `text` fit the safe box of a `width` px frame at `fontSize` px?
 * Uses a conservative 0.62em average glyph advance, like the Rust gate.
 */
export function fitsSafeArea(text, width, fontSize) {
  const boxWidth = width * (1 - SAFE_AREA_916.left - SAFE_AREA_916.right);
  return String(text).length * fontSize * 0.62 <= boxWidth;
}

function luminance([r, g, b]) {
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio between two [r,g,b] colours (1..21). */
export function frameContrastRatio(a, b) {
  const [la, lb] = [luminance(a), luminance(b)];
  const [lighter, darker] = la >= lb ? [la, lb] : [lb, la];
  return (lighter + 0.05) / (darker + 0.05);
}

/** White caption text against the frame colour it sits on. */
export function captionContrast(frameRgb) {
  return frameContrastRatio([255, 255, 255], frameRgb);
}
