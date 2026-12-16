# Bundled binaries: staging, packaging and resolution

clipfarm cuts video with external tools. The installers ship them, and the
resolver finds them. This document is the contract between those three parts:

```
scripts/binaries.manifest.json   pinned version + checksum source per platform
        │
        ▼
scripts/fetch-binaries.mjs       download → verify → extract → rename
        │                        <tool>-<target-triple>[.exe]
        ▼
target/<triple>/release/         cargo-packager binaries-dir
        │
        ▼
installer                        deb / NSIS exe / dmg
        │
        ▼
crates/clipfarm-core/src/binaries.rs   override → bundled → <data>/bin → PATH
                                      yt-dlp: override → update → bundled → PATH
        │
        ├── crates/clipfarm-core/src/tools.rs   check_runtime_dependencies()
        ├── clipfarm doctor [--json]
        └── the app's startup banner + Tuning screen
```

The rule the whole thing exists to enforce: **a fresh install can start a harvest
without anyone installing FFmpeg, editing `PATH`, or reading an error message.**

## 1. What is bundled

| Tool | Windows x64 | Linux x64/arm64 | macOS arm64/x64 | Licence |
| --- | --- | --- | --- | --- |
| `ffmpeg` | BtbN GPL static | BtbN GPL static | `descriptinc/ffmpeg-ffprobe-static` | [FFMPEG-LICENSE.md](../licenses/FFMPEG-LICENSE.md) |
| `ffprobe` | same build | same build | same release | same |
| `yt-dlp` | `yt-dlp.exe` release | `yt-dlp_linux[_aarch64]` | `yt-dlp_macos` | [THIRD-PARTY.md](../licenses/THIRD-PARTY.md) |
| whisper.cpp | not bundled (see below) | not bundled | not bundled | [THIRD-PARTY.md](../licenses/THIRD-PARTY.md) |
| Ollama | not bundled (see below) | not bundled | not bundled | [THIRD-PARTY.md](../licenses/THIRD-PARTY.md) |

All of it is pinned in [`scripts/binaries.manifest.json`](../scripts/binaries.manifest.json).

### Why whisper.cpp and Ollama are detected, not shipped

- whisper.cpp publishes **no release binaries** at `v1.9.6` (source only; prebuilt
  artifacts live on nightly `bNNNN` tags). It is optional in the product — without
  it clipfarm runs VAD-only — so the entry is `"enabled": false` with a note, and
  a locally built binary can be staged in one command.
- Ollama is a **machine-wide service** with its own installer and a
  several-hundred-megabyte runtime, reached over loopback. Shipping a second copy
  inside every app installer would triplicate the product to duplicate a daemon
  the user already has.

Both have a full manifest stub, so switching either on is a manifest edit rather
than new code. Both are checked by the preflight report, so a missing one is
visible in `clipfarm doctor` and Tuning instead of a mid-harvest failure.

## 2. Staging

```bash
# host target, core profile (ffmpeg, ffprobe, yt-dlp)
node scripts/fetch-binaries.mjs

# a specific target, into the cargo-packager binaries dir
node scripts/fetch-binaries.mjs --target aarch64-apple-darwin --dest target/aarch64-apple-darwin/release

# what would be fetched, without fetching
node scripts/fetch-binaries.mjs --target x86_64-pc-windows-msvc --list

# stage a locally built whisper.cpp for a release
node scripts/fetch-binaries.mjs --target x86_64-unknown-linux-gnu --stage whisper-cli=./build/whisper-cli

# re-check what is already staged, download nothing
node scripts/fetch-binaries.mjs --verify-only
```

`pnpm binaries:fetch` / `npm run binaries:fetch` are the same thing (`package.json`
holds only these scripts and no dependencies).

The script writes `<tool>-<target-triple>[.exe]` — the same naming Tauri's
`externalBin` uses, so the files are portable between the two packagers — sets
POSIX executables to `0755`, runs each binary once to prove it works
(`ffmpeg -version` must report `libass`; `yt-dlp --version` must report the
pinned version), and writes `clipfarm-binaries.json` next to them so the installer
carries a record of exactly what it ships.

Downloads are cached in `.cache/binaries/` (git-ignored), so re-running a target
costs a hash check.

### Verification, in order of strength

1. **Upstream checksum file** — FFmpeg from BtbN/FFmpeg-Builds is verified against
   that release's `checksums.sha256`, yt-dlp against `SHA2-256SUMS`. Nothing is
   extracted before the SHA-256 matches.
2. **Pinned hash** — `source.sha256` in the manifest, for a source that publishes
   no checksum file.
3. **Recorded hash** — `scripts/binaries.lock.json`, written once with
   `--write-lock` and committed, so `--verify-only` in CI keeps checking it.
4. **Immutable release tag** — the macOS FFmpeg builds (`b6.1.2-rc.1`, a tag that
   cannot be re-uploaded) publish no checksums. The stager says so loudly and
   records what it saw. Running `--write-lock` once upgrades them to level 3;
   that is the one gap left by design rather than by accident.

`--strict` (used by the release workflow) fails an entry that has no checksum
source at all, so a new tool cannot be added without verification.

## 3. Packaging

The packager's `binaries-dir` is `target/<triple>/release`, which is where the
stager writes. The release workflow generates the `binaries` array and the
licence `resources` (cargo-packager's equivalent of Tauri's `bundle.externalBin`
and `bundle.resources`):

```toml
binaries = [
  { path = "clipfarm-app", main = true },
  { path = "clipfarm" },
  { path = "ffmpeg-x86_64-unknown-linux-gnu" },
  { path = "ffprobe-x86_64-unknown-linux-gnu" },
  { path = "yt-dlp-x86_64-unknown-linux-gnu" },
]
resources = [
  { src = "licenses/FFMPEG-LICENSE.md", target = "licenses/FFMPEG-LICENSE.md" },
  { src = "licenses/THIRD-PARTY.md", target = "licenses/THIRD-PARTY.md" },
  { src = "target/x86_64-unknown-linux-gnu/release/clipfarm-binaries.json", target = "licenses/clipfarm-binaries.json" },
]
```

Where they land:

| Format | Bundled binaries | Licence notices |
| --- | --- | --- |
| `.deb` | `usr/bin/<name>-<triple>` | `usr/lib/clipfarm/licenses/` |
| NSIS `.exe` | install root, next to `clipfarm-app.exe` | install root `licenses/` |
| `.dmg` | `clipfarm.app/Contents/MacOS/` | `clipfarm.app/Contents/Resources/licenses/` |

Triple-suffixed names are deliberate: `/usr/bin/ffmpeg` would collide with the
distribution's `ffmpeg` package and make the `.deb` uninstallable beside it.

After packaging, the workflow runs the freshly built CLI **next to the staged
files** and requires the resolver to report them as `bundled`, with `libass`
present. A release cannot be published with a broken bundle.

The `.deb` also declares the runtime libraries `eframe` needs and a clean Debian
image does not have — `libgl1`, `libwayland-client0`, `libx11-6`, `libxcursor1`,
`libxi6`, `libxkbcommon0`, `libxrandr2` — in `[package.metadata.packager.deb]
depends`, and in the workflow's generated `[deb]` block. Each one maps to a
surface:

| library | what needs it |
| --- | --- |
| `libgl1` | the GL renderer (`glow`) links `libGL.so.1` |
| `libwayland-client0` | the Wayland windowing backend |
| `libx11-6` | the X11 windowing backend |
| `libxcursor1` | custom cursors on X11 |
| `libxi6` | the X11 input extension |
| `libxkbcommon0` | keyboard handling on X11 and Wayland |
| `libxrandr2` | monitor enumeration and DPI on X11 |

The worst packaging failure is the quiet one: without those, `apt install`
succeeds, `clipfarm-app` exits on a missing `libGL.so.1`, and the user reports
the app as broken. So the workflow installs the finished `.deb` on a clean
`debian:stable-slim` image in the same step, then asserts the app binary landed
in `/usr/bin`, that a bundled `ffmpeg-<triple>` is installed, and that
`clipfarm doctor --json` reports ready there before publishing. The GUI is not
launched — a container has no display — so the CLI is the runnable proof.

The workflow also weighs the finished `.deb` against a 20 MiB floor before upload.
That floor is not packaging arithmetic, it is a loss detector: ffmpeg, ffprobe and
yt-dlp together are around 90 MB on disk, and although the `.deb` payload is
compressed, no legitimate build compresses those three binaries to a tenth of
their size. The contents check greps the file listing, which a payload that lost
its binaries during staging could pass only by accident — so the weight check is
the second, independent answer to "did the bundled tools make it into the
package". If a future change makes the package legitimately lighter (smaller
binaries, a different staging layout), the floor is raised or lowered in the
workflow and pinned by the metadata test together — a silent edit to either
fails `npm run verify:node`.

The two copies of that metadata are held together by `npm run verify:node`:
`scripts/test-installer-metadata.mjs` reads the manifest and the workflow and
fails when the `.deb` depends lists disagree, when the category or macOS floor is
missing from either, when `license-file` names a file that is not there, when the
clean-image smoke step stops checking the app binary, the bundled `ffmpeg-<triple>`
or the doctor report, when the recorded summary or the DMG floor check is
weakened, when the container pins an emulated `--platform`, when a runtime
dependency is not explained here, when the three WinGet manifests drift from
their `ManifestType` or the pinned `ManifestVersion: 1.6.0`, when the installer
manifest stops naming the release artifact `clipfarm-app_<version>_x64-setup.exe`,
or when the README's release tag has no consistent WinGet manifests. The same
test also pins the `.deb`'s own pre-upload checks — the contents listing must
still name every bundled tool and `FFMPEG-LICENSE.md`, and the package must
stay heavier than the 20 MiB floor that would catch a silently lost binary —
and holds the rebuilt package to the smoke test: the rebuild step must still
write `dist/clipfarm-<target>.deb`, delete the packager's own `.deb` output, and
run before the clean-image test that installs the file the glob resolves to.

The bundle identity `app.clipfarm.desktop` is written in three places that must
agree: the packager metadata's `identifier` in both copies (the manifest and the
workflow's generated config), and the finished `.app`'s `Info.plist`, which the
release reads back and refuses anything else before upload.

## 4. Resolution at runtime

`crates/clipfarm-core/src/binaries.rs` is the only place a tool path is decided.For most tools, lookup order is:

1. **Explicit override** — `CLIPFARM_FFMPEG`, `CLIPFARM_FFPROBE`,
   `CLIPFARM_YTDLP`, `CLIPFARM_WHISPER`, `CLIPFARM_OLLAMA` (the `…_PATH` spelling
   also works), or the matching field in `<data>/config.json` written by Tuning.
2. **Bundled copy** — beside the app binary. macOS:
   `clipfarm.app/Contents/MacOS/`, then `Contents/Resources/bin`; Windows and
   Linux: the install directory, then `binaries/` and `bin/` inside it.
3. **Managed sidecar** — `<data>/bin`.
4. **`PATH`**.

`yt-dlp` checks an explicit override, then the verified update in `<data>/bin`,
then its bundled copy and `PATH`. This lets `clipfarm update-ytdlp` update a native
installation without replacing or modifying installer-owned files.

The bundled directory is *scanned*, not guessed: any file named `ffmpeg` or
starting with `ffmpeg-`/`ffmpeg_` counts. A new target triple, a renamed asset or
a portable drop-in therefore needs no code change. `ffprobe` additionally looks
in the directory of the `ffmpeg` that was actually resolved, so a portable pair
that lives somewhere unusual still works.

`<data>/models/*.bin` is searched for whisper weights, preferring English-only and
smaller models.

## 5. Diagnosing a miss

```bash
clipfarm doctor          # table: tool, resolved version, origin, hint
clipfarm doctor --json   # the same report as JSON, for CI and bug reports
```

The report is `tools::check_runtime_dependencies(&config)` — a function that
never fails, so it can run at startup before anything is spawned. It returns:

- `ready` — are `ffmpeg` **and** `ffprobe` resolvable;
- `tools` — every tool, its path, version and origin (`bundled`, `managed`,
  `PATH`, `config`);
- `capabilities` — the FFmpeg version line, `libass`, and the best hardware H.264
  encoder this machine can actually open (probed with a 16×16 one-second encode,
  so a container that advertises NVENC it cannot use reports no hardware rather
  than failing at export);
- `problems` — actionable sentences, each naming the directories that were tried
  and the environment variable that fixes it;
- `searched` — every candidate path;
- `environment` — the OS, architecture, data directory and config path, so a report
  pasted into an issue says where the resolver looked.

The app runs the same check on startup. While a required tool is missing it shows
a banner above every room with the reason, the paths it looked at, and a
**Re-check tools** button; Tuning shows the full table and the capability line.
The comment field of `doctor --json` now includes an `environment` block (os, arch,
data dir, config path) so a pasted report says where the resolver looked.

CI caches the download cache (`.cache/binaries`) with a key taken from the manifest
hash, so an unchanged pin stops paying for ~150 MB on every run. Two workflows do
the steps a phone cannot:

- **`format`** (`.github/workflows/format.yml`) runs `cargo fmt` on every push to
  `main` and commits the result (`Apply cargo fmt [skip fmt]`), so the `fmt --check`
  gate stops failing on hand-written Rust.
- **`binaries lock`** (`.github/workflows/binaries-lock.yml`, run from the Actions
  tab) stages every pinned target, records the SHA-256 it verified (or observed, for
  the sources that publish no checksum file) in `scripts/binaries.lock.json` and
  commits it. After that one run, the release workflow's "The staged hashes still
  match the lock" step protects every future download.

The release workflow then re-checks the staged hashes against the lock when one is
committed, asserts the finished `.deb` is heavy enough to contain the binaries, writes
`SHA256SUMS` for release assets, and publishes GitHub build provenance attestations. Verify
local downloads with `sha256sum -c SHA256SUMS` and `gh attestation verify <asset> --repo shycodelix/clipfarm`.
Dependabot watches the Rust crates and the workflow actions; the pinned runtime
binaries are deliberately not in Dependabot, because they are bumped in the manifest
with their checksums.

`clipfarm repair` copies every tool the resolver found into `<data>/bin` (via
`binaries::adopt_all`), so a working setup survives the app being moved,
reinstalled or upgraded. Already-managed copies are left alone. `clipfarm doctor
--fix` does the same first, then reports — one command from "found on PATH" to a
portable setup.

## 7. Keeping yt-dlp current

The installer pins a release, but feeds change under it. `clipfarm update-ytdlp`
asks GitHub for the newest release, finds the standalone asset for this platform
(`yt-dlp_linux`, `yt-dlp_linux_aarch64`, `yt-dlp_macos`, `yt-dlp.exe`), reads that
release's `SHA2-256SUMS`, downloads the bytes and compares them with
`updates::sha256` (the hash is computed in-tree: one text file and one binary, no
cryptography dependency). A platform with no standalone build, a release with no
checksum line, or a mismatch is refused and nothing is written. The verified copy
goes into `<data>/bin`, which the `yt-dlp` resolver checks before the installer-bundled
copy and `PATH`, and is run once so a broken download cannot become the tool clipfarm uses.

`clipfarm prune` deletes previews and only UUID-named `clipfarm-<uuid>` work folders (projects,
downloaded media and exports stay). `--dry-run` reports the files and estimated bytes without
changing anything; `--older-than-days N` keeps newer generated files and work folders.


## 6. Whisper weights on demand

`clipfarm models` shows the model the resolver sees; `clipfarm models --download`
fetches `ggml-base.en.bin` into `<data>/models` (`models::download`, written to a
`.part` name and only renamed once a plausible size arrived, so the resolver never
trusts half a model). That is the one click that turns optional captions on without
putting hundreds of megabytes in every installer.

## 8. Patterns adapted from the reference projects

| Reference | Pattern taken | Where it lands |
| --- | --- | --- |
| [`zidniryi/cutvii`](https://github.com/zidniryi/cutvii) | pinned binary manifests with SHA-256 verification, staged fetch script, `env → bundled → PATH` resolution, bundled licence notices | `scripts/binaries.manifest.json`, `scripts/fetch-binaries.mjs`, `crates/clipfarm-core/src/binaries.rs`, `licenses/` |
| [`GrepCut/OpenClipper`](https://github.com/GrepCut/OpenClipper) | local-first pipeline with the Rust engine owning every stage and the UI only rendering state | the preflight report is the only thing the UI reads; no tool discovery in `app.rs` |
| [`nirvagold/stream-clipper`](https://github.com/nirvagold/stream-clipper) | FFmpeg driven through subprocesses with explicit error/progress reporting instead of silent failure | `Lookup::diagnostic`, `Preflight::problems`, `clipfarm doctor` exit code |
| [`jaimitus/ClipFlow`](https://github.com/jaimitus/ClipFlow) | hardware-encoder awareness and clean native installer targets | `capabilities().hardware_encoder` (VideoToolbox / NVENC / QSV / AMF, probed) and the deb/NSIS/dmg matrix in `.github/workflows/release.yml` |

clipfarm is an egui + cargo-packager app, not Tauri, so the Tauri-specific pieces
of those projects map onto their equivalents: `bundle.externalBin` → the
packager's `binaries` array, `bundle.resources` → `resources`, a `#[tauri::command]`
→ `tools::check_runtime_dependencies()` called directly by the egui startup path,
and capabilities/permissions → nothing, because a native app that spawns
processes has no IPC surface to scope.
