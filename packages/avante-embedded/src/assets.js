/* ---------------------------------------------------------------------------
   Avante Engine — the free asset pool.

   Procedural worlds are cheap to draw and expensive to dress: a sector plan is
   a few hundred bytes, but the CC0 kit behind it is tens of megabytes. This
   file is the boundary between the two. It takes a validated catalogue of
   open-licensed assets, loads each *digest* once no matter how many sectors or
   instances point at it, schedules the fetches by priority inside a per-frame
   budget, and falls back to a procedural stand-in when a pack is missing or the
   network is gone.

   Nothing here is browser-specific: `load` is injected, so the pool runs in a
   Worker, in Node under test, or against a service worker cache.
   --------------------------------------------------------------------------- */

export const CATALOG_FORMAT = "avante.assets";
export const CATALOG_VERSION = 1;

/** Only licences that let a game ship the bytes without a lawyer. */
export const LICENSES = ["CC0-1.0", "CC-BY-4.0", "MIT", "Apache-2.0"];
export const KINDS = ["model", "texture", "audio"];

const DIGEST = /^[0-9a-f]{64}$/;
const ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/**
 * Check a catalogue before anything loads from it. Returns every problem it
 * finds rather than the first: a broken pack is edited once, not once per run.
 *
 * @param {unknown} input parsed JSON
 * @returns {{ok: boolean, errors: string[], catalog: object|null, byId: Map<string, object>}}
 */
export function validateCatalog(input) {
  const errors = [];
  const byId = new Map();

  if (!input || typeof input !== "object") {
    return { ok: false, errors: ["catalogue is not an object"], catalog: null, byId };
  }

  if (input.format !== CATALOG_FORMAT) errors.push(`format is ${JSON.stringify(input.format)}, expected ${CATALOG_FORMAT}`);
  if (input.version !== CATALOG_VERSION) errors.push(`version is ${JSON.stringify(input.version)}, expected ${CATALOG_VERSION}`);
  if (!LICENSES.includes(input.license)) {
    errors.push(`license ${JSON.stringify(input.license)} is not one of ${LICENSES.join(", ")}`);
  }
  if (!Array.isArray(input.entries) || input.entries.length === 0) {
    errors.push("entries must be a non-empty array");
    return { ok: false, errors, catalog: null, byId };
  }

  // CC-BY without an attribution line is a licence violation, not a style
  // problem: the bytes may ship, the credit may not be omitted.
  const needsCredit = input.license === "CC-BY-4.0";

  input.entries.forEach((entry, index) => {
    const where = `entries[${index}]`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${where} is not an object`);
      return;
    }
    if (typeof entry.id !== "string" || !ID.test(entry.id)) {
      errors.push(`${where}.id is not a dotted lowercase id`);
    } else if (byId.has(entry.id)) {
      errors.push(`${where}.id ${entry.id} is a duplicate`);
    }
    if (typeof entry.url !== "string" || !(entry.url.startsWith("https://") || entry.url.startsWith("/"))) {
      errors.push(`${where}.url must be https or a root-relative path`);
    }
    if (!KINDS.includes(entry.kind)) errors.push(`${where}.kind is ${JSON.stringify(entry.kind)}`);
    if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) errors.push(`${where}.bytes must be a positive integer`);
    if (typeof entry.digest !== "string" || !DIGEST.test(entry.digest)) {
      errors.push(`${where}.digest must be a lowercase sha256 hex digest`);
    }
    if (entry.tags !== undefined && (!Array.isArray(entry.tags) || entry.tags.some((tag) => typeof tag !== "string"))) {
      errors.push(`${where}.tags must be an array of strings`);
    }
    if (entry.attribution !== undefined && typeof entry.attribution !== "string") {
      errors.push(`${where}.attribution must be a string`);
    }
    if (needsCredit && (typeof entry.attribution !== "string" || entry.attribution.trim() === "")) {
      errors.push(`${where}.attribution is required under CC-BY-4.0`);
    }
    if (typeof entry.id === "string" && !byId.has(entry.id)) byId.set(entry.id, entry);
  });

  return { ok: errors.length === 0, errors, catalog: errors.length === 0 ? input : null, byId };
}

/**
 * The stand-in a missing pack gets: a descriptor the procedural generator can
 * fill. It carries the catalogue intent (kind, tags) so a caller can tint or
 * size it without knowing which asset failed.
 */
export function proceduralFallback(entry) {
  return {
    id: entry.id,
    kind: entry.kind,
    tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
    procedural: true,
    bytes: 0,
  };
}

/**
 * A deduplicating, budgeted loader.
 *
 * ```js
 * const pool = createAssetPool({
 *   load: (entry, signal) => fetch(entry.url, { signal }).then((r) => r.arrayBuffer()),
 *   budget: { perFrame: 3, bytesPerFrame: 6_000_000 },
 * });
 * pool.use(validateCatalog(json));
 * const handle = pool.request("flora.conifer");
 * pool.pump();
 * const asset = await handle.promise;
 * ```
 *
 * Requests are keyed by **digest**, not id: two catalogue entries that point at
 * the same bytes share one fetch, one decode and one cache slot. That is the
 * whole reason a 40-asset biome can dress nine hundred instances for the cost
 * of forty downloads.
 *
 * @param {object} options
 * @param {(entry: object, signal: AbortSignal) => Promise<unknown>} options.load
 * @param {{perFrame?: number, bytesPerFrame?: number, maxConcurrent?: number}} [options.budget]
 * @param {number} [options.cacheBudgetBytes] cached bytes before idle entries go
 * @param {() => number} [options.now]
 */
export function createAssetPool(options = {}) {
  const load = options.load;
  if (typeof load !== "function") throw new TypeError("createAssetPool needs a load(entry, signal) function");

  const budget = {
    perFrame: Number.isInteger(options.budget?.perFrame) ? options.budget.perFrame : 2,
    bytesPerFrame: Number.isFinite(options.budget?.bytesPerFrame) ? options.budget.bytesPerFrame : 8_000_000,
    maxConcurrent: Number.isInteger(options.budget?.maxConcurrent) ? options.budget.maxConcurrent : 4,
  };
  const cacheBudgetBytes = Number.isFinite(options.cacheBudgetBytes) ? options.cacheBudgetBytes : 64_000_000;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  // A bounded ring of load durations: enough for a p95 a HUD can believe, small
  // enough that a ten-hour session cannot grow it.
  const LATENCIES = 128;
  const latencies = new Float64Array(LATENCIES);
  let latencyCount = 0;
  let latencyCursor = 0;

  /** @type {Map<string, object>} id -> entry */
  const entries = new Map();
  /** @type {Map<string, {promise: Promise<unknown>, value: unknown, refs: number, bytes: number, settled: boolean, failed: boolean}>} */
  const slots = new Map();
  /** @type {Array<{id: string, priority: number, sequence: number, entry: object, resolve: Function, reject: Function, controller: AbortController, started: boolean, cancelled: boolean}>} */
  let queue = [];
  let sequence = 0;
  let inflight = 0;
  let hits = 0;
  let misses = 0;
  let deduped = 0;
  let failures = 0;
  let cancelled = 0;
  let catalogueLicense = null;

  const totalCachedBytes = () => {
    let total = 0;
    for (const slot of slots.values()) if (slot.settled && !slot.failed) total += slot.bytes;
    return total;
  };

  const record = (startedAt) => {
    latencies[latencyCursor] = Math.max(0, now() - startedAt);
    latencyCursor = (latencyCursor + 1) % LATENCIES;
    latencyCount = Math.min(LATENCIES, latencyCount + 1);
  };

  const settle = (ticket, value) => {
    const slot = slots.get(ticket.entry.digest);
    if (slot) {
      slot.value = value;
      slot.settled = true;
      slot.bytes = Number(ticket.entry.bytes) || 0;
    }
    inflight = Math.max(0, inflight - 1);
    record(ticket.startedAt);
    ticket.resolve(value);
  };

  const fail = (ticket, error) => {
    const slot = slots.get(ticket.entry.digest);
    if (slot) {
      slot.failed = true;
      slot.settled = true;
    }
    inflight = Math.max(0, inflight - 1);
    failures += 1;
    ticket.reject(error);
  };

  const start = async (ticket) => {
    ticket.started = true;
    ticket.startedAt = now();
    inflight += 1;
    try {
      const value = await load(ticket.entry, ticket.controller.signal);
      settle(ticket, value);
    } catch (error) {
      if (ticket.cancelled) {
        // A cancelled load is not a failure, but its promise still has to
        // settle: every requester of this digest is holding the same one.
        inflight = Math.max(0, inflight - 1);
        slots.delete(ticket.entry.digest);
        ticket.reject(Object.assign(new Error(`asset ${ticket.id} cancelled`), { name: "AbortError", cause: error }));
        return;
      }
      if (options.fallback === false) {
        fail(ticket, error);
        return;
      }
      settle(ticket, proceduralFallback(ticket.entry));
    }
  };

  const pool = {
    /** Register a validated catalogue. Replaces the previous one. */
    use(validation) {
      if (!validation?.ok) throw new Error(`catalogue is invalid: ${(validation?.errors ?? ["unknown"]).join("; ")}`);
      entries.clear();
      catalogueLicense = validation.catalog?.license ?? null;
      for (const [id, entry] of validation.byId) entries.set(id, entry);
      return entries.size;
    },

    /** The entry a catalogue id resolves to, or `null`. */
    entry(id) {
      return entries.get(id) ?? null;
    },

    /**
     * Ask for an asset. Resolves once `pump()` has started and finished it.
     * Requesting an asset that is already cached (or in flight) returns the same
     * promise and counts the reuse.
     *
     * @param {string} id
     * @param {{priority?: number}} [requestOptions]
     */
    request(id, requestOptions = {}) {
      const entry = entries.get(id);
      if (!entry) {
        return {
          id,
          entry: null,
          cancel: () => false,
          promise: Promise.reject(new Error(`unknown asset ${id}`)),
        };
      }

      const existing = slots.get(entry.digest);
      if (existing) {
        existing.refs += 1;
        if (existing.settled) hits += 1;
        else deduped += 1;
        return {
          id,
          entry,
          cancel: () => {
            existing.refs = Math.max(0, existing.refs - 1);
            return false;
          },
          promise: existing.promise,
        };
      }

      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // A rejection the caller ignores must not become an unhandled rejection in
      // a frame loop that has already moved on.
      promise.catch(() => {});

      const ticket = {
        id,
        entry,
        priority: Number(requestOptions.priority) || 0,
        sequence: (sequence += 1),
        resolve,
        reject,
        controller: new AbortController(),
        started: false,
        cancelled: false,
        promise,
      };

      misses += 1;
      slots.set(entry.digest, { promise, value: null, refs: 1, bytes: 0, settled: false, failed: false });
      queue.push(ticket);
      queue.sort((a, b) => (b.priority - a.priority) || (a.sequence - b.sequence));

      return {
        id,
        entry,
        promise,
        cancel: () => {
          const index = queue.indexOf(ticket);
          if (index >= 0) {
            queue.splice(index, 1);
            ticket.cancelled = true;
            cancelled += 1;
            const slot = slots.get(entry.digest);
            if (slot) slots.delete(entry.digest);
            ticket.reject(Object.assign(new Error(`asset ${id} cancelled`), { name: "AbortError" }));
            return true;
          }
          if (ticket.started) {
            ticket.cancelled = true;
            cancelled += 1;
            ticket.controller.abort();
            return true;
          }
          return false;
        },
      };
    },

    /**
     * Start queued loads, highest priority first, until this frame's item, byte
     * or wall-clock budget is spent or the concurrency cap is reached. Call once
     * per frame: it is the frame-time governor for downloads.
     *
     * `deadlineMs` is the third budget and the one a slow decoder needs: item
     * and byte counts say nothing about a 40 ms re-upload, but the clock does.
     * At least one item always starts, so a zero-length frame still progresses.
     *
     * @param {{items?: number, bytes?: number, deadlineMs?: number}} [frame]
     * @returns {{started: number, bytes: number, queued: number, elapsedMs: number}}
     */
    pump(frame = {}) {
      const items = Number.isFinite(frame.items) ? Math.max(0, frame.items) : budget.perFrame;
      const bytes = Number.isFinite(frame.bytes) ? Math.max(0, frame.bytes) : budget.bytesPerFrame;
      const deadline = Number.isFinite(frame.deadlineMs) ? Math.max(0, frame.deadlineMs) : Infinity;
      const began = now();
      let started = 0;
      let planned = 0;

      while (queue.length && started < items && inflight < budget.maxConcurrent) {
        // The clock is checked before the second item, never the first: a frame
        // that loads nothing never makes progress.
        if (started > 0 && now() - began >= deadline) break;
        const ticket = queue[0];
        const cost = Number(ticket.entry.bytes) || 0;
        if (started > 0 && planned + cost > bytes) break;
        queue.shift();
        planned += cost;
        started += 1;
        void start(ticket);
      }

      return { started, bytes: planned, queued: queue.length, elapsedMs: now() - began };
    },

    /** Drop one reference. An idle slot is evicted only when the cache is over budget. */
    release(id) {
      const entry = entries.get(id);
      if (!entry) return false;
      const slot = slots.get(entry.digest);
      if (!slot) return false;
      slot.refs = Math.max(0, slot.refs - 1);
      if (slot.refs > 0 || !slot.settled) return false;
      if (totalCachedBytes() <= cacheBudgetBytes) return false;
      slots.delete(entry.digest);
      return true;
    },

    /** Resolve a slot directly, for a caller that already has the bytes. */
    seed(id, value) {
      const entry = entries.get(id);
      if (!entry) return false;
      const slot = slots.get(entry.digest);
      slots.set(entry.digest, {
        promise: Promise.resolve(value),
        value,
        refs: slot?.refs ?? 1,
        bytes: Number(entry.bytes) || 0,
        settled: true,
        failed: false,
      });
      flushQueued(entry.digest, value);
      return true;
    },

    /**
     * The credits, ready to render: a heading and one line per settled asset.
     * A screen that shows this cannot accidentally drop the licence, which is
     * the part a lawyer notices.
     */
    creditsBlock({ heading = "Asset credits" } = {}) {
      return {
        heading,
        // The source URL is part of the line: a credit a reader cannot follow
        // back to the kit is a credit that cannot be honoured.
        lines: this.credits().map(
          (credit) =>
            `${credit.id} — ${credit.attribution} (${credit.license ?? "see catalogue"})` +
            (credit.url ? ` — ${credit.url}` : ""),
        ),
      };
    },

    stats() {
      const sorted = Array.from(latencies.subarray(0, latencyCount)).sort((a, b) => a - b);
      const percentile = (share) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] : 0);
      return {
        queued: queue.length,
        inflight,
        entries: entries.size,
        cached: [...slots.values()].filter((slot) => slot.settled && !slot.failed).length,
        failed: [...slots.values()].filter((slot) => slot.failed).length,
        bytes: totalCachedBytes(),
        hits,
        misses,
        deduped,
        failures,
        cancelled,
        latency: { p50: percentile(0.5), p95: percentile(0.95), samples: sorted.length },
      };
    },

    /**
     * The credits a real catalogue owes: one line per settled asset that carries
     * an `attribution`, deduplicated by digest so a shared kit is credited once.
     * A credits screen is generated from what actually loaded, not maintained by
     * hand.
     */
    credits() {
      const seen = new Set();
      const lines = [];
      for (const [digest, slot] of slots) {
        if (!slot.settled || slot.failed || seen.has(digest)) continue;
        seen.add(digest);
        const entry = [...entries.values()].find((candidate) => candidate.digest === digest);
        if (entry?.attribution) {
          lines.push({ id: entry.id, attribution: entry.attribution, license: catalogueLicense, url: entry.url });
        }
      }
      return lines;
    },

    dispose() {
      for (const ticket of queue) {
        ticket.cancelled = true;
        ticket.controller.abort();
        ticket.reject(Object.assign(new Error("asset pool disposed"), { name: "AbortError" }));
      }
      queue = [];
      slots.clear();
      entries.clear();
    },
  };

  /** Settle queued tickets for a digest that arrived out of band. */
  function flushQueued(digest, value) {
    queue = queue.filter((ticket) => {
      if (ticket.entry.digest !== digest) return true;
      ticket.resolve(value);
      return false;
    });
  }

  return pool;
}
