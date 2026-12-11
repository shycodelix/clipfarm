/* ---------------------------------------------------------------------------
   The main-thread half of the worker runtime.

     const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
     const engine = await createRemoteEngine({ worker, seed: 0x5eed1234 });
     const canvas = document.querySelector("canvas").transferControlToOffscreen();
     await engine.attachCanvas(canvas);
     engine.advance(1 / 120, { forward: 1 });

   One request at a time per frame: `advance` settles with the frame it caused,
   and `engine.state` is the last frame's twenty floats, by `STATE` index. The
   transferred buffer goes back to the worker as soon as it has been read, so a
   steady loop allocates nothing.
   --------------------------------------------------------------------------- */

import { DEFAULT_WASM_URL, PROTOCOL, STATE, STATE_LEN } from "./worker.js";

/**
 * `worker` is anything with postMessage + addEventListener (a Worker, a
 * ServiceWorker's client, a test double). `timeoutMs` turns a silent worker
 * into an explicit failure instead of a promise that never settles.
 */
export function createRemoteEngine({ worker, seed = 0x5eed1234, url = DEFAULT_WASM_URL, timeoutMs = 15000 } = {}) {
  if (!worker || typeof worker.postMessage !== "function") {
    return Promise.reject(new Error("createRemoteEngine needs a worker"));
  }

  const pending = new Map();
  let nextId = 1;
  let disposed = false;
  const state = new Float32Array(STATE_LEN);

  const settle = (id, value, error) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(value);
  };

  const request = (message, transfer = []) =>
    new Promise((resolve, reject) => {
      if (disposed) {
        reject(new Error("engine is disposed"));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => settle(id, null, new Error(`worker did not answer ${message.type} in ${timeoutMs} ms`)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      worker.postMessage({ ...message, id }, transfer);
    });

  const onMessage = (event) => {
    const data = event && event.data ? event.data : event;
    if (!data || typeof data.type !== "string") return;
    const entry = pending.get(data.id);
    if (data.type === "error") {
      settle(data.id, null, new Error(data.message || "worker error"));
      return;
    }
    if (!entry) return;
    if (data.type === "frame" || data.type === "ready") {
      const incoming = data.state;
      if (incoming && incoming.length === STATE_LEN) state.set(incoming);
      if (incoming && incoming.buffer) worker.postMessage({ type: "recycle", buffer: incoming.buffer }, [incoming.buffer]);
    }
    settle(data.id, data);
  };

  worker.addEventListener("message", onMessage);

  return request({ type: "init", seed, url })
    .then((ready) => {
      if (ready.protocol !== PROTOCOL) {
        throw new Error(`worker speaks protocol ${ready.protocol}, this host speaks ${PROTOCOL}`);
      }
      return {
        get state() {
          return state;
        },
        get value() {
          const out = {};
          for (const [name, index] of Object.entries(STATE)) out[name] = state[index];
          return out;
        },
        backend: ready.backend,
        /** "streaming" when the module was compiled from the response stream. */
        path: ready.path,
        initMs: ready.initMs,
        advance(dt, input) {
          return request({ type: "step", dt, input: input || {} }).then((frame) => ({
            state,
            stats: frame.stats,
            stepMs: frame.stepMs,
            frames: frame.frames,
          }));
        },
        /** Hand an OffscreenCanvas over: the worker keeps it and paints on it. */
        attachCanvas(canvas) {
          return request({ type: "canvas", canvas }, [canvas]).then((reply) => Boolean(reply));
        },
        info() {
          return request({ type: "info" });
        },
        dispose() {
          disposed = true;
          worker.removeEventListener("message", onMessage);
          for (const [id, entry] of pending) {
            clearTimeout(entry.timer);
            entry.reject(new Error("engine is disposed"));
            pending.delete(id);
          }
          if (typeof worker.terminate === "function") worker.terminate();
        },
      };
    })
    .catch((error) => {
      worker.removeEventListener("message", onMessage);
      throw error;
    });
}
