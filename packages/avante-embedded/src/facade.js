/* ---------------------------------------------------------------------------
   Avante Engine — the facade.

   The core (`./engine.js`) knows how to run a world. This file knows how to
   decide *which* world a device can afford, and how to change its mind. It is
   the only place that reads `navigator`, so the core stays portable to a
   standalone package and to a build machine with no browser at all.

   Everything here degrades: no `navigator`, no `matchMedia`, no `deviceMemory`
   all land on `high`, which is the tier that looks right on a desktop and
   still finishes a frame.
   --------------------------------------------------------------------------- */

import { TIERS, createEngine } from "./engine.js";
import { adaptResolution, tierPreset } from "./render.js";
import { prefersReducedMotion } from "./core.js";

// A surface that imports the facade should not have to reach into the core for
// a tier list or a state layout. Re-exported here so there is one place to
// import the engine from, and splitting the files did not split the API.
export { STATE, TIERS, WASM_URL, createEngine, tierOptions } from "./engine.js";

const ORDER = ["ultra", "high", "performance", "potato"];

/** What this device can actually draw, not what its user wishes it could. */
export function detectTier() {
  if (typeof navigator === "undefined") return "high";
  const cores = Number(navigator.hardwareConcurrency) || 4;
  // `deviceMemory` is Chromium-only; absent means "do not assume".
  const memory = Number(navigator.deviceMemory) || 4;
  const pixels = typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1;
  const reduced = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;

  if (cores <= 2 || memory <= 2) return "potato";
  if (cores <= 4 || memory <= 4) return "performance";
  // Ultra is opt-in: it is the only tier that renders at 1.0 scale with bloom,
  // and a device with plenty of cores can still be on a battery.
  if (cores >= 12 && memory >= 8 && pixels >= 1.5 && !reduced) return "high";
  return "high";
}

/**
 * The frame governor. It demotes quickly and promotes slowly: a scene that
 * stutters once at 60 and once at 30 looks worse than one that settles at 45
 * and stays, so a demotion needs `patience` over-budget frames while a
 * promotion needs a long run of comfortable ones (`promoteAfter`), never goes
 * above the tier the device was judged at, and obeys the same `cooldown`.
 *
 * It also owns the resolution scale, because a tier change and a draw-scale
 * change are the same decision made twice: `adaptResolution` trims the scale a
 * step at a time toward the frame budget, and a tier change is the coarse
 * fallback. `measure` returns `{ tier, label, scale }` when either moved, or
 * null, so a renderer updates its HUD without polling.
 */
export function createGovernor(
  engine,
  {
    target = 16.6,
    patience = 45,
    scale: initialScale,
    cooldown = 2000,
    promoteAfter = 240,
    now = () => Date.now(),
  } = {},
) {
  let lastChange = 0;
  let over = 0;
  // Streaming pressure is its own counter, not a contribution to `over`: a
  // comfortable frame decays `over` by two, which would cancel a backlog every
  // frame and make the backlog unobservable. Kept apart, a ring the device
  // cannot hold demotes on its own evidence.
  let stream = 0;
  let good = 0;
  let samples = 0;
  let extra = 0;
  // A governor never promotes past the tier the device started on: that tier
  // was the device's judgement, and the recovery path only undoes a demotion.
  const base = Math.max(0, ORDER.indexOf(engine.tier));
  // Start where the preset starts, not at 1: a `high` scene should not spend
  // its first frames at Ultra resolution before the governor notices.
  let scale = initialScale ?? tierPreset(engine.tier).scale;
  const motion = prefersReducedMotion() ? "reduced" : "full";

  return {
    get overBudget() {
      return over > patience;
    },
    /** The device-pixel ratio the renderer should use this frame. */
    get scale() {
      return scale;
    },
    /** The streaming pressure last reported, in the same units as `patience`. */
    get streamPressure() {
      return stream;
    },
    /** "reduced" when the device asked for less movement; never flips mid-run. */
    get motion() {
      return motion;
    },
    measure(frameMs) {
      if (!Number.isFinite(frameMs) || frameMs <= 0) return null;
      samples += 1;
      // The first second is shader warm-up and layout: never judge it.
      if (samples < 40) return null;

      const previous = scale;
      scale = adaptResolution(scale, { frameMs, targetMs: target, preset: engine.tier });

      if (frameMs > target * 1.35) {
        over += 1;
        good = 0;
      } else {
        over = Math.max(0, over - 2);
        // "Comfortable" is stricter than "not over budget": a frame that
        // merely grazes the target is not evidence that a tier up would hold.
        good = frameMs <= target * 0.75 ? good + 1 : 0;
      }

      let changed = null;
      if ((over >= patience || stream >= patience) && now() - lastChange >= cooldown) {
        over = 0;
        stream = 0;
        good = 0;
        samples = 0;
        lastChange = now();
        // Two demotions are allowed, then the governor stops: a scene on
        // `potato` at 12 ms is still worth running, and further tiers do not
        // exist.
        extra += 1;
        const current = ORDER.indexOf(engine.tier);
        const next = ORDER[Math.min(ORDER.length - 1, current + extra)];
        if (next && next !== engine.tier) {
          engine.setTier(next);
          changed = next;
        }
      } else if (over >= patience) {
        // Over budget, but the last tier change was too recent: hold at the
        // threshold and try again next frame. A brief stall must not flicker
        // the whole scene down a tier and (later) back up.
        over = patience;
      } else if (extra > 0 && good >= promoteAfter && now() - lastChange >= cooldown) {
        // The scene has been comfortable for a long stretch, so undo one
        // demotion. `extra` is the number of steps below the starting tier, so
        // reaching zero means the device's own tier, never beyond it.
        extra -= 1;
        good = 0;
        lastChange = now();
        const current = ORDER.indexOf(engine.tier);
        const next = ORDER[Math.max(base, current - 1)];
        if (next && next !== engine.tier) {
          engine.setTier(next);
          changed = next;
        }
      }

      if (changed === null && scale === previous) return null;
      const tier = changed || engine.tier;
      return { tier, label: TIERS[tier].label, scale, motion };
    },
    /**
     * Streaming pressure, folded into the same demotion counter `measure` uses.
     *
     * Frame time tells you the scene is too heavy *now*; a backlog tells you it
     * is about to be, because every deferred sector becomes a hitch when it is
     * finally generated. Two units of pressure per call means a sustained
     * backlog reaches `patience` roughly half as fast as sustained jank, which
     * is the right order: never demote a device for one slow frame, do demote it
     * for a ring it cannot keep resident.
     *
     * @param {{deferred?: number, queued?: number, budget?: number}} [pressure]
     */
    observeStream({ deferred = 0, queued = 0, budget = 4 } = {}) {
      const crowded = deferred > budget * 2 || queued > budget * 4;
      stream = crowded ? stream + 2 : Math.max(0, stream - 1);
      return { deferred, queued, crowded, pressure: stream };
    },
    reset() {
      over = 0;
      stream = 0;
      good = 0;
      samples = 0;
      extra = 0;
      scale = initialScale ?? tierPreset(engine.tier).scale;
    },
  };
}

/**
 * A ready facade: the engine, the tier this device was judged at, and a
 * governor watching it. `dispose()` is the one call a surface has to make on
 * unmount, and it really does drop the world.
 */
export async function createAvante({ tier, seed, govern = true } = {}) {
  const chosen = TIERS[tier] ? tier : detectTier();
  const engine = await createEngine({ tier: chosen, seed });
  const governor = govern ? createGovernor(engine) : null;

  return {
    ...engine,
    detectedTier: chosen,
    governor,
    /**
     * The preset to draw with this frame. Reduced motion keeps the tier's
     * resolution and distance but drops the effects that move.
     */
    quality() {
      const preset = engine.quality();
      if (governor && governor.motion === "reduced") {
        return { ...preset, shadows: false, bloom: false };
      }
      return preset;
    },
    /**
     * Hand a frame to the governor: its duration, and optionally the streaming
     * backlog that produced it. One call so a surface cannot feed frame time and
     * forget the backlog — the two are the same decision.
     */
    pace(frameMs, { stream } = {}) {
      if (!governor) return null;
      if (stream) governor.observeStream(stream);
      return governor.measure(frameMs);
    },
    /** The resolution scale the governor has settled on, 0.35..1. */
    resolution() {
      return governor ? governor.scale : 1;
    },
    dispose() {
      governor?.reset();
      engine.dispose();
    },
  };
}
