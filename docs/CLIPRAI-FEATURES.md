# Clipr AI (`cliprai.app`) — clean-room feature extraction

Source of every fact below: the public pages of `https://cliprai.app` — the
landing page and the privacy policy (which describes the product's real data
flows, so it reads as a feature inventory). Nothing here is copied code,
design, copy or branding; it is a list of capabilities and the architecture
`clipfarm` already has or needs, written independently. Last verified
2026-12-07.

## What the product does, as its own pages state it

| # | Capability | Public wording / data-flow evidence | clipfarm module today |
| --- | --- | --- | --- |
| 1 | Three ways in | "Search any Twitch or Kick streamer and pick a past stream, paste a YouTube link, or upload your own video — up to 8 hours long." | `ingest.rs` (local files), `binaries.rs` — **streamer search and link download missing** |
| 2 | Scan window | "Choose up to 20 minutes of the stream" — a bounded scan, not the whole VOD | `pipeline.rs` plans windows; **interactive window pick missing** |
| 3 | Multi-signal moment detection | "reads what's said, watches what happens and hears how loud it gets — then cuts the moments worth posting"; privacy: transcripts + "our AI's notes about the video" saved | `transcribe.rs`, `vad.rs`, `analyze.rs`, `observe.rs` — **now fused canonically**: `avante/crates/avante-engine/src/media.rs` `score_window` implements one Hook/Pacing/Retention term table in three ports (Rust engine, `clipfarm-core/analyze.rs`, TS SDK) sharing one golden fixture (`avante/docs/MEDIA.md`) |
| 4 | Scan latency claim | "Usually ready in 5–15 minutes" for a ≤20-minute window | `pipeline.rs`; our budget is not surfaced as a promise |
| 5 | Silence/filler removal | "Auto edit cuts the dead air and the ums" | `vad.rs` + `filter.rs` — present |
| 6 | Plain-English re-cut | "Tell Ask Clipr what to change — 'start at the question', 'end on the laugh' — and it re-cuts" | `llm.rs` (single call) + **boundary nudging now canonical** (`snapToCut` in the same table); the chat loop that re-plans boundaries remains open |
| 7 | Face follow | Privacy: own servers find faces, "tell the people in it apart", "follow the person you choose"; boxes-over-time + per-person thumbnails kept 30 days, comparisons in memory | **absent** in `clipfarm-core` |
| 8 | Word-by-word burned captions | "captions burn in word by word" | `captions.rs` renders captions; **word-level timing now canonical** (`caption_lines` in the same table, one fixture both ports answer) |
| 9 | Export resolutions | "export vertical in 1080p — or up to 4K from your own 4K videos" | `export.rs` — resolution policy must stay "native in, native out" |
| 10 | Reusable framing | "the framing of your last export so you can reuse it" | `project.rs` — the framing **presets** are canonical (`reframeCrops`: `full-crop`, `focus-left/right`, `split-facecam`, `blurred-backdrop`, never scales); project-side recall of the last choice remains open |
| 11 | Library surfaces | Clips tab (timestamps, titles, scores, thumbnails, transcript text, caption corrections) and Projects (finished videos, 90-day activity) | `project.rs`, `metadata.rs` — close; **scores and thumbnails per clip missing** |
| 12 | Quick Find + corrections | "Your Quick Find searches and corrections" | `trends.rs`, `config.rs` search — partial |
| 13 | Ranking feedback loop | Privacy: usage events (open/edit/export/favourite) "to learn which clips should be ranked first, how they should be cut" | **absent** — needs a local-only weights store, never cloud |
| 14 | Credits / fair use | credit grants, purchases, spending, per-scan cost, fair-use counts | `config.rs` has budgets; **per-scan cost meter missing** |
| 15 | Notifications | "finished scans are announced by push notification" | Tauri notification plugin — easy win |
| 16 | iOS app | Sign in with Apple, RevenueCat purchases, profile tab | out of scope for the desktop/web suite |

## The pipeline's compute is now canonical, not per-repo

Since this matrix was first written, the compute half moved into the engine:

- **One scoring table**, three implementations (Rust engine `media.rs`,
  clipfarm `analyze.rs`, TS SDK `media-compute.js`), one golden fixture
  (`media-golden.json`) both languages read — see `avante/docs/MEDIA.md`.
- **Boundary nudging**: `snapToCut` returns the nearest cut within 0.24 s, so
  the timeline's one-click nudge is the same function the scorer rewards.
- **Captions**: `caption_lines` from word-level timings.
- **Framing presets**: `reframeCrops` — every rect inside the source, a 4K
  clip exports 4K pixels, nothing is stretched (the zero-downscale policy).
- **Export queue**: `mapPool(clips, 3, render)` bounds concurrency and keeps
  order; `MediaCompute` is the frozen namespace a Worker imports.
- **Vendoring**: the site consumes the SDK half as a digest-pinned copy
  (`packages/avante-engine/VENDOR.md`, checked by `test-avante-vendor.mjs`),
  so a tab, a Worker and the desktop app score the same clip the same way.

The clean-room pipeline below stands as the architecture; the "module today"
column above points at where each stage now canonically lives.

## The clean-room pipeline (ours, from the capability list)

The stages that turn these capabilities into one automated edit are specified
in `docs/EDIT-PLAN-v1.md` + `docs/edit-plan-v1.schema.json`: a `StyleProfile`
and a declarative `edit-plan-v1` document whose vocabulary **is** the engine's
(scorer terms, `snapToCut`, `caption_lines`, `reframeCrops` presets, `mapPool`),
so analyse → plan → patch → render never disagree.

```
ingest (file | search | link)
  → window select (bounded, e.g. 20 min)
  → decode + demux (ffmpeg sidecar, off-thread)
  → three signals in parallel, one pass each:
      audio   → VAD energy/silence map            (vad.rs, tokio blocking)
      speech  → word-level transcript with times  (transcribe.rs, whisper sidecar)
      visual  → scene-change density + face boxes (observe.rs / ffmpeg scenes)
  → fuse → candidate segments (scored: hook, pacing, clarity, retention)
  → rank + dedupe (min gap, min length, max per window)
  → editor: boundary nudge (I/O), Ask-the-engine re-cut, auto-trim preview
  → captions (word highlight) + framing preset (native res, dpr-crisp canvas)
  → bounded-concurrency export queue → Projects
```

Principles carried from this repo's existing architecture: the heavy compute
runs off the UI thread (`tokio::task::spawn_blocking` / web workers via
`@avante/media-compute`), every stage reports progress, every media buffer is
`.dispose()`d, and exported frames are never downscaled — a 4K source exports
4K, and preview canvases scale by `devicePixelRatio`.

## What we could not see (and did not guess)

- The Instagram reel (`DgngQOWhzDs`, account `beaterbrandon`) is behind the
  login wall: only the caption ("Comment 'Clip' I will send you the
  website"), its hashtags (`#clippers`, `#streaming`), original audio and
  comments are public; the video itself, and therefore any workflow it
  demonstrates, was not accessible. No behaviour was inferred from it.
- Anything behind the app's auth: scan UI internals, the exact score
  breakdown, pricing tiers, clip-ranking UI, the editor layout.
- We deliberately do not copy: branding, copy, colours, or any wording.

## Sources

- `https://cliprai.app/` (landing page text)
- `https://cliprai.app/privacy` (feature-level data flows, updated 2026-12-06)
