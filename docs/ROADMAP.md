# Clipfarm Roadmap

This roadmap separates shipped work from follow-ups that still need engineering, release access, or user decisions. Clipfarm is a native Rust/egui desktop application; web-only items such as TypeScript, Next.js, SEO routes, and browser ARIA are not applicable to the current product.

## Implemented in the current roadmap pass

Every item below is exercised by CI on `main`: formatting, Clippy, workspace tests on Linux and Windows, the FFmpeg pipeline, bundled-binary resolution, synthetic profiling and the release-manifest generator. Manual visual QA and packaging still need a maintainer, as listed further down.

- Debounced still-frame refresh while scrubbing; stale results are discarded when the playhead or selected clip changes.
- Bounded, validated HTTPS trend-feed refresh with local persistence and bundled-profile fallback diagnostics.
- `profile-media` CLI measurements for probe and sampled frame extraction latency.
- Managed verified yt-dlp updates take precedence over bundled copies, with rollback protection on replacement.
- Versionless project files migrate in memory; newer schema versions are rejected safely.
- Windows per-user installer configuration and install/doctor/uninstall smoke checks in release CI.
- Hash-pinned WinGet manifests and conditional Homebrew Cask generation from release assets.
- Palette contrast checks, Clippy warning cleanup, release-manifest structure/syntax tests, and documentation for actual shipping limitations.
- Versioned trend-feed schema/example; successful refresh provenance and timestamp are stored and shown, while failed feeds preserve the last valid file.
- Preview retention by age and UUID-only temporary-work cleanup; dry-run estimates remain available before deletion.
- Release checksum generation and GitHub build-provenance attestation are wired into tagged/versioned releases; no release was dispatched.
- `clipfarm share` prints per-platform post copy (title, caption, hashtags) trimmed to conservative budgets; `--write` drops a sidecar `.txt` beside each export, and the app copies the same text from the inspector or with `C`.
- `npm run verify` runs CI's gates in CI's order, and CI annotates Clippy and test failures with a file and line instead of leaving them in the middle of a long log.
- Reduced motion is a setting: `reduced_motion` in config, a Tuning switch, and zero egui animation time plus instant programmatic scrolling when it is on.
- The post copy is composed once per clip and platform and cached until its text changes; the "Copied ✓" feedback clears when the selection changes.
- Frame and strip preview textures are pruned to the selected clip, so a long review session cannot grow GPU memory without bound.
- A cancelled trend refresh stops before any network request, leaves the saved feed (the last good one) untouched, and is not recorded as a feed failure; a real failure still preserves the saved feed and records why.
- The Trend Desk previews a local draft feed with the same validation a refresh applies, without saving it.
- The clips room offers "Clear the filter" from the filtered-empty state, and the command palette can copy the selected clip's post copy or write its `.txt` sidecar beside the most recent export.
- `clipfarm share --write` is conflict-safe: a sidecar whose text already matches is left as `current`, a differing one is a `conflict` that needs `--force`, and `--json` reports per-export `sidecars` with `written`/`current`/`conflict`/`failed` statuses.
- Opt-in local-only events now cover share actions (copy, sidecar) and trend refreshes (success and failure) alongside the harvest and export events.
- Clip cards carry stable per-clip widget ids, announce position, selection and title to screen readers, and selection semantics (click, arrow keys within the filtered list, `C`/`K`/`R`) are documented in `docs/ARCHITECTURE.md`.
- A named test pins amber's WCAG AA contrast on every surface in both palettes, and batch exports probe source media once per batch instead of once per clip.
- The scheduled binaries workflow verifies all five release targets, and the CI profile summary prints its header before data rows.
- `npm run profile:compare baseline candidate` diffs two `profile-media` runs (refuses different media, only fails with `--enforce`), and CI profiles one sample twice and reports the drift in its job summary.
- Thumbnail decoding is budgeted per frame — eight PNGs, nearest the selection first — with a follow-up repaint so a large barn never stalls the UI thread.
- Thumbnail pixels now decode on worker threads — two in flight, eight images per batch, nearest the selection first — and the clip grid borrows the clips instead of cloning them every frame.
- Toasts render as pinned top-right cards with a colored edge, not one bottom-bar line.
- Batch exports report per-clip progress ("clip 4/9 · …") and keep the selection on the same clip after the project is reloaded.
- Reduced motion also replaces the animated spinner with a quiet "working…" label, and the command palette returns keyboard focus where it was on close.
- `observe.jsonl` culls on a cadence rather than rewriting the file after every append, and the scheduled binaries verification publishes a SHA-256 report artifact.
- `share`'s command entry and flags are pinned by a CLI contract test.
- Clippy is its own required CI job with warnings denied, and the FFmpeg pipeline runs on Windows as well as Linux.
- Thumbnails are written at 480px (the largest surface is 330px) and strip grabs reuse the previous strip's GPU textures when the frame count matches.
- The bottom bar estimates "~Ns left" once a job has enough progress to have an estimate; Esc dismissal is one documented order (help → job → toasts); the palette keeps its last query with an explicit Clear.
- `clipfarm observe --json` summarizes the opt-in local event store by kind; a batch export whose project save fails is a reported failure, not a lost line.
- `PROFILE_ENFORCE_TOLERANCE` lets CI turn the two-run profile comparison into a gate without editing the workflow; Dependabot groups cargo minor/patch updates.
- The required Clippy job denies warnings but excludes the deliberate `missing_docs` warn until a documentation pass writes the ~388 remaining sites in `clipfarm-core` (tracked here as the next big pass).
- `clipfarm observe --json` reports total, kinds and unreadable lines; corrupt lines in the local store are counted, not silently dropped.
- `trends --refresh` takes `--timeout` (clamped 5–120s; the app keeps the 30s default).
- Toast cards dismiss on a click and announce status/error; the clips grid and inspector remember scroll per project; the job bar shows its stage as a chip plus a "~Ns left" estimate; UI timing constants live beside the thumbnail constants.
- `commands --json` lists each command's options so docs generate without parsing help text; Dependabot groups all three ecosystems.
- The Clippy gate denies `clippy::all`; the crate-level `missing_docs` warn stays visible in normal builds and tolerated in CI until its documentation pass.
- Thumbnail decode work follows what the grid actually drew last frame (union with the selection window), so a filter change does not thrash textures; decode batches pause while a media job runs.
- The sidebar room buttons announce ⌘1–⌘4; the inspector's "no still yet" placeholder is a labeled status; unknown export presets in a hand-edited config fall back to `balanced`; `observe --json` and its shape are pinned by a contract test.
- The Trend Desk shows relative freshness ("refreshed 5m ago", "last refresh failed 32m ago") beside the absolute timestamp.
- Scrubbing shows an "updating the frame…" chip while the still is being fetched, so a stale frame is never mistaken for the current one.
- The app's sidecar write follows the CLI's conflict contract: a hand-edited sidecar is reported and left alone instead of being clobbered.
- Keyboard focus renders a visible 2px accent ring, and `preview_file` is proven to reject non-UTF-8 feed bytes.
- `scripts/test-installer-metadata.mjs` now also pins the clean-image smoke checks, the README/WinGet release version and the metadata copies against a silent edit.
- The clean-image smoke test asserts the `.deb` installed the app binary and a bundled `ffmpeg-<triple>`, not only that `clipfarm doctor` reports ready.
- `scripts/test-installer-metadata.mjs` (in `npm run verify:node`) holds the two copies of the installer metadata together: the `.deb` depends, the category and the macOS floor must agree, and `license-file` must exist; the release workflow writes one `[macos]` table in both its signed and unsigned branches.
- The DMG declares `minimum-system-version = 12.0`, and the release workflow installs the finished `.deb` on a clean `debian:stable-slim` image and runs `clipfarm doctor --json` there, so a missing runtime dependency fails the release instead of the user.
- The smoke test records the `.deb`'s resolved `Depends` in the job summary, and a later step reads `LSMinimumSystemVersion` out of the finished DMG and refuses anything but `12.0` — and the metadata test pins both proofs, plus "no `--platform` on the smoke-test container", so a later edit cannot quietly weaken them.
- The Clippy gate's diagnostic step strips cargo's ANSI codes before grepping, so a lint is named in the annotations instead of hiding behind the missing-docs warnings; the gate's first real findings (items after a test module, a collapsible `if`, a constant assertion) are fixed, and `theme.rs`'s tests moved to the end of the file.
- The WinGet manifests pin their `ManifestType` and `ManifestVersion: 1.6.0`, so a schema bump is a conscious edit, and the installer manifest must name the release artifact `clipfarm-app_<version>_x64-setup.exe`; the DMG step also refuses a bundle with no licence file, and the metadata test pins both checks — plus the licence `find` and the recorded `Package:` line.
- The `.deb` depends list carries one comment line per library naming the surface that needs it, so the next reviewer does not re-derive it; the macOS/Windows signing section of `docs/PLATFORM.md` names the proof steps that run before upload.
- The DMG step now also reads `CFBundleIdentifier` back and refuses anything but the documented `app.clipfarm.desktop`, and the metadata test holds that id to the packager config's `identifier`; `docs/BINARIES.md` maps every `.deb` dependency to the surface that needs it and names everywhere the bundle identity is written.
- The Windows smoke test records the installed package's version in the job summary the way the `.deb` smoke test does, refuses it unless it matches the artifact's file name, and its uninstaller and silent-uninstall assertions are pinned by the metadata test; the `.deb`'s contents (every bundled tool, the FFmpeg licence) and its 20 MiB weight floor are pinned too, and `docs/PLATFORM.md` names the proof steps that run before upload.
- `scripts/test-installer-metadata.mjs` also proves the dependencies are explained in `docs/BINARIES.md`, that the WinGet manifests name the README's release version, and that the installer downloads from that same release.
- Palette rows read label and hint as one announcement, and clip cards announce their status (planned/kept/rejected/exported) as well as position, selection and title.
- The native installers carry real metadata: the `Video` category, a long description, the MIT licence file, and a `.deb` that depends on the X11/Wayland/GL libraries it needs.
- The `⌘K` query field announces how many commands match and which one Enter would run ("4 match(es) · Render every clip"), and the release checklist's step 8 lists every announcement that landed.
- The In/Out and frame sliders announce their bounds and current value ("In point · 0.0–58.0s, now 12.0s"), and the clips search field announces what it narrows ("search: mara").
- The egui style is rebuilt only when the palette, reduced motion or zoom changed, instead of on every frame.
- "Grab a strip" and "Grab this exact frame" announce what they write (four frames to pick a cut, one PNG still), and `docs/ARCHITECTURE.md` says a control is finished only when it announces what it does.
- Harvest-queue rows announce their position and source ("queue position 2 of 5 · podcast on TikTok"); the release checklist covers the newest surfaces in step 8.
- The quality selectors and the export buttons announce what they change — "high export preset", "stream copy", "render 9:16 at balanced quality" — not only their labels.
- Strip-frame buttons announce their clip's title as well as the index and offset; `Store::path()` is pinned by a test, so the CLI and the app name the same file.
- The sidebar's room buttons carry their `⌘1`–`⌘4` number in the label, not only in the screen-reader announcement; `observe --clear` is pinned in both its JSON and plain-table paths.
- The palette offers "Clear the recent commands", which forgets the five recents in `config.json` and does not add itself to them.
- The app reopens in the room it was left in (`screen` in `config.json`, `--screen` still wins); `Store::summarize` returns at most `max_events`, like `recent_events`; `npm run verify:rs` groups the Rust gates and `npm run verify` runs the Node gates then those.
- The palette keeps five recent commands and remembers them in `config.json`; `commands --json` is pinned to give every command a non-empty `about` line; `npm run verify:node` runs both Node-side gates in one command and CI calls it once.
- The Trend Desk reads its saved override once instead of on every frame (and reloads it when a refresh finishes); the palette keeps five recent commands instead of three; `observe --clear` deletes the local usage log, and the cull cadence is a named constant.
- `npm run profile:compare` diffs two `profile-media --json` runs: it refuses different media unless `--allow-different-media`, reports each metric's change against `--tolerance` (25% by default), and only fails a build with `--enforce`. CI profiles the long sample twice and reports that drift in the job summary, so a noisy hosted runner never turns into a red check; `npm run verify` runs the comparison's tests.
- The rebuilt `.deb` is pinned as the artifact the smoke test installs: `scripts/test-installer-metadata.mjs` holds the `dpkg-deb` rebuild path (`dist/clipfarm-<target>.deb`), the deletion of the packager's own `.deb`, the globs the smoke test and pre-upload checks resolve against, and the rebuild-before-smoke-test order.
- CI on that pin caught a real release bug: the smoke test ran *before* the rebuild step and installed the packager's own `.deb`. The workflow now orders rebuild → contents → weight → smoke test, the smoke test refuses any `.deb` but the rebuilt `clipfarm-<target>.deb` by name, and its version line reads the rebuilt file's name.
- `docs/BINARIES.md` explains the 20 MiB `.deb` weight floor as a loss detector — the bundled tools are ~90 MB on disk and no legitimate compression reaches a tenth of that — and the floor is changed in the workflow and its metadata pin together, never silently.
- The inspector no longer clones the selected clip every frame: the clip is cached by clip id and the project's last save (`updated_at`), so a frame that only scrolls or draws pays no clone, while an edit or a save rebuilds it on the next frame.
- `doctor` and the app's startup check run the five tool version probes in parallel (each was a sequential process spawn with a 10s timeout) and assemble the report in the same fixed row order as before.
- Avante is a separately pinned native Rust dependency behind `clipfarm-avante`; deterministic adapter tests cover the engine boundary, while the app and CLI remain unchanged and do not link it.

Verified in CI: formatting, Clippy, workspace tests on Linux and Windows, the FFmpeg pipeline, bundled-binary resolution, the synthetic profile, the profile comparison tool and the release-manifest generator. Re-check with `npm run verify` (or the CI run on the latest commit) before trusting this list.

## Release gates and distribution

1. **Manual visual QA — maintainer action.** Review Farm, Clips, Trend Desk and Tuning in dark/light themes at normal and HiDPI scaling on Windows, macOS and Linux. Exercise keyboard focus, command palette, narrow/resized windows, frame scrubbing and error states. Record screenshots or issues; automated build success cannot replace this pass.
2. **Sign and notarize installers — credentials required.** Configure the documented Apple and Windows signing secrets, then run a versioned release and verify Gatekeeper, SmartScreen, certificate identity and uninstaller behavior on clean machines.
3. **Publish WinGet — maintainer submission.** Validate generated manifests against the community repository's current schema and submit the versioned directory to `microsoft/winget-pkgs`. Check upgrade and uninstall paths after merge.
4. **Publish Homebrew Cask — repository decision.** Produce both macOS DMGs, create or select a tap, review the generated Cask, and submit it. The current v0.2.1 release has no DMGs, so it cannot produce a usable Cask.
5. **Platform release coverage.** Decide whether Linux arm64 and macOS builds are required/reliable enough to become required matrix legs; add clean-install launch checks for those platforms before changing their optional status.

## Performance and media

1. **Establish benchmark baselines.** CI now captures `profile-media` output and runner CPU context for repeatable synthetic 2-second/360p edge, 12-second/360p H.264, and 90-second/720p H.264 + MPEG-4 samples, publishes them in the job summary and as an artifact, and fails if the long sample produced no numbers. These are initial references, not representative real-media performance or stable budgets; compare repeated runs and maintainer-provided media before setting thresholds.
2. **Reduce preview process overhead.** If measurements show scrubbing is slow, evaluate a persistent FFmpeg decoder or bounded asynchronous preview queue. Preserve cancellation, prevent stale frames, cap memory, and keep export work responsive.
3. **Continuous in-app playback.** Add silent or audio playback only after choosing a supported decoder/audio backend and validating licensing, packaging and platform behavior. The current preview is an exact still, not a player; the rendered preview opens in the system player.
4. **Model-based subject tracking.** Select a redistributable face/person model, document its license and download/upgrade path, then compare its crops against the current motion/edge heuristic. Keep a no-model fallback and allow users to disable analysis.
5. **Bound generated media growth.** Implemented in `clipfarm prune`: dry-run size estimates, optional age filtering, and cleanup limited to previews and UUID-named work folders; projects, downloaded media and exports are excluded.

## UX, accessibility and interaction

1. **Manual interaction audit.** Verify keyboard-only navigation, focus visibility, shortcut discoverability, undo/redo, cancellation, and status announcements on supported desktop platforms.
2. **Preview-state feedback.** In the visual QA pass, confirm scrubbing communicates when a still is updating, handles missing source media, and never displays a stale frame as current. Tune debounce only from measured behavior.
3. **Responsive desktop layouts.** Test the minimum supported window size, ultrawide screens, DPI scaling and long translated/user-generated text. Fix overflow at its layout cause rather than shrinking text.
4. **Accessible media review.** Ensure timeline controls expose useful labels/values and keyboard increments, and that selected clip, trim bounds and export state are understandable without color alone.
5. **Recovery and data safety.** Exercise interrupted downloads, failed exports, read-only directories, malformed project/feed files and disk-full errors; preserve source files and completed exports.
6. **Audio/video player controls.** If in-app playback is approved, include play/pause, frame/short seek, mute/volume, keyboard bindings, focus behavior and reduced-motion-compatible feedback as one cohesive flow.

## Automation and release quality

1. **Required CI checks.** Keep formatting, Clippy, workspace tests, app build, CLI smoke tests, resolver tests and Linux FFmpeg integration tests required. Require the full matrix to pass before release.
2. **Windows installer verification.** Silent install/doctor/uninstall now exercises a path with spaces. Still verify cancellation/failed-install recovery and upgrade-over-existing-install behavior using two released versions.
3. **Release manifest validation.** Generated WinGet YAML is parsed and the Cask is syntax-checked in CI; generator tests cover missing/partial assets and prerelease versions. Still validate against the current official WinGet community schema before submission.
4. **Reproducible binary inputs.** Periodically verify upstream checksums and pinned release assets; alert on removed assets or checksum drift without silently changing pins.
5. **Cross-platform smoke coverage.** Launch the packaged app and CLI on macOS and Linux, check bundled tool lookup and desktop integration, and retain logs as release artifacts.
6. **Performance regression checks.** The synthetic profile is comparable now: `npm run profile:compare` diffs two `profile-media --json` runs, and CI profiles the long sample twice and reports the drift in the job summary instead of failing on it. Startup, thumbnail generation, scrub-to-frame latency, export throughput and peak memory still need their own repeatable measurements before they can be compared the same way.

## Data, trust and sharing

1. **Trend-feed format contract.** Implemented in `docs/TRENDS.md`, with a versioned example/schema, enums, bounds, partial-profile fallback, source rules and the 2 MiB cap.
2. **Feed freshness and provenance.** Implemented: refresh time and host are stored locally and shown in Trend Desk/CLI; failed or invalid refreshes leave the last valid file intact.
3. **Project format evolution.** Add explicit migrations and fixtures whenever schema v2 is introduced; test direct-path loading, project listing, backups and downgrade refusal.
4. **Export/share metadata.** Implemented in `clipfarm share`: per-platform title, caption and hashtag budgets, unusable tags dropped, and a reviewable per-clip sheet in text or JSON. It uploads nothing and claims no SEO or OpenGraph support; the budgets are clipfarm's own conservative numbers, not a mirror of any platform's current editor.
5. **Release integrity.** Tagged/versioned releases now publish SHA-256 checksums and GitHub provenance attestations. Maintainer follow-up: verify a real release from a clean download and keep the download page aligned with its assets.

## Developer experience

1. **Single CI verification path.** Document canonical local commands and keep GitHub Actions authoritative for cross-platform formatting, linting, tests and builds.
2. **Fast feedback.** Formatting/manifest validation, the Rust/CLI matrix, FFmpeg integration, synthetic profiling, and bundled-binary resolution now run as separate parallel CI jobs; installer packaging stays in the separate release workflow.
3. **Test fixtures.** CI now generates deterministic 2-second and 12-second H.264 plus 90-second H.264/MPEG-4 profiling media, and the pipeline test creates its 36-second fixture at runtime; no large or licensed media is checked in. Add targeted cut-boundary fixtures when reproducible edge cases are found.
4. **Command documentation.** Keep `clipfarm commands --json`, README examples and architecture docs synchronized as CLI options evolve.
5. **Maintenance policy.** Review action versions, Rust MSRV, external binary licenses and pinned tool releases on a scheduled cadence.

## Blocked or intentionally not implemented

- Continuous in-app audio/video playback needs an approved media backend and a separate implementation/QA pass; this change adds still-frame scrubbing only.
- Model-based face tracking needs a model choice and redistribution license.
- A mobile port needs a different UI and media-process architecture; the current desktop subprocess design is not an iOS app.
- Signing/notarization needs maintainer credentials; package-manager listings need submissions and/or a tap.
- Visual QA on real desktop environments must be performed by a maintainer.
