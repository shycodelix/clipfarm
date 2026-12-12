/* ---------------------------------------------------------------------------
   The engine off the main thread.

   A page that steps physics, samples sectors and renders in one frame loop
   spends its main thread on work a Worker can do: a 60 Hz loop with a 16.6 ms
   budget does not survive a sector plan building beside a layout pass. This
   module is the far side of that move, and it holds three promises:

   - instantiate streaming. The module is compiled from the network stream as
     the bytes arrive (`WebAssembly.instantiateStreaming`), and falls back to
     `instantiate(bytes)` when the response has no `application/wasm` type or
     the browser lacks the call. The reply says which path ran.
   - one typed array a frame, not one object a frame. `av_state` writes twenty
     floats; the worker copies them into a transferable Float32Array and
     transfers the buffer, so the main thread costs no copy of its own and no
     per-field boxing. Buffers are ping-ponged and the host hands them back.
   - OffscreenCanvas stays here. `attachCanvas` takes the transferred canvas
     and draws a small state readout on it; the page never paints a frame of
     engine state on its own thread.

   No DOM beyond those two guarded uses, so the same core runs under
   `node:worker_threads` in a test (see `scripts/test-worker.mjs`).
   --------------------------------------------------------------------------- */

export const PROTOCOL = 1;
export const DEFAULT_WASM_URL = "/avante/avante_engine.wasm";

/* The float block `av_state` returns. This order is the ABI; `abi.rs` writes it
   and `engine.js` reads it, and the worker hands it over as indices so a frame
   needs no object at all. */
export const STATE_LEN = 20;
export const STATE = {
  px: 0, py: 1, pz: 2,
  vx: 3, vy: 4, vz: 5,
  ticks: 6, fired: 7, hits: 8, headshots: 9,
  alive: 10, distance: 11,
  speed: 12, gear: 13, rpm: 14, boost: 15,
  driving: 16, drift: 17, handbrake: 18, fixed: 19,
};
export const STATS_LEN = 6;

/* What this build promises. The tier flags are the crate's `tier-*` features:
   a module built with `--features tier-low` never reports a tier above Low, so
   a kiosk image cannot be talked into Ultra by its query string. */
export const FEATURES = Object.freeze({
  worker: true,
  streaming: true,
  offscreenCanvas: true,
  tiers: Object.freeze(["low", "balanced", "high", "ultra"]),
  bindings: "optional",
});

const TIER_FLAGS = { low: 1, balanced: 2, high: 4, ultra: 8 };

function flagsFor(input = {}) {
  return (
    (input.fire ? 1 : 0) |
    (input.jump ? 2 : 0) |
    (input.auto_shift !== false ? 4 : 0) |
    (input.handbrake ? 8 : 0)
  );
}

/* The readout the worker paints when it owns a canvas. Deliberately small: it
   is a proof the canvas is live, not a renderer. */
function paint(canvas, state) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "rgba(10, 12, 16, 0.55)";
  ctx.fillRect(0, height - 10, width, 10);
  const speed = Math.max(0, Math.min(1, state[STATE.speed] / 40));
  ctx.fillStyle = "#7ad4ff";
  ctx.fillRect(0, height - 10, width * speed, 10);
  ctx.fillStyle = "#e8eef5";
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillText(`t ${state[STATE.ticks] | 0}  v ${state[STATE.speed].toFixed(1)}`, 6, 16);
  return true;
}

/**
 * The worker's whole behaviour, over one port. `port.post(message, transfer)`
 * and `port.on(handler)` are the only host services it needs, which is what
 * lets a Web Worker and a `node:worker_threads` Worker share it.
 */
export function createCore({ post, fetchImpl = globalThis.fetch } = {}) {
  let module = null;
  let memory = null;
  let api = null;
  let canvas = null;
  let canvasPaintOk = null;
  let path = "none";
  let seed = 0;
  let frames = 0;

  // Ping-pong: the host holds one buffer, the worker the other. A host that
  // never recycles costs an allocation a frame and nothing else.
  const free = [];
  const takeBuffer = () => free.pop() || new ArrayBuffer(STATE_LEN * 4);

  async function load(url) {
    if (typeof WebAssembly === "undefined") throw new Error("this runtime has no WebAssembly");
    const response = await fetchImpl(url);
    if (!response || !response.ok) throw new Error(`wasm ${response ? response.status : "missing"}`);
    const type = (response.headers && response.headers.get?.("content-type")) || "";
    let instance;
    if (typeof WebAssembly.instantiateStreaming === "function" && type.includes("application/wasm")) {
      ({ instance } = await WebAssembly.instantiateStreaming(response, {}));
      path = "streaming";
    } else {
      const bytes = await response.arrayBuffer();
      ({ instance } = await WebAssembly.instantiate(bytes, {}));
      path = "buffer";
    }
    api = instance.exports;
    memory = api.memory;
    return path;
  }

  function frame() {
    const pointer = api.av_state();
    const view = new Float32Array(memory.buffer, pointer, STATE_LEN);
    const buffer = takeBuffer();
    const copy = new Float32Array(buffer);
    copy.set(view);
    frames += 1;
    return copy;
  }

  async function handle(message) {
    switch (message && message.type) {
      case "init": {
        seed = (message.seed ?? 0x5eed1234) >>> 0;
        const started = performance.now();
        try {
          if (!api) await load(message.url || DEFAULT_WASM_URL);
          api.av_init(seed);
        } catch (error) {
          post({ id: message.id, type: "error", message: error.message });
          return;
        }
        const state = frame();
        post(
          {
            id: message.id,
            type: "ready",
            protocol: PROTOCOL,
            path,
            backend: "wasm-raw",
            seed,
            stateLen: STATE_LEN,
            state,
            initMs: performance.now() - started,
          },
          [state.buffer],
        );
        return;
      }
      case "step": {
        if (!api) {
          post({ id: message.id, type: "error", message: "step before init" });
          return;
        }
        const input = message.input || {};
        const started = performance.now();
        api.av_advance(
          message.dt ?? 1 / 120,
          input.forward || 0,
          input.right || 0,
          input.throttle || 0,
          input.brake || 0,
          input.steer || 0,
          flagsFor(input),
        );
        const state = frame();
        const statsPointer = api.av_stats();
        const stats = new Float32Array(memory.buffer, statsPointer, STATS_LEN).slice();
        if (canvas) {
          try {
            canvasPaintOk = paint(canvas, state);
          } catch {
            canvasPaintOk = false;
          }
        }
        post(
          { id: message.id, type: "frame", frames, state, stats, stepMs: performance.now() - started },
          [state.buffer],
        );
        return;
      }
      case "canvas": {
        const next = message.canvas;
        if (!next || typeof next.getContext !== "function") {
          post({ id: message.id, type: "error", message: "not an OffscreenCanvas" });
          return;
        }
        canvas = next;
        canvasPaintOk = null;
        post({ id: message.id, type: "canvas", width: canvas.width, height: canvas.height });
        return;
      }
      case "recycle": {
        if (message.buffer instanceof ArrayBuffer) free.push(message.buffer);
        return;
      }
      case "info": {
        post({
          id: message.id,
          type: "info",
          protocol: PROTOCOL,
          path,
          frames,
          seed,
          canvas: Boolean(canvas),
          canvasPaintOk,
          features: FEATURES,
          tierFlags: TIER_FLAGS,
        });
        return;
      }
      default:
        post({ id: message && message.id, type: "error", message: `unknown message ${message && message.type}` });
    }
  }

  return { handle, info: () => ({ path, frames, seed, canvas: Boolean(canvas) }) };
}

/** Wire a core to any port: `{ post, on }`. */
export function serve(port) {
  const core = createCore({ post: port.post, fetchImpl: port.fetchImpl });
  port.on((message, replyPort) => {
    core.handle(message, replyPort);
  });
  return core;
}

/* In a real Worker, serve the scope automatically: `new Worker(url, { type:
   "module" })` needs no bootstrap file of its own. */
if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof self.document === "undefined") {
  serve({
    post: (message, transfer) => self.postMessage(message, transfer || []),
    on: (handler) => self.addEventListener("message", (event) => handler(event.data)),
  });
}
