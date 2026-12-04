# clipfarm

**Long video in. Shorts out. No cloud, no credits.**

![clipfarm app icon](build/icon.png)

clipfarm is a desktop clipping studio for turning a stream, podcast or local recording
into review-ready short-form clips. It pulls the VOD, finds the moments worth posting,
caps every clip at **60 seconds**, captions them, reframes to 9:16, and exports — or
gets out of the way and hands you a raw trim for Premiere, Resolve or CapCut.

Everything is written in **Rust**: the media engine, the CLI, and the desktop UI
(egui/eframe). There is no Electron, no embedded Chromium, no Python runtime, and no
paid inference API.

```
long VOD ──► speech/VAD ──► clip planning ──► review ──┬─► raw trim (stream copy)
             + whisper.cpp    (hooks, scores)          └─► 9:16 short + captions
```

## Download

| Platform | Link |
| --- | --- |
| **macOS** (Apple silicon & Intel, `.dmg`) | no DMG is attached to the current v0.2.1 release; CI builds them when macOS runners are available; FFmpeg, ffprobe and yt-dlp are bundled |
| **Windows** (NSIS installer, `.exe`) | [clipfarm-app_0.2.1_x64-setup.exe](https://github.com/shycodelix/clipfarm/releases/download/v0.2.1/clipfarm-app_0.2.1_x64-setup.exe) |
| **Linux** (Debian/Ubuntu, `.deb`) | [clipfarm-x86_64-unknown-linux-gnu.deb](https://github.com/shycodelix/clipfarm/releases/download/v0.2.1/clipfarm-x86_64-unknown-linux-gnu.deb) |

New tagged releases include `SHA256SUMS` plus GitHub build provenance; verify downloads with `sha256sum -c SHA256SUMS` and `gh attestation verify <asset> --repo shycodelix/clipfarm`. Past releases are in [Releases](https://github.com/shycodelix/clipfarm/releases).

### What the installers include

Each installer ships the **`clipfarm`** CLI, the desktop app, and the runtime binaries a
clip needs, so nobody installs FFmpeg, edits `PATH` or hits "FFmpeg not detected":

- **Windows** — CLI next to the app; Start menu and Desktop shortcuts; built-in
  uninstaller. FFmpeg, ffprobe and yt-dlp ship inside the install.
- **Linux** — CLI at `/usr/bin/clipfarm` (and `/usr/bin/clipfarm-app`); desktop entry.
  FFmpeg, ffprobe and yt-dlp ship inside the package next to the app binaries.
- **macOS** — the `.app` bundle carries the CLI, FFmpeg, ffprobe and yt-dlp in
  `clipfarm.app/Contents/MacOS/`, plus the licence notices in `Contents/Resources/`.

The bundled binaries are pinned, SHA-256-verified against the upstream release
checksums where the project publishes them, and the app resolves them before `PATH`.
A verified yt-dlp update in `<data>/bin` takes precedence over the bundled copy.
`clipfarm doctor` prints the path and origin of every tool; see
[docs/BINARIES.md](docs/BINARIES.md) for the staging, packaging and resolution contract.

## Screenshots

Both rooms in both palettes, rendered from the real app (headless Linux, 1440×900):

| The farm — dark | The clips room — dark |
| --- | --- |
| ![Farm, dark palette](docs/screenshots/farm-dark.png) | ![Clips room, dark palette](docs/screenshots/clips-dark.png) |
| **The farm — light** | **The clips room — light** |
| ![Farm, light palette](docs/screenshots/farm-light.png) | ![Clips room, light palette](docs/screenshots/clips-light.png) |

## What it does

- **Ingest anything local, or paste a link.** Local files are referenced, never copied.
  URLs are fetched with [yt-dlp](https://github.com/yt-dlp/yt-dlp) (YouTube, Twitch,
  and the rest of its long tail).
- **Find the spoken parts, not the silence.** A streaming FFmpeg-backed energy VAD
  finds speech; optional [whisper.cpp](https://github.com/ggerganov/whisper.cpp) adds
  word-level timestamps, captions and transcript-aware hook scoring.
- **Plan clips like an editor.** Utterances are joined across natural pauses, split
  before they can grow past the ceiling, scored on speech density, energy, opening
  lines, niche keywords and reactions, then ranked.
- **The 60-second wall.** Clips are clamped when planned, saved, refined and exported.
  A test proves a 5-minute monologue becomes multiple ≤60s clips and that a 61s clip
  is refused.
- **Raw bypass.** One click writes a stream-copy trim (no captions, no reframe) for
  external NLEs. If a keyframe cut overshoots 60s, clipfarm re-encodes that file at
  CRF 16 rather than break the ceiling.
- **Rendered shorts.** 1080×1920 H.264/AAC with a heuristic subject-aware crop,
  burned-in captions (Clean/Bold/Karaoke), faststart, and hardware H.264 when the
  machine exposes VideoToolbox, NVENC, Quick Sync or AMF.
- **Refine in plain English.** “make it 30 seconds, tighter, captions off” becomes
  explicit, reversible clip operations. Unknown requests can be routed to a **local**
  model, never a paid API.
- **Metadata without the cringe.** Titles, one-line captions and hashtags are generated
  offline from the niche and the words actually spoken. An optional local Ollama model
  can polish them.
- **Trend-aware pacing, honestly labeled.** Bundled profiles per niche and platform
  set clip length, cut rhythm, caption style and hashtags. They are opinionated
  starting points, not scraped trend data — and you can override them with your own
  JSON feed.

## Quick start

### Requirements

| Tool | Needed? | Notes |
| --- | --- | --- |
| **FFmpeg + ffprobe** | required | Bundled in every installer (Windows, Linux and macOS; pinned GPL static build with libass for captions). Only a source build needs its own. |
| **yt-dlp** | for URLs | Bundled in every installer. |
| **whisper.cpp** | optional | Word-level captions. Without it clipfarm runs VAD-only. Needs a `ggml-*.bin` model in `<data>/models`. |
| **Ollama** (or any loopback OpenAI-ish JSON endpoint) | optional | Local title/refine assistance. Off by default; detected, never bundled. |
| **Rust 1.80+** | build only | `rustup` installs it. |

If you use the installers above, FFmpeg, ffprobe and yt-dlp are already bundled — no manual install needed. A source build (and, on the host, the test suite) still uses the system FFmpeg:

```bash
# macOS
brew install ffmpeg
# Windows
winget install Gyan.FFmpeg        # or: choco install ffmpeg
# Debian / Ubuntu
sudo apt install ffmpeg
```

To build installers from a checkout, stage the bundled binaries first (one command,
no dependencies beyond Node 18):

```bash
node scripts/fetch-binaries.mjs --target $TARGET --dest target/$TARGET/release
# or: pnpm binaries:fetch / npm run binaries:fetch
```

### Use the CLI

```bash
cargo run --release -p clipfarm-cli -- doctor

# Local file, or paste a URL
cargo run --release -p clipfarm-cli -- ingest ~/Videos/interview.mp4 \
  --niche podcast --platform tiktok --clips 6

cargo run --release -p clipfarm-cli -- clips <project-id>
cargo run --release -p clipfarm-cli -- clips <project-id> --search "mara" --unexported --sort hook
cargo run --release -p clipfarm-cli -- clips <project-id> --only kept
cargo run --release -p clipfarm-cli -- refine <project-id> 1 "make it 30 seconds, tighter"
cargo run --release -p clipfarm-cli -- export <project-id> 1 --raw
cargo run --release -p clipfarm-cli -- export <project-id> 1

# Every clip in one go, or just the ones a search picks
cargo run --release -p clipfarm-cli -- export-all <project-id>
cargo run --release -p clipfarm-cli -- export-all <project-id> --search "mara" --unexported
cargo run --release -p clipfarm-cli -- export-all <project-id> --sort hook --out ~/Desktop/shorts
cargo run --release -p clipfarm-cli -- export-all <project-id> --json
cargo run --release -p clipfarm-cli -- frame <project-id> 1 --at 4.5

# Measure ffprobe and frame-seek latency across a long recording
cargo run --release -p clipfarm-cli -- profile-media ~/Videos/interview.mp4 --samples 8
cargo run --release -p clipfarm-cli -- profile-media ~/Videos/interview.mp4 --json

# Whisper weights on demand, and a portable copy of the tools you already have
cargo run --release -p clipfarm-cli -- models --download
cargo run --release -p clipfarm-cli -- repair

# Open the app on a project, update the managed yt-dlp, clean up previews
cargo run --release -p clipfarm-cli -- open <project-id>
cargo run --release -p clipfarm-cli -- update-ytdlp
cargo run --release -p clipfarm-cli -- prune --dry-run
cargo run --release -p clipfarm-cli -- prune --older-than-days 30 --dry-run
cargo run --release -p clipfarm-cli -- view-reset

# Totals, daily export trend, hashtags, and a paste-ready bug report
cargo run --release -p clipfarm-cli -- stats <project-id> --json
cargo run --release -p clipfarm-cli -- stats <project-id> --trend
cargo run --release -p clipfarm-cli -- tags <project-id>
cargo run --release -p clipfarm-cli -- tags <project-id> --apply behindthescenes
# The copy to paste with each clip, trimmed to one platform's limits
cargo run --release -p clipfarm-cli -- share <project-id>
cargo run --release -p clipfarm-cli -- share <project-id> --platform youtube_shorts --json
# Write the copy beside each export as <clip>.txt
cargo run --release -p clipfarm-cli -- share <project-id> --write --dry-run
cargo run --release -p clipfarm-cli -- share <project-id> --write --only-exported
cargo run --release -p clipfarm-cli -- trends
# Optional network request: refresh from your own HTTPS JSON profile feed
cargo run --release -p clipfarm-cli -- trends --refresh https://example.com/trends.json
# Feed contract: docs/trends-v1.schema.json and docs/trends-v1.example.json
cargo run --release -p clipfarm-cli -- support

# Doctor can copy what it found; open can land straight in a room
cargo run --release -p clipfarm-cli -- doctor --fix
cargo run --release -p clipfarm-cli -- open <project-id> --screen clips

# Every command as JSON, generated from the parser itself
cargo run --release -p clipfarm-cli -- commands --json

# Several inputs at once, and machine-readable listings for scripts and CI
cargo run --release -p clipfarm-cli -- ingest a.mp4 b.mp4 --niche podcast --json
cargo run --release -p clipfarm-cli -- projects --json
cargo run --release -p clipfarm-cli -- clips <project-id> --json
cargo run --release -p clipfarm-cli -- observe --json
# Delete the local usage log instead of summarizing it
cargo run --release -p clipfarm-cli -- observe --clear
```

The first run prints the project id. Everything lands in the clipfarm data directory
(see [Where things live](#where-things-live)). Trend-feed validation, freshness, and
fallback rules are in [Trend feed v1](docs/TRENDS.md), with a [schema](docs/trends-v1.schema.json)
and [example](docs/trends-v1.example.json).

### Open the desktop app

```bash
cargo run --release -p clipfarm-app

# or, from anywhere the CLI is installed, on a project:
clipfarm open <project-id>
```

`clipfarm open` launches the app binary the resolver finds next to the CLI (or on
`PATH`), and falls back to printing the command when there is none.

The app has four rooms:

- **The farm** — drop a file or paste a URL, pick a niche and feed, set the clip count
  and ceiling, then queue multiple sources and reorder them before the app harvests
  them one at a time.
- **The clips** — thumbnail grid with search, unexported / captions-off filters and
  hook or length ordering, a frame strip at the playhead where clicking a frame
  moves the in-point, draggable trim-in/out sliders, and a side-by-side hook comparison.
  Reorder the plan by dragging clips or using the Move buttons / `Alt+↑` and `Alt+↓`;
  these alternatives stay available without drag. Bulk keep / reject / style / render
  applies to matches, alongside inline title/caption editing, filtered arrow-key
  navigation, refine chat, caption/vertical toggles, frame grabs, raw and rendered
  exports, and undo/redo for explicit edits. "Copy post" puts the clip's title, caption
  and hashtags on the clipboard already trimmed to the harvest's platform, with the
  character counts shown beside it. The filter is remembered per harvest
  in `<data>/views/` and "Reset the clips view" clears it.
- **Trend desk** — the pacing profile clipfarm followed (with how long ago it was
  refreshed), the same niche on other feeds, an HTTPS refresh with last-good fallback,
  and a save-free preview of a local draft feed. Apply a caption style to the whole
  harvest.
- **Tuning** — tool discovery, binary paths, local-model switch, system-following or
  manual appearance, reduce motion, persistent export quality, data locations and
  shortcuts.
- **Anything** — `⌘/Ctrl+K` opens a filterable list of every room, project and
  action: re-check tools, copy the found tools into `<data>/bin`, download the
  whisper model, update yt-dlp, render every clip, stop the running job, prune
  previews.

Paths are read from the text field; drag-and-drop works on the farm screen. The app
is keyboard-operable (`⌘/Ctrl+K`, `⌘/Ctrl+F` or `/`, `?` for the list, `K`/`R` and
`C` to copy the selected clip's post copy and
`⌘/Ctrl+Z` / `⇧⌘/Ctrl+Z` in the clips room, `⌘/Ctrl+1…4`, `⌘/Ctrl+E`,
`⌘/Ctrl+N`, `⌘/Ctrl+R`, `←/→` in the clips room, `Alt+↑/↓` to reorder the plan,
`Esc` to stop the running job or dismiss an overlay), and the light/dark room switch
or system-following preference is remembered in `config.json`. The selected export
quality is saved there too, as is **Reduce motion** (Tuning), which turns off egui's
animated transitions, programmatic scroll glides and the animated spinner. Status
messages appear as pinned cards top-right as well as in the bottom bar, and closing
the ⌘K palette puts keyboard focus back where it was. A job also stops from the
**Stop** button in the bottom bar: the engine kills its FFmpeg/yt-dlp child at the
next checkpoint, a batch stops between clips rather than mid-file, and exports
already written stay on disk.

### Post copy and sidecars

`clipfarm share <project>` prints the paste-ready title, caption and hashtags for every
clip, trimmed to the platform's budgets (`--platform` to override, `--json` for
scripts; `tests/share_cli.rs` pins the contract). `--write` drops an
`<export>.txt` beside each export. That write is conflict-safe: an identical sidecar
reports `current` and is left alone, a differing one is a `conflict` that only
`--force` overwrites, and `--json` adds a per-export `sidecars` array with
`written` / `current` / `conflict` / `failed` statuses. `--dry-run` previews the
statuses without writing. The app's "write the post copy beside the last export"
command follows the same rule: it never clobbers a hand-edited sidecar.

## Install

### 1. Native packages

The release workflow builds platform installers from the same source and attaches them to
GitHub Releases:

| Platform | Format | Notes |
| --- | --- | --- |
| macOS | `.dmg` | Apple silicon and Intel; FFmpeg, ffprobe and yt-dlp bundled |
| Windows | NSIS `.exe` | Per-user installer with Start menu/Desktop shortcuts and an uninstaller |
| Linux | `.deb` | System package with a desktop entry |

Grab them from the **Download** section above (or [Releases](https://github.com/shycodelix/clipfarm/releases) for older versions). Local packaging is documented in [docs/PLATFORM.md](docs/PLATFORM.md).

```bash
# From a git checkout, anywhere Rust is installed
cargo install --git https://github.com/<your-account>/clipfarm clipfarm-cli

# WinGet manifests are generated with each release but still need submission to winget-pkgs.
# A Homebrew Cask is generated only when both macOS DMGs exist and still needs a tap.
# Use the installer or cargo install until those listings are published.
```

### Build from source

```bash
git clone https://github.com/<your-account>/clipfarm.git
cd clipfarm

# Linux build prerequisites for the window (Debian/Ubuntu)
sudo apt install build-essential pkg-config libxkbcommon-dev libwayland-dev libx11-dev

cargo build --release -p clipfarm-cli
cargo build --release -p clipfarm-app

./target/release/clipfarm doctor
./target/release/clipfarm-app
```

## How a harvest works

1. **Ingest.** `yt-dlp` downloads to the project folder, or a local file is referenced
   in place. FFprobe records duration, resolution, fps and stream info.
2. **Listen.** FFmpeg decodes mono 16 kHz PCM into a streaming VAD (30 ms frames,
   RMS threshold, silence hangover, padding). A three-hour VOD never fits in memory.
3. **Transcribe (optional).** whisper.cpp writes one-word segments with millisecond
   offsets (`--output-json --max-len 1 --split-on-word`); clipfarm normalizes them into
   a transcript. Missing whisper is a warning, not a failure.
4. **Plan.** Speech is joined across pauses (≈1.2–3.2 s depending on feed tempo),
   long monologues are split under the ceiling, and each candidate is scored 0–100 for
   speech density, level, opening question, niche keywords, reactions and pace.
5. **Dress.** Titles/captions/hashtags come from the transcript and the niche profile;
   captions are grouped into ≤42-character, ≤3.6 s lines; thumbnails are extracted.
6. **Review and refine.** Edits are explicit ops on the clip — duration, in-point,
   tighten, captions, aspect, filler removal, title/caption. Nothing is hidden.
7. **Export.** Raw uses `-c copy`; rendered crops/pads to 1080×1920, burns SRT through
   libass, encodes H.264 + AAC with the best available encoder, and always re-checks
   the 60s ceiling.

## Zero-cost AI, enforced

There are no API keys and no credit meter. The optional assistant is Ollama (or a
compatible local server) and the guard lives in the engine, not the UI:

```rust
if !is_loopback(endpoint) {
    return Err("Refusing to call `…`: clipfarm only talks to a local model.");
}
```

`https://api.openai.com`, a tunnel, or `http://127.0.0.1.evil.example` are all rejected
before a request is made. Metadata generation and refinement work without any model at
all; the model only improves phrasing and catches fuzzy intent.

## Trend profiles

`clipfarm trends` lists the bundled profiles. Each one sets:

- target clip window (`min_seconds`–`max_seconds`), always capped at 60
- cut cadence (`cut_every`) and a caption style
- hook patterns with a `{topic}` slot
- platform and niche hashtags
- short editorial notes

Override them by dropping a JSON array at `<data>/trends.json` (same shape as
`TrendProfile` in `crates/clipfarm-core/src/trends.rs`). This is the integration point
for a scheduled trend job you control; clipfarm itself does not scrape feeds or
pretend to know today's meme.

## Where things live

| What | Where |
| --- | --- |
| Projects (JSON) | `<data>/projects/<uuid>.json` |
| Downloaded media, thumbnails, whisper work files | `<data>/media/<project-uuid>/` |
| Exports | `<data>/exports/<project-slug>/` |
| Config | `<data>/config.json` |
| Trend overrides | `<data>/trends.json` |
| Per-harvest clips view (search, filters, order, frame position) | `<data>/views/<project-uuid>.json` |

`<data>` is the OS data directory (`~/Library/Application Support/clipfarm` on macOS,
`%APPDATA%\clipfarm` on Windows, `~/.local/share/clipfarm` on Linux), unless
`CLIPFARM_HOME` is set. Source files are never modified.

## Configuration

Environment variables win over `config.json`:

| Variable | Purpose |
| --- | --- |
| `CLIPFARM_HOME` | Data directory |
| `CLIPFARM_FFMPEG`, `CLIPFARM_FFPROBE` | Explicit binary paths (`…_PATH` also works); win over the bundled copy |
| `CLIPFARM_YTDLP` | yt-dlp path |
| `CLIPFARM_WHISPER` | whisper.cpp CLI (`whisper-cli`, `whisper-cpp` or `main`) |
| `CLIPFARM_WHISPER_MODEL` | `ggml-base.en.bin`, `ggml-small.en.bin`, … |
| `CLIPFARM_OLLAMA` | Portable `ollama` binary (the service is normally machine-wide) |
| `OLLAMA_HOST` | Local assistant endpoint (loopback only) |
| `CLIPFARM_LLM_MODEL` | Model name, default `llama3.2` |

Without an override, most tools resolve as **bundled copy → `<data>/bin` → `PATH`**.
A verified managed yt-dlp update uses **`<data>/bin` → bundled copy → `PATH`** so updates
work without replacing installer files. `clipfarm doctor --json` shows each resolved path,
its origin, and every candidate it checked.

## Tests

```bash
# Everything CI gates on, in CI's order
npm run verify

cargo fmt --check
cargo clippy --workspace --all-targets
cargo test --workspace            # unit tests + engine tests
cargo build -p clipfarm-app

# Release manifest generation and syntax checks
npm run release:manifests:test

# Profile comparison: two profile-media runs, reported, only fails with --enforce
npm run profile:compare:test

# Binary resolution: override → bundled → <data>/bin → PATH, no FFmpeg needed
cargo test -p clipfarm-core --test binary_resolution

# Real FFmpeg pipeline: ingest → VAD → plan → thumbnails → raw + 1080×1920 export
CLIPFARM_TEST_FFMPEG=/path/to/ffmpeg cargo test -p clipfarm-core --test ffmpeg_pipeline -- --nocapture
```

The resolution test builds temp directories with fake `ffmpeg-<triple>` sidecars and
proves the search order, so "FFmpeg not detected" regressions fail in CI. The pipeline
test generates a 36-second 720p fixture with alternating speech and silence, proves every
planned clip is ≤60s, checks thumbnails, exports a raw trim and a 1080×1920 render, and
asserts a 61-second clip is rejected.

`npm run profile:compare baseline.json candidate.json` diffs two `profile-media --json`
runs: it refuses two different media, reports each metric's change, and only fails a build
with `--enforce`. CI profiles one sample twice and reports the drift in its job summary, so
hosted-runner noise stays information instead of a red check.

CI also stages the real bundled binaries for `x86_64-unknown-linux-gnu` and runs the
resolver next to them, which is the same check the release workflow does before
packaging.

The desktop UI is compile-checked in CI. Headless Linux runners cannot open a window,
so the UI needs a manual visual pass on a machine with a display (see the honest status
in [docs/PLATFORM.md](docs/PLATFORM.md#verification-status)).

## Limitations

- **whisper.cpp is a CLI integration**, not linked bindings; the exact JSON shape is
  parsed defensively, and a missing model degrades to VAD-only.
- **Smart framing is a heuristic** (column edge-energy over a sampled frame), not
  OpenCV/ONNX face tracking. A model-backed tracker is an extension point in
  `media::focus_center`.
- **Trend profiles are curated, not live-scraped.** Real-time trend ingestion is left
  to a feed you control; this avoids ToS and rate-limit games.
- **Raw trims are keyframe-accurate**, so the first frame may precede the requested
  in-point. Use a rendered clip when frame accuracy matters.
- **Captions need libass.** Without it, rendered clips still export and an `.srt`
  sidecar is written.
- **Preview is silent and frame-based, not continuous playback.** Scrubbing the clip timeline
  refreshes an exact still in the inspector; `clipfarm frame <project> <clip> --at 4.5`
  writes a frame-accurate PNG. Audio and continuous in-app playback remain out of scope.
- **yt-dlp is updated with `clipfarm update-ytdlp`, not from a feed inside the app.**
  It asks GitHub for the newest release, downloads the standalone build for this
  platform, computes SHA-256 in-tree and refuses anything that does not match that
  release's `SHA2-256SUMS` — a missing checksum is a refusal too. The verified copy
  takes precedence over installer-bundled yt-dlp without replacing the app. `clipfarm repair`
  copies the tools you already have into `<data>/bin`, so a moved or upgraded app keeps
  working.
- **Mobile is not shipped.** The core is portable, but the desktop UI and binary
  dependencies are not. See [docs/PLATFORM.md](docs/PLATFORM.md#mobile-feasibility).

## Repository layout

```
clipfarm/
├─ .design-rules/              Apple HIG reference clone, used for UI review
├─ build/icon.png              app icon (generated by scripts/make-icon.py)
├─ crates/
│  ├─ clipfarm-core/           engine: ingest, VAD, whisper, planning, metadata,
│  │  │                        trends, refine, FFmpeg export, project store
│  │  └─ src/binaries.rs       the one place a tool path is decided
│  ├─ clipfarm-cli/            `clipfarm` command line
│  └─ clipfarm-app/            Rust desktop UI (egui/eframe)
├─ docs/
│  ├─ ARCHITECTURE.md          data flow, invariants, extension points
│  ├─ BINARIES.md              binary staging, packaging and resolution contract
│  └─ PLATFORM.md              packaging, OS prerequisites, mobile feasibility
├─ licenses/                   notices for the bundled FFmpeg/ffprobe/yt-dlp
├─ scripts/
│  ├─ binaries.manifest.json   pinned versions, assets and checksum sources
│  ├─ fetch-binaries.mjs       stage + verify + triple-rename the bundled binaries
│  └─ make-icon.py
└─ .github/workflows/          CI and installer builds
```

## Credits

- [FFmpeg](https://ffmpeg.org/) for decode, analysis and encode; [ffmpeg-next] was not
  used because subprocess orchestration gives clearer progress, cancellation and
  licensing boundaries.
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) for VOD ingestion.
- [whisper.cpp](https://github.com/ggerganov/whisper.cpp) for local word-level ASR.
- [Ollama](https://ollama.com/) for optional loopback inference.
- [egui / eframe](https://github.com/emilk/egui) for the Rust-native UI.
- [Apple Design Skill](https://github.com/dickwu/apple-design-skill) for the HIG
  reference used during design review.

## License

MIT — see [LICENSE](LICENSE).

## Publishing this repository

The working tree is a git repository with a commit on `main`. Publish it with:

```bash
gh repo create clipfarm --public --source=. --remote=origin --push
```

or:

```bash
git remote add origin git@github.com:<your-account>/clipfarm.git
git push -u origin main
```
