/* ---------------------------------------------------------------------------
   The package's public surface. One barrel over the whole engine:

     ./engine         the runtime, the WASM backends, the JavaScript mirror
     ./facade         device tier detection and the frame governor
     ./core           reactive store, manifest validation, active/idle scheduler
     ./async-io       command bus, task scheduler, chunked IO, sockets, workers
     ./render         capability detection, resolution scaling, culling
     ./physics-input  spatial hash, swept rays, cm/360 sensitivity
     ./media-compute  waveform peaks, loudness, scene cuts, transferable buffers
     ./procgen        deterministic sectors, terrain, landmarks, streaming
     ./sim            the open-world modules: stream ring, fixed clock, blend, WASM adapters
     ./assets         the free/CC0 catalogue, dedupe pool, per-frame budget
     ./web            selectors, dirty regions, idle work, write budget
     ./app            host command bus, cancellation, offline manifest
     ./ui-rune        springs, tokens, focus stack (Rune-shaped, no Rune crates)
      ./ai-cli         the command and schema layer the `avante` CLI mirrors
     ./model          the scene tree and its typed `added` event
     ./policy         the model policy: modes, effort, the pick and its line
     ./intents        intent to skill and gate, as one table
     ./plugins        the seven runtime plugins, and the host that turns them off
   --------------------------------------------------------------------------- */

export * from "./engine.js";
export * from "./facade.js";
export * from "./core.js";
export * from "./async-io.js";
export * from "./render.js";
export * from "./physics-input.js";
export * from "./media-compute.js";
export * from "./procgen.js";
export * from "./sim.js";
export * from "./assets.js";
export * from "./web.js";
export * from "./app.js";
export * from "./ui-rune.js";
export * from "./ai-cli.js";
export * from "./model.js";
export * from "./policy.js";
export * from "./intents.js";
export * from "./plugins/index.js";
