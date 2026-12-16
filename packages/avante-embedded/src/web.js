/* ---------------------------------------------------------------------------
   web — the web-development half of the runtime, as its own entry point.

   Importing `@avante/web` must be cheap: a server component that only wants a
   reactive store should not drag the WASM loader, the worker pool or the media
   maths into a Next.js server bundle. The pieces here are the ones a page,
   portal or dashboard needs on its own:

     - a selector subscription, so a component wakes for its own key only
     - a dirty-region set, so a redraw covers what changed and not the page
     - an idle callback with a timer fallback, for work that must not block
     - a server guard, so nothing reaches for `window` during SSR

   No native symbols, no timers started at import time, no `window` read at
   module scope: this file runs unchanged in Node, in an edge worker and in a
   browser.
   --------------------------------------------------------------------------- */

/** True where there is no DOM to touch — a server render, an edge worker. */
export function isServer(scope = globalThis) {
  return !scope || typeof scope.document === "undefined";
}

/**
 * Subscribe to one derived value. The store's own `subscribe` fires on every
 * change with the changed keys; a selector turns that into "this component's
 * value changed", which is what keeps a dashboard idle instead of re-rendering
 * the tree on an unrelated key.
 *
 * The listener is called once with the current value at subscribe time, so a
 * caller never has to render twice to get its first paint.
 */
export function createSelector(store, select, options = {}) {
  if (!store || typeof store.subscribe !== "function") {
    throw new TypeError("createSelector needs a store with subscribe()");
  }
  if (typeof select !== "function") {
    throw new TypeError("createSelector needs a select function");
  }
  const equal = typeof options.equal === "function" ? options.equal : Object.is;
  let current = select(store.snapshot ? store.snapshot() : {});

  const subscribe = (listener) => {
    if (typeof listener !== "function") throw new TypeError("createSelector needs a listener");
    listener(current);
    return store.subscribe((_state, changed) => {
      // A selector that names its keys can skip the work when none of them
      // changed; one that does not is evaluated and compared instead.
      if (Array.isArray(options.keys) && Array.isArray(changed) && changed.length) {
        const touched = options.keys.some((key) => changed.includes(key));
        if (!touched) return;
      }
      const next = select(store.snapshot ? store.snapshot() : {});
      if (equal(next, current)) return;
      current = next;
      listener(current);
    });
  };

  return {
    get value() {
      return current;
    },
    subscribe,
    /** Re-read without a change, for a surface resuming after a hidden tab. */
    refresh() {
      current = select(store.snapshot ? store.snapshot() : {});
      return current;
    },
  };
}

/**
 * The set of regions a frame has to repaint. Marking is idempotent, draining is
 * ordered by first mark, so two writes to the same panel cost one redraw and a
 * snapshot is reproducible.
 */
export function createDirtyRegions() {
  const pending = new Set();
  return {
    get size() {
      return pending.size;
    },
    mark(region) {
      if (region === undefined || region === null) throw new TypeError("a region needs a name");
      pending.add(region);
      return pending.size;
    },
    has(region) {
      return pending.has(region);
    },
    /** Take everything marked so far, in mark order, and clear it. */
    drain() {
      if (pending.size === 0) return [];
      const regions = [...pending];
      pending.clear();
      return regions;
    },
    clear() {
      pending.clear();
    },
  };
}

/**
 * Run work when the browser is between frames. `requestIdleCallback` is not in
 * Safari until recently and not in Node at all, so the fallback is a timeout —
 * late is fine here, blocked is not.
 */
export function onIdle(callback, options = {}) {
  if (typeof callback !== "function") throw new TypeError("onIdle needs a callback");
  const scope = options.scope || globalThis;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : 200;

  if (scope && typeof scope.requestIdleCallback === "function") {
    const handle = scope.requestIdleCallback(callback, { timeout });
    return () => scope.cancelIdleCallback?.(handle);
  }
  const handle = setTimeout(() => callback({ timeRemaining: () => 0, didTimeout: true }), 1);
  return () => clearTimeout(handle);
}

/**
 * A polite write budget for a page that streams: at most `perFrame` writes per
 * frame, with a caller-provided clock so the test does not depend on wall time.
 */
export function createWriteBudget(options = {}) {
  const perFrame = Number.isFinite(options.perFrame) ? options.perFrame : 1;
  const gapMs = Number.isFinite(options.gapMs) ? options.gapMs : 16;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  let last = -Infinity;
  let used = 0;

  return {
    /** Whether a write may go out now. Consumes the budget when it may. */
    take() {
      const at = now();
      if (at - last >= gapMs) {
        last = at;
        used = 0;
      }
      if (used >= perFrame) return false;
      used += 1;
      return true;
    },
    get used() {
      return used;
    },
  };
}
