# Architecture

clipfarm has three product crates plus an isolated native Avante adapter, alongside
external, replaceable tools. The media engine is synchronous, the UI owns one background
job at a time, and every long operation reports progress through a callback.

```
┌────────────────────────────── clipfarm-app (egui/eframe) ─────────────────────────────┐
│  farm / clips / trends / tuning                                                       │
│  project in memory · bounded texture caches · refine chat · harvest queue / one job     │
└───────────────────────────────────────┬───────────────────────────────────────────────┘
                                        │ direct calls, one worker thread
┌───────────────────────────────────────▼───────────────────────────────────────────────┐
│ clipfarm-core                                                                         │
│  ingest ──► probe ──► VAD ──► transcribe ──► analyze/plan ──► metadata ──► export       │
│  project store (atomic JSON)        trends profiles        refine ops                  │
└───────────────┬───────────────────────────────┬───────────────────────────────┬────────┘
                │                               │                               │
           yt-dlp (optional)              whisper.cpp (optional)          FFmpeg / ffprobe
                                                                         (required)
```

## Crates

### `clipfarm-core`

| Module | Responsibility |
| --- | --- |
| `model` | `Project`, `Clip`, `Word`, `Caption`, enums, the 60s constant and invariants |
| `project` | data directory, atomic JSON save/load, listing, export folders |
| `binaries` | the one resolver: override → bundled copy → `<data>/bin` → `PATH`; verified yt-dlp updates take precedence over the bundle, with candidates kept for diagnostics |
| `cancel` | the one stop flag: `request`/`reset`/`is_cancelled`/`check` and the `Cancelled` error a stopped job returns |
| `config` | `config.json`, env overrides, loopback check for the LLM; delegates every tool path to `binaries` |
| `tools` | discovery and health of FFmpeg/ffprobe/yt-dlp/whisper/Ollama, encoder and libass probing, the `check_runtime_dependencies` preflight report |
| `media` | ffprobe normalization, thumbnails, smart-frame heuristic, FFmpeg progress runner |
| `vad` | streaming PCM energy VAD + pure `detect_pcm` for tests |
| `transcribe` | whisper.cpp invocation and defensive JSON parsing |
| `ingest` | local files, yt-dlp download with progress, title capture |
| `analyze` | candidate windows, scoring, clip construction, transcript-aware hooks |
| `captions` | line grouping, filler removal, SRT rendering |
| `filter` | the clips view: search, unexported / captions-off switches, plan / hook / length order |
| `view` | the saved clips view per harvest: schema version, tolerant load, path in `<data>/views/` |
| `metadata` | offline titles/captions/hashtags + optional local-LLM polish |
| `share` | the post copy: per-platform title/caption/hashtag budgets, tag cleanup, the paste-ready sheet |
| `trends` | bundled niche/platform profiles, bounded validated HTTPS refresh, local override and fallback diagnostics |
| `refine` | natural-language instruction → explicit `RefineOp`s |
| `undo` | the labelled undo/redo stack: cap, redo branch, no-op discard |
| `export` | raw stream copy, 9:16 render, encoder selection, ceiling fallback |
| `pipeline` | ingest → analyze orchestration, thumbnails, clip lookup, default paths |
| `observe` | opt-in local usage log: bounded events, buckets and ids, never clip text |
| `models` | whisper model discovery and a size-checked download into `<data>/models` |
| `updates` | managed yt-dlp update: SHA-256 verification and rollback on a bad download |
| `util` | human bytes/durations, atomic writes, progress parsing, slugify |
| `llm` | minimal Ollama JSON client with a loopback guard |

### `clipfarm-cli`

A thin `clap` front end: `doctor [--json] [--fix]`, `ingest` (one or more inputs,
`--json`), `analyze`, `projects [--json]`, `clips [--search] [--unexported]
[--sort plan|hook|length] [--json]`, `stats [--trend] [--json]`, `tags [--apply TAG] [--json]`,
`share [--platform] [--clip] [--json] [--write] [--only-exported] [--dry-run]`, `refine`,
`export`, `export-all [--search] [--unexported]`, `frame [--search]`, `profile-media [--samples 1..20] [--json]`, `models
[--download]`, `repair`, `update-ytdlp`, `prune [--dry-run]`, `view-reset`,
`support`, `trends [--refresh HTTPS_URL]`, `paths`, `open [--screen farm|clips|trends|tuning]` (which launches
the app binary the resolver finds) and `commands [--json]` (the command list generated
from the parser itself). It is the reference consumer of the engine and is used in
CI/integration tests.

### `clipfarm-app`

The Rust desktop UI. It owns no media logic: it calls `pipeline::create_project`,
`pipeline::analyze`, `refine::refine` and `export_clip`/`export_all` on a worker
thread and consumes `JobEvent`s on the UI thread. Startup preflight and manual
rechecks use their own worker channel, so dependency discovery never blocks a frame.
The farm drains a reorderable harvest queue sequentially. Thumbnail textures are
bounded to a 128-clip window around the selection; frame previews are debounced while
scrubbing and discarded when the selection changes. Export quality and theme preference
live in `config.json`.
Every action is also a row in the `⌘/Ctrl+K` palette (`palette::matches` filters it),
so the UI has one entry point instead of a growing set of shortcuts. The clip
inspector prints the post copy through `core::share`, so what `C` puts on the
clipboard is exactly what `clipfarm share` prints and `--write` saves.

## Avante adapter

`clipfarm-avante` wraps the standalone `avante-engine` Rust crate at the immutable
revision declared in the workspace manifest. Its Clipfarm-owned `Controls`, `Session`
and `Snapshot` types keep upstream types behind a narrow native boundary, and the
`CARTRIDGE_FORMAT` / `CARTRIDGE_VERSION` / `API_VERSION` constants name the contract
that boundary guarantees. Linux and Windows workspace tests exercise deterministic
stepping, the cartridge contract and a 1,000-step throughput baseline.

That revision, the version `Cargo.lock` resolved and the adapter contract are stamped
into `avante.manifest.json` by `npm run avante:sync`; `npm run avante:verify` (part of
`verify:node` and therefore CI) fails when any of the three drifts. The script is
offline and dependency-free, so a consumer can prove parity without network access.

The adapter is not a dependency of `clipfarm-app` or `clipfarm-cli`; shipped binaries
remain video-studio-only and do not include the engine, browser SDK, WASM artifacts or
graphics runtime. The Avante repository remains the engine source of truth. Before
linking Avante into a distributed Clipfarm binary, resolve the upstream license
mismatch: the Rust crate manifest declares MIT while the SDK README describes the
Rust crate as proprietary.

## Bundled binaries

Every tool path comes from `binaries`, and nothing else in the engine builds one:
explicit override (`CLIPFARM_FFMPEG` and friends, or a Tuning field), then the copy the
installer bundled next to the app, then `<data>/bin`, then `PATH`. Verified yt-dlp updates
are the exception: its managed copy is checked before the bundled copy. The bundled
directory is scanned for `ffmpeg` and `ffmpeg-<target-triple>` rather than guessing a
triple, and every candidate is recorded so a miss is explainable.

`tools::check_runtime_dependencies(&config)` turns that into a report (ready?, per-tool
path/version/origin, libass and hardware-encoder capabilities, problems, searched
paths) which `clipfarm doctor [--json]` prints and the app renders as a startup banner
plus the Tuning table. The staging and packaging side of the same contract — pinned
sources, SHA-256 verification, `cargo-packager` `binaries`/`resources` — is in
[BINARIES.md](BINARIES.md).

## Project JSON

Stored at `<data>/projects/<uuid>.json`. Schema version 1. Projects without a version field are treated as v0 and migrated in memory by adding the v1 marker; a newer unsupported schema is rejected rather than silently downgraded. Saving persists the current schema version.

```jsonc
{
  "schema_version": 1,
  "id": "…",
  "name": "Studio session",
  "created_at": "…", "updated_at": "…",
  "niche": "podcast",
  "platform": "tiktok",
  "source": { "kind": "local", "path": "/abs/file.mp4", "url": null, "display_name": "…" },
  "media": { "duration": 2718.4, "width": 1920, "height": 1080, "fps": 29.97,
             "has_audio": true, "video_codec": "h264", "audio_codec": "aac",
             "size_bytes": 123 },
  "transcript": { "language": "en", "duration": 2718.0,
                  "words": [{ "text": "…", "start": 12.31, "end": 12.62, "probability": 0.94 }] },
  "clips": [{
    "id": "…", "start": 12.0, "end": 42.0, "score": 78.0,
    "hook": "…", "reasons": ["platform-length", "question hook"],
    "title": "…", "caption": "…", "hashtags": ["shorts", "podcast"],
    "captions": [{ "start": 12.4, "end": 15.1, "text": "…", "words": [] }],
    "settings": { "vertical": true, "captions_enabled": true, "caption_style": "bold",
                  "pad_start": 0.08, "pad_end": 0.14, "focus_x": 0.5 },
    "status": "kept", "thumbnail": "/abs/thumb.jpg",
    "exports": [{ "path": "…", "kind": "raw", "preset": "stream-copy",
                  "bytes": 123, "created_at": "…" }]
  }],
  "settings": { "target_clips": 6, "max_clip_seconds": 60.0,
                "captions_enabled": true, "vertical": true, "llm_enabled": false }
}
```

Timestamps are source-media seconds (floating point). Captions inside a clip stay in
source time; SRT generation subtracts `clip.start`.

## Invariants

1. **≤60 seconds, everywhere.** `Clip::enforce_cap` runs after planning, refinement,
   project load and save; `validate_duration` refuses export. Raw stream-copy output is
   probed and re-encoded if keyframe alignment overshoots.
2. **No cloud inference.** `AppConfig::llm_allowed` requires `llm_enabled` *and* a
   loopback endpoint; `llm::complete_json` re-checks the host itself.
3. **Optional tools degrade, required tools fail loudly.** No whisper → VAD-only with a
   visible warning. No FFmpeg → explicit error with install hints.
4. **Source media is read-only.** Projects reference local files; downloads and
   generated assets live under the data directory.
5. **Refine cannot invent timeline state.** A fixed `RefineOp` enum is applied in order,
   clamped to source duration, and described back to the user.
6. **Share budgets are data.** `share::limits` is the only place that decides how much
   title, caption and tags a platform keeps; the app, the CLI sheet and the sidecar
   writer all read it instead of hard-coding a character count.

## Selection semantics and accessibility

One clip is selected at a time (`selected`, an index into the plan order). Clicking a
card selects it; in the clips room the left/right arrow keys walk the *filtered* list
rather than the plan order, so a search never strands the selection on an invisible
clip. Selection changes clear the frame previews, the strip, the "Copied ✓" feedback
and the copy cache for other clips.

Every clip card is a single accessible control: it carries a stable per-clip widget id
(`("clip-order", clip.id)` for drag handles, a `push_id(clip.id)` scope otherwise) and
announces "clip N of total, selected/not selected: title" instead of three loose
labels. Frame-strip thumbnails announce "strip frame N at X.Xs from the in-point";
the `?` overlay lists the palette-only actions beside the shortcuts. Keyboard-only
paths are documented in Tuning's shortcut table (`?`): `C` copies
the post copy, `K`/`R` mark kept/rejected, `Alt+↑/↓` reorder, and every one of those
actions is also a command-palette row. Reduced motion (`reduced_motion` in config) sets
egui's animation time to zero and programmatic scrolling to instant, swaps the animated
spinner for a quiet label, so nothing
animates for users who turn it off. Closing the command palette returns keyboard focus
to whatever had it before it opened, and the palette keeps its last query (an explicit
Clear empties it). `Esc` dismisses in one documented order — help overlay, then the
running job (a stop, not a failure), then toasts — in `ClipfarmApp::handle_escape`; the
palette handles its own Esc above every room. Toast cards dismiss on a click and
announce status/error to a screen reader.

## Per-frame work and caching

Three caches keep the clips room cheap to draw:

- **Post copy** (`copy_cache`): one composition per clip and platform, keyed by the
  clip's own text, so a title edit rebuilds it next frame and nothing stale survives.
- **Thumbnails** (`thumb_rx`): PNG pixels are decoded on worker threads — two in
  flight, eight images per batch, nearest the selection first — and the UI thread only
  uploads textures. Results for clips that left the window are dropped.
- **Frame previews and strips** (`prune_preview_caches`): retained only for the
  selected clip.

The clip grid borrows `project.clips` instead of cloning it each frame; card clicks
and drop-zone landings are recorded during the pass and applied after it. The
palette's five recent commands live in `config.json` and are written only when a
command runs, never per frame.

Two caches have a shorter life than the frame: `PostCopyCache` (the type alias for
the composed post copy per clip and platform) is rebuilt when the clip's own text
changes, and `trend_override` reads `<data>/trends.json` once per session, dropping
its copy when a refresh finishes so the desk shows what the refresh wrote.

Every interactive control announces what it does, not only its label: the sidebar
rooms say `⌘1`–`⌘4`, the export buttons say "stream copy" or the chosen quality,
the quality selectors say "export preset", strip frames name their clip, the grab
buttons say what they write, and harvest-queue rows say their position and source.
A new control is not finished until it has the same announcement.

## Local usage events

`observe.rs` is the privacy boundary: opt-in, off by default, no network. Events are
coarse and allowlisted — `app_started`, `harvest_started`, `harvest_completed`,
`harvest_failed`, `clip_refined`, `clip_exported`, `share_copied`,
`share_sidecar_written`, `trend_refreshed`, `trend_refresh_failed` — and everything
they carry is a bounded enum (screen, source kind, clip-count bucket, failure
category, refine shape, export kind, encoder bucket). No clip text, path, URL or
error text is ever stored. The file is `<data>/observe.jsonl`, capped at 256 events
and culled once every eight appends rather than after every one; `clipfarm observe
--json` summarizes it locally and returns at most that cap, `clipfarm observe
--clear` deletes it, and nothing reads it anywhere else.

## Concurrency

The UI runs one media job at a time and sends `JobEvent::{Progress, Harvest,
Exported, Failed}` over an `mpsc` channel. Queued harvests start sequentially after the
current harvest completes; dependency preflight/rechecks use a separate worker channel.
FFmpeg progress is parsed from `-progress pipe:1` (`out_time_us` and `speed`).
Cancellation is cooperative and process-wide: `cancel::request()` flips one flag, and
the running loop (FFmpeg progress, the VAD audio pipe, the yt-dlp download, the export
batch) notices it at its next checkpoint, kills the child process and returns
`cancel::Cancelled`. The UI reports that as "Stopped" rather than a failure, drops the
rest of the harvest queue, and resets the flag before the next job. A batch stops
between clips, so files already written stay referenced in the project.

## Extension points

- **Face tracking:** replace `media::focus_center` with an ONNX Runtime model returning
  a crop center; the renderer already consumes `settings.focus_x`.
- **Real-time trends:** implement a producer that writes `<data>/trends.json`; no engine
  change needed.
- **More refine operations:** add a variant to `RefineOp`, apply it in `apply_ops`, and
  document it in the LLM prompt.
- **Batch exports:** `export_clip` is pure with respect to project state, so a queue can
  call it concurrently with distinct output paths.
- **MCP / agent bridge:** the JSON project format is the contract; a small server could
  reuse the same ops if agent control returns in a future version.
