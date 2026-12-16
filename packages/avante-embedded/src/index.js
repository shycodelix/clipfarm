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
     ./compaction     the one compaction path: measured 65% checkpoints
     ./ava-stops      Andrew's four stops, the only refusals Ava may give
     ./ads-ledger     what the sponsor slot earned, and what it may buy
     ./absorb-url     `/absorb <url>`: read, note with a source, propose a patch
     ./ava-browse     Ava's own headless browser: the policy half of her browse tool
     ./apps           connected apps: registry, uniform list/read/write, yes journal, redaction
     ./fcc            the local Free Claude Code router: models, fallback, picker, limits
     ./artifacts      docs, slides, sheets, dashboards, whiteboards, designs and images
     ./sandbox        the game core as data: scenes, prefabs, rules, level tool
   --------------------------------------------------------------------------- */

export * from "./engine.js";
export * from "./facade.js";
export * from "./core.js";
export * from "./async-io.js";
export * from "./render.js";
export * from "./physics-input.js";
export * from "./media-compute.js";
export * from "./media.js";
export * from "./jobs.js";
export * from "./captions.js";
export * from "./score.js";
export * from "./procgen.js";
export * from "./sim.js";
export * from "./assets.js";
export * from "./web.js";
export * from "./app.js";
export * from "./ui-rune.js";
export * from "./ai-cli.js";
export * from "./model.js";
// `policy` is a subpath import, not a barrel member: its names would collide
// with `score`'s in the star export. Import from "@avante/engine-sdk/policy".
export * from "./intents.js";
export * from "./plugins/index.js";
export * from "./compaction.js";
export * from "./ava-stops.js";
export * from "./ads-ledger.js";
export * from "./absorb-url.js";
export * from "./ava-browse.js";
export * from "./apps.js";
export * from "./fcc.js";
export * from "./artifacts.js";
export * from "./sandbox.js";
export * from "./video-edit.js";
export * from "./feeds.js";
export * from "./ava-index.js";
export * from "./lessons.js";
export * from "./self-improve.js";
export * from "./rules-file.js";
