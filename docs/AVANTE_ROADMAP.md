# Avante integration audit roadmap

Clipfarm remains a native Rust/egui video studio. This roadmap keeps Avante optional and standalone; browser-only work such as SEO, React, WebGPU canvas hosting and virtual gamepads is out of scope unless the product direction changes.

## Performance

- [x] `avante/crates/avante-engine/src/physics.rs` — added a native benchmark for ray misses and body collision steps at 16, 128, 1,024 and 4,096 shapes per kind; keep broad-phase selection data-driven.
- [ ] `avante/crates/avante-engine/src/lib.rs` — measure allocations per fixed-step and reuse scratch storage only if profiling identifies it as a frame-budget cost.
- [x] `clipfarm/crates/clipfarm-avante/src/lib.rs` — added a reproducible native stepping benchmark and record baseline tick throughput without adding a runtime dependency. (`one_thousand_steps_stay_within_a_fixed_step_budget`, run with `--nocapture` for the rate.)

## UX & interaction

- [ ] `clipfarm/crates/clipfarm-app/src/app.rs` — keep Avante out of the media workflow unless a concrete editing task needs a simulation preview; if approved, add an explicit entry and a reversible exit path.
- [ ] `clipfarm/crates/clipfarm-app/src/theme.rs` — audit focus-ring and contrast behavior at the supported window sizes and both palettes using current screenshots.
- [ ] `clipfarm/docs/ARCHITECTURE.md` — document the keyboard and cancellation contract before any engine session is ever hosted by the desktop UI.

## Data & automation

- [ ] `avante/crates/avante-engine/src/lib.rs` — define and validate a versioned `.avante.json` input schema separately from the current state-only cartridge serializer.
- [ ] `avante/crates/avante-engine/tests/engine.rs` — add malformed, unsupported-version and oversized-cartridge cases before adding a loader.
- [ ] `avante/packages/avante-engine-sdk/src/engine.js` — pin the JavaScript mirror's parity cases to the native cartridge and step fixtures.
- [x] `clipfarm/.github/workflows/avante-relock.yml` — relock on a schedule to the newest engine revision whose `Avante Engine` run passed, resolved from the public API by `clipfarm/scripts/engine-revision.mjs`, so the pin moves without a credential in another repository. (A manual run still takes an explicit revision.)

## SEO & accessibility

- [ ] `clipfarm/crates/clipfarm-app/src/app.rs` — test the existing command palette and inspector announcements with keyboard-only navigation; SEO remains inapplicable to this desktop app.
- [ ] `clipfarm/crates/clipfarm-app/src/theme.rs` — measure text and control contrast in dark and light palettes, including disabled and focused states.
- [ ] `clipfarm/docs/ARCHITECTURE.md` — maintain accessible-name and reduced-motion requirements for every newly introduced native control.

## Developer experience

- [ ] `avante/.github/workflows/ci.yml` — add Windows native tests and Clippy after the current Linux/WASM gate is stable.
- [ ] `avante/crates/avante-engine/Cargo.toml` and `avante/packages/avante-engine-sdk/README.md` — reconcile the MIT package metadata with the README's proprietary-license statement before distributing binaries.
- [x] `clipfarm/Cargo.toml` — advance the Avante git revision only with a reviewed API compatibility change and passing adapter tests. (Now pinned to `a89c8b60b263cbcce11ea38a23c8dcf33dff09a9`, upstream HEAD: ground-only jump fix plus the native query benchmarks; the adapter API was unchanged.)
- [x] `clipfarm/crates/clipfarm-avante/src/lib.rs` — add version-compatibility tests when Avante changes its cartridge or input contract. (`the_cartridge_still_uses_the_declared_contract` pins the format, version and adapter API published in `avante.manifest.json`.)
- [x] `clipfarm/scripts/sync-avante.mjs` — stamp the pinned engine version, resolved commit and adapter contract into `avante.manifest.json`, with `--verify` wired into `verify:node` so CI fails on drift.
