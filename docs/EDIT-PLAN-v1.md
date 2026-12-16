# Edit plan v1 — the declarative edit contract

`edit-plan-v1.schema.json` is the contract between three stages that must never
share mutable state:

```
analyze   →  plan (edit-plan-v1)  →  render
```

- **Analyze** produces inputs, not decisions: the word-timestamped transcript
  (`transcribe.rs`, Faster-Whisper), the dead-air map (`vad.rs`), the scene-cut
  list (`observe.rs`, scene detection) and a keyframe contact sheet sampled at
  decision points. All off-thread — `tokio::task::spawn_blocking` natively,
  `@avante/media-compute` workers in a webview.
- **Plan** is a pure function of those inputs and a **StyleProfile**: it
  proposes `shots[]` (ordered keep-segments on cut points, each carrying its
  `score_window` breakdown), caption cards (`caption_lines`, chunked to the
  profile's `captionWords.chunk`), punch-in keyframes, overlay slots and the
  output aspect. The plan is a JSON document a human reads before any encode.
- **Render** compiles the plan to deterministic FFmpeg filtergraphs
  (`export.rs`'s existing compiler): concat over `shots[]`, zoompan curves for
  the punch-ins, `drawtext`/ASS burn-in for cards, picture-in-picture for
  overlays, sidechain ducking for music. Pixel size derives from the source and
  the aspect — the render **never upscales a smaller source to fill a preset
  frame and never downsizes a larger one to fit it**.

## The rule this contract enforces

A plan is **data**. That is what makes three things cheap:

1. **Approval** — the plan preview is the JSON rendered read-only; nothing was
   encoded when you are reading it.
2. **Patching** — "tighten pauses by 30%", "open on the strongest hook",
   "switch to 2-word captions above the bottom quarter", "duck music to 18%"
   are deterministic JSON patches, applied without re-transcribing anything.
   The patcher maps each phrase onto the field it owns:
   - *tighten pauses* → `audio.deadAirPolicy: "tighten"`, `tightenFactor`
   - *open on the strongest hook* → `profile.hookFirst: true` (reorder by score)
   - *N-word captions above the bottom quarter* → `captionWords.chunk`,
     `captionWords.safeZone`
   - *duck music to N%* → `audio.music.duckDb` (≈ 18 dB in reference styles)
   - *punch in 112%* → `profile.zoom.scale: 1.12`
3. **Portability** — `outputPlan.sidecars` ships `project-json`, `srt`/`ass`
   and the plan itself beside the MP4, so an external NLE can finish the edit.

## What it reuses instead of redefining

The plan's vocabulary **is** the engine's vocabulary, so a plan, a score and a
render cannot disagree:

| Plan field | Canonical definition | Where |
| --- | --- | --- |
| `profile.cutEveryS`, `ceilingS` | the scorer's profile fields (`profile-cadence`, `over-ceiling`) | `avante/docs/MEDIA.md` |
| `shot.score` | `score_window`'s total + Hook/Pacing/Retention + ordered terms | `crates/avante-engine/src/media.rs` |
| `shot.startS`/`endS` on cut points | `snapToCut` (0.24 s slack) — also the timeline nudge | same |
| `captions.cards` | `caption_lines` over word timings | same |
| `overlays[].preset` | `reframeCrops` (`full-crop`, `focus-left/right`, `split-facecam`, `blurred-backdrop`) | same |
| export queue | `mapPool(clips, 3, render)`; `MediaCompute` namespace | SDK `media-compute.js` |

## Built-in style decks

Four profiles ship as data (JSON instances of `styleProfile`), not code, and a
custom profile is a saved file:

- **High-Retention Zoom** — `cutEveryS` 3.5, `ceilingS` 52 (platform-length
  band), `hookFirst`, zoom `1.12` on emphasis, 2-word captions bottom-quarter,
  music duck 18 dB.
- **Gaming Highlights** — `cutEveryS` 2.5, `ceilingS` 45, `hookCadenceS` 6,
  hard-cut zoom (no easing) on reactions, keyword callouts, 4-word captions.
- **Minimal Editorial** — `cutEveryS` 6, `ceilingS` 75, `hookFirst: false`,
  no zoom, no overlays, dissolve transitions, dead-air `keep`.
- **Split-Screen Reaction** — `cutEveryS` 4, `ceilingS` 60, `blurred-backdrop`
  or `split-facecam` presets on every shot, 3-word captions center.

## Where the decks live

The three presets are checked in as JSON under `docs/presets/` (High-Retention Zoom, Gaming Highlights, Minimal Editorial), matching `docs/edit-plan-v1.schema.json` and the values below. Split-Screen Reaction is the fourth built-in in Rust.

The four decks are `crates/clipfarm-core/src/style_profile.rs`, as `StyleProfile`
values with the numbers above, and `builtin_profiles()` returns them in that
order. The EDL sidecar is `style_profile::edl`: a CMX 3600 list of the plan's
shots, trimmed to the deck's `ceiling_s`, with `timecode()` counting frames at
the given rate. `docs/edit-plan-v1.schema.json` stays the contract; the Rust type
is the one implementation of it.

## Not in scope of this file

The analyser that fills a profile *from* a reference clip (measuring the
reference's ASL, zoom cadence and caption chunking) is a planner input and has
its own roadmap item; the FFmpeg compiler that renders a plan is `export.rs`'s
existing pipeline extended to read this schema. Neither is specified here so
this file stays a contract, not an implementation.

Source for the style patterns: the workflow described in the brief, grounded in
the engine's existing profile/score vocabulary — not the login-gated reels
(`DgngQOWhzDs`, `Dgr5S0KugDL` are both behind Instagram's login wall; only
their captions and comments are public, and no workflow was inferred from
either).
