# Avante integration audit roadmap

Clipfarm remains a native Rust/egui video studio. This roadmap keeps Avante optional and standalone; browser-only work such as SEO, React, WebGPU canvas hosting and virtual gamepads is out of scope unless the product direction changes.

## Performance

- [x] `avante/crates/avante-engine/src/physics.rs` — added a native benchmark for ray misses and body collision steps at 16, 128, 1,024 and 4,096 shapes per kind; keep broad-phase selection data-driven.
- [x] `avante/crates/avante-engine/src/lib.rs` — measure allocations per fixed-step and reuse scratch storage only if profiling identifies it as a frame-budget cost. (Measured by a counting global allocator in `crates/avante-engine/tests/allocations.rs`: a settled step allocates zero times over 1 000 steps, walk and drive alike. The only allocation is the broadphase taking a grid cell it has not indexed yet, so scratch storage would buy a frame nothing. The test fails if a step ever starts allocating per frame.)
- [x] `clipfarm/crates/clipfarm-avante/src/lib.rs` — added a reproducible native stepping benchmark and record baseline tick throughput without adding a runtime dependency. (`one_thousand_steps_stay_within_a_fixed_step_budget`, run with `--nocapture` for the rate.)

## UX & interaction

- [ ] `clipfarm/crates/clipfarm-app/src/app.rs` — keep Avante out of the media workflow unless a concrete editing task needs a simulation preview; if approved, add an explicit entry and a reversible exit path.
- [ ] `clipfarm/crates/clipfarm-app/src/theme.rs` — audit focus-ring and contrast behavior at the supported window sizes and both palettes using current screenshots.
- [ ] `clipfarm/docs/ARCHITECTURE.md` — document the keyboard and cancellation contract before any engine session is ever hosted by the desktop UI.

## Data & automation

- [x] `avante/crates/avante-engine/src/lib.rs` — define and validate a versioned `.avante.json` input schema separately from the current state-only cartridge serializer. (`scene::SceneDocument::parse` reads `format: "avante.scene"` v1 — step, player, targets and boxes — with a dependency-free JSON reader, and refuses a cartridge, an unknown or missing field, a value outside the simulation's range, an oversized document or a version it does not read. Parsing touches no `World`; the schema is documented in the README and the module.)
- [x] `avante/crates/avante-engine/tests/engine.rs` — add malformed, unsupported-version and oversized-cartridge cases before adding a loader. (`a_malformed_scene_is_refused`, `a_cartridge_is_not_an_input_document`, `a_scene_from_another_schema_version_names_that_version` and `an_oversized_scene_is_refused_before_it_is_read` cover the byte budget and the shape counts; `a_scene_document_describes_the_world_it_builds` holds the parsed document and a hand-built scene to the same cartridge.)
- [x] `avante/packages/avante-engine-sdk/src/engine.js` — pin the JavaScript mirror's parity cases to the native cartridge and step fixtures. (`crates/avante-engine/tests/fixtures/engine-golden.json` records one scripted world — a walk, three shots, a jump, a landing, a throttle lap and a reverse — and both `tests/engine_golden.rs` and `scripts/test-engine-golden.mjs` replay it. Writing it found the mirror turning the car's heading after the slip scrub where `Vehicle::step` turns it before; a steering lap now ends on the module's numbers, not a few centimetres away.)
- [x] `clipfarm/.github/workflows/avante-relock.yml` — relock on a schedule to the newest engine revision whose `Avante Engine` run passed, resolved from the public API by `clipfarm/scripts/engine-revision.mjs`, so the pin moves without a credential in another repository. (A manual run still takes an explicit revision.)

## SEO & accessibility

- [ ] `clipfarm/crates/clipfarm-app/src/app.rs` — test the existing command palette and inspector announcements with keyboard-only navigation; SEO remains inapplicable to this desktop app.
- [ ] `clipfarm/crates/clipfarm-app/src/theme.rs` — measure text and control contrast in dark and light palettes, including disabled and focused states.
- [ ] `clipfarm/docs/ARCHITECTURE.md` — maintain accessible-name and reduced-motion requirements for every newly introduced native control.

## Developer experience

- [x] `avante/.github/workflows/ci.yml` — add Windows native tests and Clippy after the current Linux/WASM gate is stable. (The `windows` job runs `cargo clippy --workspace --all-targets --locked -- -D warnings` and `cargo test --workspace --locked` on `windows-latest`; its first run on `8e2a5a0` was green, so the four lints it would have denied were fixed rather than allowed.)
- [ ] `avante/crates/avante-engine/Cargo.toml` and `avante/packages/avante-engine-sdk/README.md` — reconcile the MIT package metadata with the README's proprietary-license statement before distributing binaries.
- [x] `clipfarm/Cargo.toml` — advance the Avante git revision only with a reviewed API compatibility change and passing adapter tests. (Now pinned to `03dee8a9e8f05894e1e17cf09590442d04c8dccd`, upstream HEAD: the JavaScript mirror's shared step fixture, the harder-to-flake media bench gate and the rebuild; the adapter API was unchanged.)
- [x] `clipfarm/crates/clipfarm-avante/src/lib.rs` — add version-compatibility tests when Avante changes its cartridge or input contract. (`the_cartridge_still_uses_the_declared_contract` pins the format, version and adapter API published in `avante.manifest.json`.)
- [x] `clipfarm/scripts/sync-avante.mjs` — stamp the pinned engine version, resolved commit and adapter contract into `avante.manifest.json`, with `--verify` wired into `verify:node` so CI fails on drift.
