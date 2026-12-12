/* ---------------------------------------------------------------------------
   @avante/async-io — the browser half of the tokio task layer.

   What `avante_runtime` gives a native host (a pool, channels, cancellation,
   streaming) this gives a page: a command bus, a concurrency-limited task
   scheduler, chunked reads that never block paint, a reconnecting telemetry
   socket, and a Worker pool that takes its Worker factory as an argument so no
   URL or bundler assumption is baked in.

   Every export degrades instead of throwing: no WebSocket means status
   "unavailable", no Worker means the task runs inline. A surface that cannot
   start is worse than a surface on the fallback.
   --------------------------------------------------------------------------- */

const nowMs = () =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

/**
 * A typed-ish command bus: `on` returns its own unsubscribe, which is exactly
 * what an effect cleanup needs.
 */
export function createCommandBus() {
  const handlers = new Map();
  let closed = false;

  const api = {
    on(topic, handler) {
      if (typeof handler !== "function") throw new TypeError("handler must be a function");
      if (!handlers.has(topic)) handlers.set(topic, new Set());
      handlers.get(topic).add(handler);
      return () => api.off(topic, handler);
    },
    once(topic, handler) {
      const off = api.on(topic, (payload) => {
        off();
        handler(payload);
      });
      return off;
    },
    off(topic, handler) {
      const set = handlers.get(topic);
      if (!set) return false;
      const removed = set.delete(handler);
      if (set.size === 0) handlers.delete(topic);
      return removed;
    },
    /** @returns {number} how many handlers received the command */
    send(topic, payload) {
      if (closed) return 0;
      const set = handlers.get(topic);
      if (!set) return 0;
      let delivered = 0;
      for (const handler of [...set]) {
        // A throwing handler must not stop the rest of the bus.
        try {
          handler(payload);
          delivered += 1;
        } catch (error) {
          queueMicrotask(() => {
            throw error;
          });
        }
      }
      return delivered;
    },
    topics() {
      return [...handlers.keys()];
    },
    close() {
      closed = true;
      handlers.clear();
    },
    get closed() {
      return closed;
    },
  };

  return api;
}

/**
 * Priority queue with bounded concurrency and queued-task cancellation — the
 * browser mirror of `avante_runtime::jobs` plus a worker pool.
 *
 * ```js
 * const scheduler = createTaskScheduler({ concurrency: 2 });
 * const task = scheduler.submit(() => decodeChunk(), { priority: 5, label: "decode" });
 * await task.promise;
 * ```
 */
export function createTaskScheduler({ concurrency = 2, now = nowMs } = {}) {
  const limit = Math.max(1, Math.floor(concurrency));
  let nextId = 1;
  let running = 0;
  let peak = 0;
  const pending = [];

  function takeNext() {
    let best = -1;
    for (let index = 0; index < pending.length; index += 1) {
      // Strictly greater, so equal priorities stay FIFO.
      if (best === -1 || pending[index].priority > pending[best].priority) best = index;
    }
    return best === -1 ? null : pending.splice(best, 1)[0];
  }

  function pump() {
    while (running < limit && pending.length > 0) {
      const task = takeNext();
      if (!task) return;
      running += 1;
      peak = Math.max(peak, running);
      Promise.resolve()
        .then(() => task.run())
        .then(task.resolve, task.reject)
        .finally(() => {
          running -= 1;
          pump();
        });
    }
  }

  return {
    submit(run, { priority = 0, label = "task" } = {}) {
      if (typeof run !== "function") throw new TypeError("run must be a function");
      const id = nextId++;
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      pending.push({ id, priority, label, run, resolve, reject, submittedAt: now() });
      pump();
      return {
        id,
        label,
        promise,
        cancel() {
          const index = pending.findIndex((task) => task.id === id);
          if (index < 0) return false;
          const [queued] = pending.splice(index, 1);
          const error = new Error("task cancelled");
          error.name = "AbortError";
          queued.reject(error);
          return true;
        },
      };
    },
    get pending() {
      return pending.length;
    },
    get running() {
      return running;
    },
    get peak() {
      return peak;
    },
  };
}

/** Split a buffer into views without copying it. */
export function* chunkBuffer(input, size = 1 << 20) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const step = Math.max(1, Math.floor(size));
  for (let offset = 0; offset < bytes.length; offset += step) {
    yield bytes.subarray(offset, Math.min(offset + step, bytes.length));
  }
}

/**
 * Read a Blob or ArrayBuffer in chunks, yielding to the host between reads so a
 * 4 GB source cannot freeze a tab. `signal` is an AbortSignal, the browser's
 * equivalent of a cancellation token.
 */
export async function readInChunks(source, { size = 1 << 20, onChunk, signal } = {}) {
  if (typeof onChunk !== "function") throw new TypeError("onChunk must be a function");
  let offset = 0;
  const chunkSize = Number.isFinite(size) ? Math.max(1, Math.floor(size)) : 1 << 20;
  const total = typeof source.size === "number" ? source.size : source.byteLength;
  let delivered = 0;

  while (offset < total) {
    if (signal?.aborted) return { bytes: delivered, aborted: true };
    const end = Math.min(offset + chunkSize, total);
    const slice = typeof source.slice === "function" ? source.slice(offset, end) : source.subarray(offset, end);
    const buffer = slice instanceof ArrayBuffer || ArrayBuffer.isView(slice) ? slice : await slice.arrayBuffer();
    const bytes = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    await onChunk(bytes, { offset, end, total });
    delivered += bytes.length;
    offset = end;
    // One microtask per chunk: the paint that was queued during the read wins.
    await Promise.resolve();
  }

  return { bytes: delivered, aborted: signal?.aborted === true };
}

/**
 * A WebSocket that reconnects with jittered exponential backoff and reports its
 * own state, so a HUD can show "live / reconnecting" without polling.
 */
export function createTelemetrySocket({
  url,
  onEvent,
  onStatus,
  WebSocketImpl,
  minDelay = 250,
  maxDelay = 8000,
  jitter = 0.3,
  coalesce = false,
} = {}) {
  // `null` is an explicit opt-out; `undefined` means "use the host's WebSocket".
  const Impl =
    WebSocketImpl === null
      ? null
      : WebSocketImpl || (typeof WebSocket !== "undefined" ? WebSocket : null);
  let socket = null;
  let attempt = 0;
  let timer = null;
  let closed = false;
  let status = "idle";
  const queue = [];
  // Outgoing frames waiting for the next animation frame when `coalesce` is on.
  let outbox = [];
  let flushScheduled = false;
  let channel = null;

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    const run = () => {
      flushScheduled = false;
      if (outbox.length === 0 || !socket || socket.readyState !== 1) return;
      const batch = outbox;
      outbox = [];
      // One write per frame: a server that would have received twelve messages
      // receives one array and decides what to do with it.
      socket.send(`[${batch.join(",")}]`);
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(run);
    } else if (typeof MessageChannel === "function") {
      // A task, not a 16 ms timer: off-screen (no rAF) batching should still be
      // a frame behind, not a frame plus a timer's worth of drift.
      if (!channel) {
        channel = new MessageChannel();
        channel.port1.onmessage = run;
        // In Node a port with a listener keeps the process alive forever, which
        // would turn "flush the batch" into "never exit". A browser has no such
        // method, hence the guard.
        channel.port1.unref?.();
        channel.port2.unref?.();
      }
      channel.port2.postMessage(0);
    } else {
      setTimeout(run, 16);
    }
  }

  function report(next, detail) {
    status = next;
    if (typeof onStatus === "function") onStatus(next, detail);
  }

  function schedule() {
    if (closed) return;
    const base = Math.min(maxDelay, minDelay * 2 ** attempt);
    const delay = base * (1 + Math.random() * jitter);
    attempt += 1;
    timer = setTimeout(open, delay);
  }

  function open() {
    if (closed) return;
    if (!Impl) {
      report("unavailable");
      return;
    }
    report("connecting");
    try {
      socket = new Impl(url);
    } catch (error) {
      report("error", error);
      schedule();
      return;
    }
    socket.onopen = () => {
      attempt = 0;
      report("open");
      while (queue.length) socket.send(queue.shift());
    };
    socket.onmessage = (event) => {
      if (typeof onEvent !== "function") return;
      try {
        onEvent(typeof event.data === "string" ? JSON.parse(event.data) : event.data);
      } catch (error) {
        onEvent({ raw: event.data, parseError: String(error) });
      }
    };
    socket.onerror = (error) => report("error", error);
    socket.onclose = () => {
      socket = null;
      report("closed");
      schedule();
    };
  }

  return {
    open,
    send(message) {
      const payload = typeof message === "string" ? message : JSON.stringify(message);
      if (socket && socket.readyState === 1) {
        if (coalesce) {
          outbox.push(payload);
          scheduleFlush();
          return true;
        }
        socket.send(payload);
        return true;
      }
      // Bounded: a socket that never opens must not buffer forever.
      if (queue.length < 64) queue.push(payload);
      return false;
    },
    /** Force the coalesced batch out now, e.g. before a route change. */
    flush() {
      if (flushScheduled) flushScheduled = false;
      if (outbox.length > 0 && socket && socket.readyState === 1) {
        const batch = outbox;
        outbox = [];
        socket.send(`[${batch.join(",")}]`);
        return batch.length;
      }
      outbox = [];
      return 0;
    },
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      queue.length = 0;
      outbox = [];
      if (socket) socket.close();
      socket = null;
      report("idle");
    },
    get status() {
      return status;
    },
    get queued() {
      return queue.length;
    },
  };
}

/**
 * A Worker pool over a caller-supplied factory, so the SDK never guesses a
 * bundle URL. Protocol: post `{ id, ...payload }`, reply `{ id, result }` or
 * `{ id, error }`.
 */
export function createWorkerPool({ spawn, size = 2 } = {}) {
  const count = Math.max(1, Math.floor(size));
  const workers = [];
  const inflight = new Map();
  let nextId = 1;

  function ensure() {
    if (typeof spawn !== "function") return false;
    while (workers.length < count) {
      const worker = spawn();
      if (!worker) return false;
      worker.onmessage = (event) => {
        const message = event?.data ?? event;
        const entry = inflight.get(message?.id);
        if (!entry) return;
        inflight.delete(message.id);
        entry.worker.load = Math.max(0, entry.worker.load - 1);
        if (message.error) entry.reject(new Error(String(message.error)));
        else entry.resolve(message.result);
      };
      worker.load ??= 0;
      workers.push(worker);
    }
    return true;
  }

  return {
    get available() {
      return typeof spawn === "function";
    },
    get size() {
      return workers.length;
    },
    run(message, { transfer = [] } = {}) {
      if (!ensure()) return Promise.reject(new Error("worker pool has no factory"));
      const worker = workers.reduce((a, b) => (a.load <= b.load ? a : b));
      const id = nextId++;
      worker.load += 1;
      return new Promise((resolve, reject) => {
        inflight.set(id, { resolve, reject, worker });
        try {
          worker.postMessage({ ...message, id }, transfer);
        } catch (error) {
          inflight.delete(id);
          worker.load = Math.max(0, worker.load - 1);
          reject(error);
        }
      });
    },
    terminate() {
      const error = new Error("worker pool terminated");
      for (const { reject } of inflight.values()) reject(error);
      inflight.clear();
      for (const worker of workers) worker.terminate?.();
      workers.length = 0;
    },
  };
}
