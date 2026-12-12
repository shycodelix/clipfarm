/* ---------------------------------------------------------------------------
   ui-rune — the Rune-shaped layer a surface can use, without Rune's crates.

   `anomalyco/rune` (MIT) is a 27-crate Rust workspace that pins its own
   toolchain and expects `dev` revs; it cannot be vendored into this repo's
   `--locked` wasm build without changing what this package is. What a surface
   actually asks Rune for is smaller, and it is here:

     - springs, with Rune's preset *shape* (stiffness/damping, not durations)
     - a neutral theme token set, the fields `rune-kit`'s `Kit::neutral` carries
     - a focus/escape stack, so overlays unwind in the order they opened
     - a motion preference that the same call sites can honour

   Everything is dependency-free and SSR-safe: nothing here reads `window` at
   import time or in a constructor, because these modules are imported by server
   components during a Next.js build as well as by the browser.

   See docs/RUNE.md for the upstream pin and the licence notice.
   --------------------------------------------------------------------------- */

/** Rune's motion presets, as the spring parameters they stand for. */
export const SPRINGS = Object.freeze({
  /** Menus, toggles, anything the finger expects to arrive immediately. */
  SNAPPY: Object.freeze({ stiffness: 420, damping: 34, mass: 1 }),
  /** Panels and sheets: fast, but you can see it move. */
  SMOOTH: Object.freeze({ stiffness: 220, damping: 28, mass: 1 }),
  /** Camera and scroll-snap motion, where overshoot reads as weight. */
  GENTLE: Object.freeze({ stiffness: 140, damping: 22, mass: 1 }),
});

/**
 * The semantic tokens `rune-kit` components read, in the shape a DOM/CSS
 * fallback can use directly. Values match the SDK's UI tokens so a Rune surface
 * and a plain DOM surface cannot drift apart by palette.
 */
export const TOKENS = Object.freeze({
  bg: "#0b0d10",
  panel: "#14171c",
  raised: "#1c2027",
  text: "#e8ecf1",
  muted: "#9aa4b2",
  accent: "#4cc2ff",
  warning: "#ffb020",
  controlOff: "#2a3038",
  radii: Object.freeze({ control: 11, panel: 16, pill: 999 }),
  space: Object.freeze([0, 4, 8, 12, 16, 24, 32]),
  type: Object.freeze({ title: 22, body: 15, caption: 12 }),
});

/**
 * Colourway capsules.
 *
 * A surface's identity is carried by three accent channels rather than one:
 * `accent[0]` is structural (links, rules, focus, selection, the dominant logo
 * shape), `accent[1]` the counter-shape and `accent[2]` the third channel of a
 * tricolour lockup. Each capsule carries its dark-ground steps and the
 * paper-legible steps a light surface must use instead — a neon that reads at
 * 13:1 on near black falls under 4.5:1 on paper, so handing a surface one set
 * and hoping is how a light theme ends up with unreadable accents.
 *
 * The Avante Esports site is the reference consumer: `[data-colorway]` on
 * `<html>` and these same values in `src/lib/colorway.ts` and `globals.css`.
 * Nothing here reads the DOM, so a server component can import it.
 */
export const COLORWAYS = Object.freeze({
  core: Object.freeze({
    id: "core",
    label: "01 // Core Tricolour",
    accent: Object.freeze(["#ff2e55", "#00f0b5", "#ffb800"]),
    paper: Object.freeze(["#c01036", "#006a50", "#7a5200"]),
  }),
  "volt-cobalt": Object.freeze({
    id: "volt-cobalt",
    label: "02 // Two-Tone Volt & Cobalt",
    accent: Object.freeze(["#ffb800", "#4d8dff", "#ffb800"]),
    paper: Object.freeze(["#7a5200", "#1f4fd8", "#7a5200"]),
  }),
  "sunset-mint": Object.freeze({
    id: "sunset-mint",
    label: "03 // Sunset Coral & Mint",
    accent: Object.freeze(["#ff7a45", "#00f0b5", "#ff7a45"]),
    paper: Object.freeze(["#9d3b16", "#006a50", "#9d3b16"]),
  }),
  "carbon-lime": Object.freeze({
    id: "carbon-lime",
    label: "04 // Carbon & Acid Lime",
    accent: Object.freeze(["#f1ede3", "#c6f24e", "#c6f24e"]),
    paper: Object.freeze(["#2a2f33", "#4a6b00", "#4a6b00"]),
  }),
});

/** The capsule a surface renders when nothing has been chosen. */
export const DEFAULT_COLORWAY = "core";

/**
 * The capsule ids in switcher order, as a frozen list. The reference consumer
 * validates a stored capsule against this list before it touches
 * `<html data-colorway>`; mirroring the record's keys is safer than a hand-kept
 * array, which is exactly the second list that drifts.
 */
export const COLORWAY_IDS = Object.freeze(Object.keys(COLORWAYS));

/**
 * Resolve a stored capsule id to its record. An unknown, missing or tampered id
 * resolves to the default: a surface never renders with tokens that do not
 * exist, which is how a persisted preference from an older build breaks a page.
 */
export function resolveColorway(id) {
  return COLORWAYS[id] ?? COLORWAYS[DEFAULT_COLORWAY];
}

/**
 * One implicit-Euler step of a spring, the same integrator Rune uses: stable at
 * a fixed step regardless of how stiff the spring is, where an explicit step
 * explodes as soon as `dt` is a slow frame.
 *
 * Returns the next `{ value, velocity }`; it does not allocate a closure, so a
 * caller stepping 200 elements a frame stays allocation-free.
 */
export function springStep(state, target, spec, dt) {
  const { stiffness, damping, mass } = { ...SPRINGS.SNAPPY, ...spec };
  const step = Math.min(Math.max(dt, 0), 1 / 15);
  const acceleration = (stiffness * (target - state.value) - damping * state.velocity) / mass;
  const velocity = state.velocity + acceleration * step;
  return { value: state.value + velocity * step, velocity };
}

/**
 * A spring a component can own. `settle` is the distance under which the value
 * snaps to the target — a spring that never quite arrives repaints forever.
 */
export function createSpring(options = {}) {
  const spec = { ...SPRINGS.SNAPPY, ...(options.preset ? SPRINGS[options.preset] || {} : {}), ...options };
  const target0 = Number.isFinite(options.value) ? options.value : 0;
  let state = { value: target0, velocity: 0 };
  let target = target0;
  const settle = Number.isFinite(options.settle) ? options.settle : 0.001;
  const velocityEpsilon = Number.isFinite(options.velocityEpsilon) ? options.velocityEpsilon : 0.001;

  return {
    get value() {
      return state.value;
    },
    get velocity() {
      return state.velocity;
    },
    get target() {
      return target;
    },
    get settled() {
      return Math.abs(target - state.value) <= settle && Math.abs(state.velocity) <= velocityEpsilon;
    },
    /** Jump with no motion: a first paint, or a reduced-motion preference. */
    snap(value) {
      target = value;
      state = { value, velocity: 0 };
      return state.value;
    },
    set(value) {
      target = value;
      return target;
    },
    step(dt) {
      state = springStep(state, target, spec, dt);
      if (Math.abs(target - state.value) <= settle && Math.abs(state.velocity) <= velocityEpsilon) {
        state = { value: target, velocity: 0 };
      }
      return state.value;
    },
  };
}

/** The spring a motion preference calls for: reduced motion has no travel. */
export function springFor(motion, preset) {
  const spring = createSpring({ preset, value: 0 });
  if (motion !== "reduced") return spring;
  // Getters, not a spread: a spread would freeze `value` at construction and a
  // reduced-motion surface would animate from a stale number.
  return {
    get value() {
      return spring.value;
    },
    get settled() {
      return true;
    },
    set: (value) => spring.snap(value),
    step: () => spring.value,
  };
}

/**
 * An overlay stack with the two rules every settings sheet gets wrong: Escape
 * closes the topmost thing that opened last, and closing it puts focus back
 * where it came from rather than at the document body.
 *
 * `scope` is only touched through `activeElement`/`focus` when present, so this
 * runs headless (the smoke test drives it with no DOM at all).
 */
export function createFocusStack(options = {}) {
  const layers = [];
  const onChange = typeof options.onChange === "function" ? options.onChange : null;
  const scope = options.scope || null;
  let restore = null;

  const announce = () => {
    if (onChange) onChange({ depth: layers.length, top: layers.length ? layers[layers.length - 1].id : null });
  };

  return {
    get depth() {
      return layers.length;
    },
    get top() {
      return layers.length ? layers[layers.length - 1].id : null;
    },
    /** Open a layer. Returns the handle its owner closes with. */
    push(id, layer = {}) {
      const active = scope && typeof scope.activeElement !== "undefined" ? scope.activeElement : null;
      if (restore === null && active) restore = active;
      layers.push({ id, ...layer });
      announce();
      if (scope && typeof layer.focus === "object" && layer.focus && typeof layer.focus.focus === "function") {
        layer.focus.focus();
      }
      return id;
    },
    /** Close the topmost layer — or a named one, however deep. */
    pop(id) {
      const index = id === undefined ? layers.length - 1 : layers.findIndex((layer) => layer.id === id);
      if (index < 0 || index >= layers.length) return false;
      const [closed] = layers.splice(index, 1);
      if (index === layers.length && restore && typeof restore.focus === "function") {
        restore.focus();
        restore = null;
      }
      announce();
      return closed.id;
    },
    /**
     * Feed a key event. Escape pops the top layer and reports that it was
     * handled, so the caller does not also close something behind it.
     */
    handle(event) {
      if (!event || event.key !== "Escape" || layers.length === 0) return false;
      if (event.defaultPrevented) return false;
      this.pop();
      return true;
    },
    clear() {
      layers.length = 0;
      restore = null;
      announce();
    },
  };
}

/** Whether a caller should be allowed to animate, from an explicit preference. */
export function resolveMotion(prefersReduced) {
  return prefersReduced ? "reduced" : "full";
}
