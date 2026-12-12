/* ---------------------------------------------------------------------------
   @avante/core — reactive state, manifest validation and the tick scheduler.

   The browser mirror of what the Rust core does for a native host: a store that
   only tells its subscribers what actually changed, a validated `.avante.json`
   manifest, and a scheduler with two honest modes.

   Active mode is the game/3D loop: a frame, a delta, a tick. Idle mode is the
   one that matters for a reader page or a desktop panel — the loop still exists
   but `onTick` only runs when `markDirty()` said something changed, so a page
   nobody is touching costs no CPU.
   --------------------------------------------------------------------------- */

/** The six roots every Avante scene has, matching `avante_engine::Root`. */
export const ROOTS = [
  "Workspace",
  "Players",
  "Lighting",
  "ReplicatedStorage",
  "ServerScriptService",
  "StarterGui",
];

/**
 * A shallow reactive store. `set` merges one level and reports exactly the keys
 * that changed, which is what a dirty-rect renderer wants and what a React
 * `useSyncExternalStore` consumer can compare against.
 */
export function createStore(initial = {}) {
  let state = { ...initial };
  const listeners = new Set();

  return {
    get() {
      return state;
    },
    /** @returns {string[]} the keys that changed */
    set(patch) {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (!next || typeof next !== "object") return [];
      const changed = [];
      for (const key of Object.keys(next)) {
        if (!Object.is(state[key], next[key])) changed.push(key);
      }
      if (changed.length === 0) return [];
      state = { ...state, ...next };
      for (const listener of [...listeners]) listener(state, changed);
      return changed;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot() {
      return Object.freeze({ ...state });
    },
  };
}

const numberIn = (value, lo, hi) =>
  typeof value === "number" && Number.isFinite(value) && value >= lo && value <= hi;

/**
 * Validate an `.avante.json` app or game manifest without a schema library, so
 * the SDK keeps its zero-dependency promise. Returns every problem rather than
 * the first, because a manifest is usually edited by hand.
 */
export function validateManifest(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: ["manifest must be an object"], manifest: null };
  }

  if (typeof input.format !== "string" || !input.format.startsWith("avante.")) {
    errors.push('format must start with "avante." (e.g. "avante.game")');
  }
  if (!Number.isInteger(input.version) || input.version < 1) {
    errors.push("version must be an integer >= 1");
  }
  if (input.fixed !== undefined && !numberIn(input.fixed, 1 / 1000, 1 / 30)) {
    errors.push("fixed must be a step between 1/1000 s and 1/30 s");
  }
  if (input.quality !== undefined && !["ultra", "high", "performance", "potato", "psx"].includes(input.quality)) {
    errors.push("quality must be one of ultra, high, performance, potato, psx");
  }
  if (input.roots !== undefined) {
    if (!Array.isArray(input.roots) || input.roots.length === 0) {
      errors.push("roots must be a non-empty array");
    } else {
      for (const root of input.roots) {
        if (!ROOTS.includes(root)) errors.push(`unknown root "${root}"`);
      }
    }
  }
  for (const key of ["targets", "boxes"]) {
    const list = input[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      errors.push(`${key} must be an array`);
      continue;
    }
    list.forEach((entry, index) => {
      const numbers = key === "targets" ? ["x", "y", "z", "r"] : ["minX", "minY", "minZ", "maxX", "maxY", "maxZ"];
      if (!entry || typeof entry !== "object") {
        errors.push(`${key}[${index}] must be an object`);
        return;
      }
      for (const field of numbers) {
        if (!numberIn(entry[field], -1e6, 1e6)) errors.push(`${key}[${index}].${field} must be a finite number`);
      }
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    manifest: errors.length
      ? null
      : {
          format: input.format,
          version: input.version,
          fixed: input.fixed ?? 1 / 120,
          quality: input.quality ?? "high",
          roots: input.roots ?? [...ROOTS],
          targets: input.targets ?? [],
          boxes: input.boxes ?? [],
        },
  };
}

/**
 * Whether this device asked for less movement. Guarded so the SDK still loads
 * on a build machine and in Node.
 */
export function prefersReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Stop ticking while the tab is hidden and pick the work back up when it is
 * shown. A hidden page that keeps a frame loop alive is the most common way a
 * canvas app drains a battery; `markDirty()` on return means the first visible
 * frame is correct rather than stale.
 *
 * `pagehide`/`pageshow` cover a navigation away and a back-forward cache
 * restore, and `freeze`/`resume` are the Page Lifecycle events a mobile browser
 * fires before it discards a backgrounded tab. `onResume` runs after the loop
 * restarts, so a surface can re-fetch rather than repaint stale data.
 */
export function bindVisibility(scheduler, target, { onResume } = {}) {
  const doc = target || (typeof document !== "undefined" ? document : null);
  if (!doc || typeof doc.addEventListener !== "function") {
    return () => {};
  }

  const bound = [];
  const listen = (name, handler) => {
    doc.addEventListener(name, handler);
    bound.push([name, handler]);
  };

  const onHidden = () => scheduler.stop();
  const onVisible = () => {
    scheduler.start();
    scheduler.markDirty();
    if (typeof onResume === "function") onResume();
  };

  listen("visibilitychange", () => (doc.visibilityState === "hidden" ? onHidden() : onVisible()));
  listen("pagehide", onHidden);
  listen("pageshow", onVisible);
  listen("freeze", onHidden);
  listen("resume", onVisible);

  return () => {
    for (const [name, handler] of bound) doc.removeEventListener(name, handler);
    bound.length = 0;
  };
}

const defaultClock = () =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const defaultFrame =
  typeof requestAnimationFrame === "function"
    ? (callback) => requestAnimationFrame(callback)
    : (callback) => setTimeout(() => callback(defaultClock()), 16);

const defaultCancel =
  typeof cancelAnimationFrame === "function" ? (id) => cancelAnimationFrame(id) : (id) => clearTimeout(id);

/**
 * The tick scheduler. `active` runs every frame; `idle` runs only on demand.
 *
 * ```js
 * const scheduler = createScheduler({ mode: "idle" });
 * scheduler.start((dt) => draw(dt));
 * scheduler.markDirty(); // the only thing that draws in idle mode
 * ```
 */
export function createScheduler({
  mode = "active",
  hz = 120,
  now = defaultClock,
  frame = defaultFrame,
  cancel = defaultCancel,
  respectMotion = true,
  onIdle,
  onActive,
} = {}) {
  if (mode !== "active" && mode !== "idle") throw new Error(`unknown scheduler mode "${mode}"`);

  const step = 1 / Math.max(1, hz);
  // Reduced motion means "do not animate": an active loop becomes on-demand,
  // and the caller's first `markDirty()` still paints the real frame.
  const settled = respectMotion && mode === "active" && prefersReducedMotion() ? "idle" : mode;
  let current = settled;
  let running = false;
  let handle = null;
  let previous = 0;
  let dirty = true;
  let ticks = 0;
  let skipped = 0;
  let frameMs = 0;

  function loop(time) {
    if (!running) return;
    const stamped = Number.isFinite(time) ? time : now();
    const delta = previous ? Math.min((stamped - previous) / 1000, 0.1) : 0;
    previous = stamped;

    const run = current === "active" || dirty;
    if (run) {
      dirty = false;
      ticks += 1;
      const started = now();
      onTick(delta, { mode: current, ticks, frameMs });
      frameMs = now() - started;
    } else {
      skipped += 1;
    }
    handle = frame(loop);
  }

  let onTick = () => {};

  return {
    /** Begin ticking. Calling twice is a no-op rather than two loops. */
    start(callback) {
      if (typeof callback === "function") onTick = callback;
      if (running) return this;
      running = true;
      previous = 0;
      dirty = true;
      handle = frame(loop);
      return this;
    },
    stop() {
      running = false;
      if (handle !== null) cancel(handle);
      handle = null;
      return this;
    },
    /** Ask for exactly one tick in idle mode. Harmless in active mode. */
    markDirty() {
      dirty = true;
      return this;
    },
    setMode(next) {
      if (next !== "active" && next !== "idle") return current;
      if (next !== current) {
        current = next;
        // A surface binds these to what it does differently per mode: a
        // reader page starts a caret blink when idle and stops it when the
        // canvas takes over. Hooks fire on transitions only, never on a no-op.
        const info = { ticks, skipped };
        if (next === "idle") onIdle?.(info);
        else onActive?.(info);
      }
      return current;
    },
    get mode() {
      return current;
    },
    get running() {
      return running;
    },
    get step() {
      return step;
    },
    stats() {
      return { mode: current, ticks, skipped, frameMs: Number(frameMs.toFixed(3)), running };
    },
  };
}
