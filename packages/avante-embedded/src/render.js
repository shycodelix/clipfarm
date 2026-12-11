/* ---------------------------------------------------------------------------
   @avante/render — capability detection and the numbers a renderer needs.

   Nothing here draws. It answers four questions that every surface asks badly
   on its own: what can this device actually create, at what resolution should
   it draw, what is inside the frustum, and how should the resolution move when
   frames get expensive.

   The backend ladder is WebGPU → WebGL2 → WebGL → 2D canvas, and the quality
   presets line up with `TIERS` in `engine.js` plus a `psx` tier for the
   low-poly look.
   --------------------------------------------------------------------------- */

export const PRESETS = {
  ultra: { id: "ultra", label: "Ultra", scale: 1, maxDpr: 2, shadows: true, bloom: true, fog: true, drawDistance: 1 },
  high: { id: "high", label: "High", scale: 0.85, maxDpr: 1.75, shadows: true, bloom: false, fog: true, drawDistance: 0.85 },
  performance: { id: "performance", label: "Performance", scale: 0.65, maxDpr: 1.25, shadows: false, bloom: false, fog: true, drawDistance: 0.6 },
  potato: { id: "potato", label: "Potato 60", scale: 0.45, maxDpr: 1, shadows: false, bloom: false, fog: false, drawDistance: 0.42 },
  psx: { id: "psx", label: "PSX Low-Poly", scale: 0.4, maxDpr: 1, shadows: false, bloom: false, fog: false, drawDistance: 0.35, dither: true, filter: "nearest" },
};

export function tierPreset(id) {
  return PRESETS[id] || PRESETS.high;
}

/**
 * What this device can create. Pass an existing canvas only if you have not
 * already taken a context from it: a canvas is permanently bound to the first
 * context type it hands out, so a probe on a live canvas would lock it.
 */
export function detectBackend(canvas) {
  if (typeof navigator !== "undefined" && navigator.gpu) return "webgpu";

  let target = canvas;
  if (!target && typeof document !== "undefined" && typeof document.createElement === "function") {
    target = document.createElement("canvas");
  }
  if (!target || typeof target.getContext !== "function") return "none";

  for (const kind of ["webgl2", "webgl", "experimental-webgl", "2d"]) {
    try {
      if (target.getContext(kind)) return kind === "experimental-webgl" ? "webgl" : kind;
    } catch {
      // A blocked context is a rung to skip, not a failure.
    }
  }
  return "none";
}

/**
 * The device-pixel ratio to render at: the preset's scale, capped by its DPR
 * ceiling, and optionally by a total-pixel budget (which is what stops a 4K
 * panel from asking for 33 million pixels).
 */
export function resolutionScale({ dpr = 1, preset = "high", width = 0, height = 0, maxPixels = 0 } = {}) {
  const tier = tierPreset(preset);
  let scale = Math.min(Number(dpr) || 1, tier.maxDpr) * tier.scale;

  if (maxPixels > 0 && width > 0 && height > 0) {
    const budget = Math.sqrt(maxPixels / (width * height));
    scale = Math.min(scale, budget);
  }

  return Math.max(0.35, Math.round(scale * 100) / 100);
}

/** The pixel dimensions a canvas should be given, in device pixels. */
export function pixelSize({ width, height, dpr = 1, preset = "high", maxPixels = 0 }) {
  const scale = resolutionScale({ dpr, preset, width, height, maxPixels });
  return {
    scale,
    drawWidth: Math.max(1, Math.round(width * scale)),
    drawHeight: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Move the resolution toward the frame budget. One step per call, clamped, so
 * a single bad frame does not drop a scene to mush and back.
 *
 * The ceiling is the preset's own scale and the floor is half of it, so `psx`
 * can never be quietly scaled up to Ultra parity — a preset that looks a
 * particular way has to keep looking that way.
 */
export function adaptResolution(
  current = 1,
  { frameMs, targetMs = 16.6, step = 0.06, preset, min, max, motion = "full" } = {},
) {
  if (!Number.isFinite(frameMs) || frameMs <= 0) return current;
  const ceiling = max ?? (preset ? tierPreset(preset).scale : 1);
  const floor = min ?? (preset ? ceiling * 0.5 : 0.35);
  // A reduced-motion device gets half the step: the scale still corrects toward
  // the frame budget, but the visible jump between two frames halves. This is a
  // comfort limit, not a performance one, so it never lowers the ceiling.
  const stride = motion === "reduced" ? step / 2 : step;
  const next = frameMs > targetMs * 1.12 ? current - stride : frameMs < targetMs * 0.72 ? current + stride : current;
  return Math.min(ceiling, Math.max(floor, Math.round(next * 100) / 100));
}

const matrixRow = (m, row) => [m[row], m[4 + row], m[8 + row], m[12 + row]];

function normalizedPlane(a, b, sign) {
  const plane = [
    a[0] + b[0] * sign,
    a[1] + b[1] * sign,
    a[2] + b[2] * sign,
    a[3] + b[3] * sign,
  ];
  const length = Math.hypot(plane[0], plane[1], plane[2]) || 1;
  return plane.map((value) => value / length);
}

/**
 * The six frustum planes of a column-major view-projection matrix (the layout
 * `mat4` uniforms use), each normalised so `distance = dot(plane, p) + w`.
 */
// A culling loop calls this once per object with the same matrix, so the last
// answer is kept. The array is shared: treat it as read-only.
let cachedMatrix = null;
let cachedPlanes = [];

export function frustumPlanes(matrix) {
  if (!matrix || matrix.length < 16) return [];

  if (cachedMatrix !== null) {
    let same = true;
    for (let index = 0; index < 16; index += 1) {
      if (cachedMatrix[index] !== matrix[index]) {
        same = false;
        break;
      }
    }
    if (same) return cachedPlanes;
  }

  const r0 = matrixRow(matrix, 0);
  const r1 = matrixRow(matrix, 1);
  const r2 = matrixRow(matrix, 2);
  const r3 = matrixRow(matrix, 3);
  const planes = [
    normalizedPlane(r3, r0, 1), // left
    normalizedPlane(r3, r0, -1), // right
    normalizedPlane(r3, r1, 1), // bottom
    normalizedPlane(r3, r1, -1), // top
    normalizedPlane(r3, r2, 1), // near
    normalizedPlane(r3, r2, -1), // far
  ];

  cachedMatrix = Array.from({ length: 16 }, (_, index) => matrix[index]);
  cachedPlanes = planes;
  return planes;
}

/** A sphere is inside when it is not fully behind any single plane. */
export function sphereInFrustum(planes, center, radius = 0) {
  if (!planes || planes.length === 0) return true;
  for (const [a, b, c, d] of planes) {
    if (a * center.x + b * center.y + c * center.z + d < -radius) return false;
  }
  return true;
}

/**
 * The one call a culling loop makes: frustum test, then the preset's draw
 * distance. `distance` is metres from the camera.
 */
export function isVisible({ planes, position, radius = 0, distance = 0, drawDistance = Infinity }) {
  if (distance > drawDistance) return false;
  return sphereInFrustum(planes, position, radius);
}

/* -------------------------------------------------------------------------
   Contrast, measured rather than assumed.

   The engine's HUD palette is dark-first: one ink surface, one raised panel,
   and four foreground tokens. Every foreground pair below is asserted against
   the WCAG AA floor in `scripts/smoke-sdk.mjs`, so a palette edit that breaks
   it fails a check instead of shipping. A consumer with its own brand colours
   only has to call `contrastRatio` on its own tokens.
   ------------------------------------------------------------------------- */

/** The AA floor for normal text, and the one that applies to large text. */
// A prop's centre and radius, in the units `sphereInFrustum` expects. A 0.5x
// tree still needs a radius, so the floor is half a metre rather than zero.
const propCentre = (prop) => ({ x: prop.x, y: (prop.yCm ?? 0) / 100, z: prop.z });
const propRadius = (prop) => Math.max(0.5, (prop.scaleQ8 ?? 256) / 256);

/** One sphere around a whole batch, from its own bounds rather than a guess. */
function batchSphere(batch) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const prop of batch) {
    const centre = propCentre(prop);
    const radius = propRadius(prop);
    if (centre.x - radius < minX) minX = centre.x - radius;
    if (centre.x + radius > maxX) maxX = centre.x + radius;
    if (centre.y - radius < minY) minY = centre.y - radius;
    if (centre.y + radius > maxY) maxY = centre.y + radius;
    if (centre.z - radius < minZ) minZ = centre.z - radius;
    if (centre.z + radius > maxZ) maxZ = centre.z + radius;
  }
  return {
    centre: { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 },
    radius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2,
  };
}

/**
 * Group scattered props into one instance batch per asset id, culling whole
 * batches against the frustum.
 *
 * A near sector is ~10 props but a horizon is thousands, and a draw call per
 * prop is what turns a procedural world into a slideshow. Batches also make the
 * asset pool's work visible: one batch means one loaded kit, one material, one
 * instance buffer.
 *
 * @param {Iterable<object>} props from `sectorPlan().props` (any sector count)
 * @param {{planes?: number[][]|null, cull?: boolean}} [options]
 * @returns {{batches: Map<string, object[]>, visible: number, culled: number}}
 */
export function batchInstances(props, { planes = null, cull = true, origin = null, motion = "full" } = {}) {
  const batches = new Map();
  let visible = 0;
  let culled = 0;

  // Group first, then cull: a batch that is entirely outside the frustum is one
  // test instead of one per instance, which is the difference between culling a
  // horizon and shuffling through it.
  for (const prop of props ?? []) {
    const batch = batches.get(prop.asset);
    if (batch) batch.push(prop);
    else batches.set(prop.asset, [prop]);
  }

  if (cull && planes) {
    for (const [asset, batch] of batches) {
      const sphere = batchSphere(batch);
      if (!sphereInFrustum(planes, sphere.centre, sphere.radius)) {
        culled += batch.length;
        batches.delete(asset);
        continue;
      }
      // Partly visible: the batch test was only a shortcut, so the instances
      // still have to be tested one by one.
      const kept = batch.filter((prop) => sphereInFrustum(planes, propCentre(prop), propRadius(prop)));
      culled += batch.length - kept.length;
      if (kept.length) {
        batches.set(asset, kept);
        visible += kept.length;
      } else {
        batches.delete(asset);
      }
    }
  } else {
    for (const batch of batches.values()) visible += batch.length;
  }

  // Front-to-back inside each batch: an opaque draw that covers the screen first
  // makes the depth test reject the rest, which is the cheapest overdraw fix
  // there is. Only done when the caller names a camera position.
  // A reduced-motion device skips the reorder: the sort is an overdraw win, not
  // a correctness one, and a per-frame reorder of a horizon is motion of its own
  // in a profiler.
  if (motion !== "reduced" && origin && Number.isFinite(origin.x) && Number.isFinite(origin.z)) {
    for (const batch of batches.values()) {
      batch.sort(
        (a, b) =>
          (a.x - origin.x) ** 2 + (a.z - origin.z) ** 2 - ((b.x - origin.x) ** 2 + (b.z - origin.z) ** 2),
      );
    }
  }

  return { batches, visible, culled };
}

export const CONTRAST = { normal: 4.5, large: 3 };

/**
 * The engine HUD palette: three surfaces and four foregrounds. A consumer with
 * its own brand colours may override the foregrounds, but must call
 * `meetsContrast` on the replacements — the palette is a reference, not a
 * permission slip.
 */
export const UI_TOKENS = {
  ink: "#0B0F14",
  panel: "#131A22",
  raised: "#1B2530",
  text: "#E8EEF6",
  muted: "#A3B0C2",
  accent: "#5EE6A8",
  warning: "#F5C542",
};

/** One badge colour per quality preset, for the settings row and the HUD. */
export const PRESET_BADGE = {
  ultra: "#5EE6A8",
  high: "#7BC7FF",
  performance: "#F5C542",
  potato: "#A3B0C2",
  psx: "#D8A6FF",
};

function channelLuminance(value) {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance of a `#rrggbb` colour, per WCAG 2.x. */
export function luminance(hex) {
  const value = String(hex).replace("#", "");
  if (value.length !== 6 || /[^0-9a-f]/i.test(value)) return null;
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return 0.2126 * channelLuminance(red) + 0.7152 * channelLuminance(green) + 0.0722 * channelLuminance(blue);
}

/** The WCAG contrast ratio between two `#rrggbb` colours, 1..21. */
export function contrastRatio(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  if (a === null || b === null) return null;
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * The badge colour for a preset id, or the muted foreground when the id is
 * unknown or its colour would fail AA on ink — a badge nobody can read is worse
 * than a grey one.
 */
export function presetBadge(id) {
  const colour = PRESET_BADGE[id];
  if (colour && meetsContrast(colour, UI_TOKENS.ink)) return colour;
  return UI_TOKENS.muted;
}

/** Does a pair clear the floor? `size` is "normal" or "large". */
export function meetsContrast(foreground, background, { size = "normal" } = {}) {
  const ratio = contrastRatio(foreground, background);
  return ratio !== null && ratio >= (CONTRAST[size] ?? CONTRAST.normal);
}
