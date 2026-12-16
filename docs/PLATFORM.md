# Platform, packaging and mobile feasibility

## Desktop targets

| Target | UI status | Packaging | Runtime prerequisites |
| --- | --- | --- | --- |
| macOS 12+ (arm64, x86_64) | egui/eframe, Metal/GL via `glow` | `.dmg` via cargo-packager | FFmpeg, ffprobe, yt-dlp bundled; optional whisper.cpp/Ollama |
| Windows 10+ (x64, arm64) | egui/eframe, Direct3D/GL | `.msi` / NSIS `.exe` | FFmpeg, ffprobe, yt-dlp bundled; optional tools |
| Linux (x64, arm64) | egui/eframe, X11/Wayland, GL | `.deb`, `.AppImage` | FFmpeg, ffprobe, yt-dlp bundled; `libxkbcommon`, Wayland/X11 libs for the window |

clipfarm bundles **FFmpeg, ffprobe and yt-dlp** inside the Linux, Windows and macOS
installers (as external binaries shipped by cargo-packager). Most tools resolve explicit
config overrides, then the bundled copy, `<data>/bin` and `PATH`; a verified yt-dlp update
in `<data>/bin` takes precedence over its bundle. The app still diagnoses missing or
misconfigured tools in **Tuning** and with `clipfarm doctor`, which also works when nothing
is installed. The staging, packaging and resolution contract is in
[BINARIES.md](BINARIES.md).

**What is bundled:**

| Platform | FFmpeg + ffprobe | yt-dlp | Licence notices |
| --- | --- | --- | --- |
| Windows (x64) | BtbN/FFmpeg-Builds static **GPL** build (libass, libx264) | `yt-dlp.exe` release | `licenses/` in the install root |
| Linux (x64, arm64) | BtbN/FFmpeg-Builds static **GPL** build (libass, libx264) | `yt-dlp_linux[_aarch64]` | `usr/lib/clipfarm/licenses/` |
| macOS (arm64, x64) | `descriptinc/ffmpeg-ffprobe-static` release `b6.1.2-rc.1` | `yt-dlp_macos` | `clipfarm.app/Contents/Resources/licenses/` |

Everything is pinned in [`scripts/binaries.manifest.json`](../scripts/binaries.manifest.json)
and staged by `scripts/fetch-binaries.mjs`, which renames each file to
`<tool>-<target-triple>[.exe]`, marks POSIX copies executable, and verifies it before
packaging:

- FFmpeg and yt-dlp are checked against the SHA-256 file published with the exact
  release they come from, and the build fails on a mismatch;
- the macOS FFmpeg builds publish no checksums, so they are pinned by an immutable
  release tag and their hashes are recorded once with `--write-lock`; `--strict`
  refuses any entry that has no verification source at all;
- the staged FFmpeg must report `libass`, and the freshly built CLI then has to
  resolve every tool as `bundled` next to the staged files, or the release stops.

**What is still optional (detected, not bundled):**

- whisper.cpp binary + model weights — the current release publishes source only, and
  the weights are hundreds of megabytes. clipfarm runs VAD-only without them, and a
  locally built binary can be staged with
  `node scripts/fetch-binaries.mjs --stage whisper-cli=./whisper-cli`.
- Ollama / local LLM — a machine-wide service on loopback with its own installer. The
  resolver and the preflight check find it and report where they looked; it is never
  duplicated inside the app installer.

Both entries exist in the manifest with `"enabled": false` and a note, so turning one
on is a manifest edit rather than new code.

### Linux build prerequisites

```bash
sudo apt install build-essential pkg-config libxkbcommon-dev libwayland-dev libx11-dev
```

`eframe` with the `glow` backend uses the system GL driver. On a machine without a GPU,
Mesa's software rasterizer is sufficient; the UI is not doing video compositing.

### Packaging

`crates/clipfarm-app/Cargo.toml` contains `[package.metadata.packager]` for
[cargo-packager](https://github.com/crabnebula-dev/cargo-packager). Build installers
locally or in CI.

The metadata is what the native installer shows and needs, not decoration: the
`category = "Video"` entry is the GNOME desktop category and the macOS
`LSApplicationCategoryType`, `long-description` is the text the `.deb` and the
bundle display, `license-file` points at the MIT licence, and
`[package.metadata.packager.deb] depends` lists the X11/Wayland/GL libraries
`eframe` needs at runtime. A `.deb` without those depends installs on a clean
machine and the window never opens, so the release workflow generates the same
`[deb]` block it builds with.

### Local packaging

```bash
cargo build --release -p clipfarm-app
cargo install cargo-packager --locked

# Linux
cargo packager --release -p clipfarm-app -f deb     # produces dist/*.deb

# macOS (run on macOS)
cargo packager --release -p clipfarm-app -f dmg     # produces dist/*.dmg

# Windows (run on Windows)
cargo packager --release -p clipfarm-app -f nsis    # produces dist/*.exe

# Version is read from CARGO_PACKAGER_VERSION (or the app manifest) and used for the
# package/version metadata. In CI it is set explicitly so the workflow and local builds
# agree.
CARGO_PACKAGER_VERSION=0.2.0 cargo packager --release -p clipfarm-app -f dmg
```

### What the packageers produce

| Platform | Format | Tooling | Install scope |
| --- | --- | --- | --- |
| macOS | `.dmg` | cargo-packager (NSIS-less macOS bundle into a DMG) | Drag to Applications (per-user app bundle) |
| Windows | `.exe` NSIS installer | cargo-packager + NSIS | Per-user install; optional CLI shortcut |
| Linux | `.deb` | cargo-packager + dpkg | System package (requires sudo) |

Each installer ships the `clipfarm-app` binary and a desktop integration entry. The CLI
binary (`clipfarm`) is included where the packaging step includes it; per-platform
placement details are in the macOS DMG and Windows installer sections below.

### Windows installer (NSIS)

The Windows package is an NSIS installer produced by cargo-packager. The app bundle, CLI
binary, shortcuts and per-user install mode are configured in
`crates/clipfarm-app/Cargo.toml` under `[package.metadata.packager]`. The release workflow
smoke-installs the generated installer, runs the installed CLI's bundled-tool check, then
silently uninstalls it.

Current Windows behavior (tuned for a self-contained, user-scoped install):

- **Install mode:** per-user install (`currentUser`), so it does not require administrator
  rights unless the user chooses a system-wide location.
- **Shortcuts:** a Start menu entry (`clipfarm`) and a Desktop shortcut are created; the
  app and CLI can be launched from there.
- **CLI placement:** the CLI binary is included in the install and can be opened from the
  Start menu. Workflow and install profile can be adjusted to also offer a PATH-friendly
  choice; by default the installer does not modify machine PATH, so `clipfarm` is easiest
  to run from the shortcut, the Start menu, or the install directory.
- **Uninstaller:** the NSIS install registers an entry in Add/Remove programs and an
  uninstaller that removes the app, CLI, shortcuts and install directory when invoked.
- **WinGet:** a versioned, hash-pinned manifest is checked in at
  `packaging/winget/` for v0.2.1. Each tagged release also emits fresh WinGet manifest
  files from the packaged installer; submission to the community `winget-pkgs` source is
  still a maintainer action, so the package is not yet discoverable with `winget install`.

### macOS DMG

The macOS DMG is a drag-to-Applications image. It does not include a system-wide CLI
install or an installer script beyond the app bundle itself. To also make `clipfarm` CLI
available on PATH on macOS you can either:

- add a post-install script to the DMG that symlinks or copies the CLI into a PATH
  location chosen by the user, or
- install the release's generated Homebrew Cask in a tap.

The release workflow emits a hash-pinned Cask file only when both Apple-silicon and Intel
DMGs are present. The current `v0.2.1` release has no DMG, so it cannot yet supply a usable
Cask. A Homebrew tap still needs to be created and the generated Cask submitted there; no
separate tap repository or third-party package listing is created automatically.

### Linux `.deb`

The `.deb` installs the app and a desktop entry. Whether the CLI is placed on PATH depends
on the packager profile; the current profile installs the app and puts the binary in the
package so it is available from the install location and the terminal, and registers a
desktop file and icon.

This package was exercised end to end in this repo: a 5.0 MB
`clipfarm-app_0.2.0_amd64.deb` with a stripped binary, `ar`-valid control and data
archives, a desktop entry, a 1024px icon, and no unresolved shared libraries.

> Container note: cargo-packager writes the running UID into the `ar` header, whose
owner field is six digits. If your build container uses an oversized UID, package inside
`unshare -r` or on the host/CI, otherwise `dpkg-deb` reports a corrupt archive.

### Versioning

Package version is derived from the git tag in CI (`v0.2.0` -> `0.2.0`) so the installer
version matches the release. On `workflow_dispatch`, leave `release_version` blank for
`0.0.0-dev` artifacts, or enter a version such as `0.2.2` to build and publish that
version from the selected ref. The release workflow creates the matching `v0.2.2` tag when
needed and attaches installers plus hash-pinned package-manager manifests. Local builds use
whatever `CARGO_PACKAGER_VERSION` you set, or fall back to the workspace version.

### Signing, notarization and distribution

Signing and notarization secrets are intentionally not committed. The release
workflow consumes them when they exist and skips them, loudly, when they do not, so
an unsigned build still succeeds today.

| Secret | What it unblocks |
| --- | --- |
| `APPLE_SIGNING_IDENTITY` | signs the macOS `.app`/`.dmg` (`macos.signing-identity`) |
| `APPLE_ID`, `APPLE_APP_PASSWORD`, `APPLE_TEAM_ID` | `notarytool submit --wait` + `stapler staple` for the `.dmg` |
| `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | imports the `.pfx` into the runner's certificate store |
| `WINDOWS_CERTIFICATE_THUMBPRINT` | signs the NSIS installer (`windows.certificate-thumbprint` + `digest-algorithm`) |

The steps print `●` when they ran and `○` with the reason when they were skipped,
so a release log says exactly how an installer was signed.

- **macOS:** add `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_APP_PASSWORD` and
  `APPLE_TEAM_ID` as repository secrets; the workflow fills
  `macos.signing-identity` and runs `notarytool` + `stapler` itself. Until then the
  DMG is unsigned and not notarized. Before upload, a release step mounts the
  finished DMG and refuses it unless the `.app`'s `Info.plist` declares the
  `12.0` floor and a licence file is inside the bundle.
- **Windows:** add `WINDOWS_CERTIFICATE` (base64 `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD`
  and `WINDOWS_CERTIFICATE_THUMBPRINT`; the workflow imports the certificate and
  fills the NSIS signing fields. Until then the NSIS installer is unsigned. The
  smoke test records the installed package's version in the job summary — and
  refuses it unless it matches the version the artifact's file name carries.
- **Both:** before upload the workflow proves what it built — the `.deb` installs
  and runs on a clean Debian image, with its resolved `Depends` and the installed
  package name and version written to the job summary, and the DMG's
  `LSMinimumSystemVersion`, `CFBundleIdentifier` and licence file are read back
  out of the finished image. The runtime libraries are mapped one by one to the
  surface that needs them in [docs/BINARIES.md](BINARIES.md#3-packaging).
- **Linux:** `.deb` does not require code signing for installation, but you may want to
  upload to a PPA or package repository if you want `apt` fetches to verify the package.

### CI workflow

The release workflow in `.github/workflows/release.yml` runs on any tag matching `v*` and
on `workflow_dispatch`. Leave its `release_version` input blank for development artifacts,
or supply a version such as `0.2.2` to publish the selected ref as `v0.2.2`. For each
platform/target/format in the matrix it:

1. checks out the repo,
2. installs the Rust toolchain, `cargo-packager`, and NSIS on Windows,
3. installs platform prerequisites (windowing libs; no system FFmpeg on purpose),
4. builds `clipfarm-cli` and `clipfarm-app` in release mode for the target,
5. stages and verifies the bundled runtime binaries with
   `node scripts/fetch-binaries.mjs --target <triple> --dest target/<triple>/release --strict`,
6. runs `target/<triple>/release/clipfarm doctor --json` next to the staged files and
   fails the release unless every required tool resolves as `bundled` with `libass`,
7. runs `cargo packager` for the chosen format into `dist/`, with the binaries and the
   licence notices in the generated `Packager.toml`,
8. smoke-installs the Windows NSIS package, checks the installed CLI finds the bundled tools,
   and verifies silent uninstall,
9. uploads `dist/` as a workflow artifact named `clipfarm-<format>-<target>`. The tagged
   release then receives hash-pinned WinGet manifests and, when both DMGs exist, a Homebrew
   Cask file.

The macOS legs are marked `optional` in the matrix: they build and attach when a macOS
runner is available, and an unavailable runner no longer blocks the Windows and Linux
installers or the release itself.

For a tag run or a versioned `workflow_dispatch`, the `attach` job downloads all installer
artifacts, flattens them into one directory, generates manifests from the packaged files,
writes SHA-256 checksums, attests the release assets, and creates or updates the matching
GitHub Release. Development-only dispatches publish workflow artifacts without creating a release.


### Verification status

GitHub Actions on `main` is the standing verification path
([.github/workflows/ci.yml](../.github/workflows/ci.yml)): formatting and manifest
checks, Clippy plus the workspace tests on Linux and Windows, the real-FFmpeg pipeline
test, the synthetic media profile with a two-run comparison, and the bundled-binary
resolver against the staged binaries the installers ship. Earlier development passes
also drove the CLI end-to-end against a real FFmpeg build (doctor, ingest, plan,
refine, raw export, 1080×1920 render) and rendered the UI headlessly (Xvfb + Mesa
software GL, 1440×900) into `docs/screenshots/`; that pass caught and fixed a real
layout leak — the clips inspector inherited a horizontal layout and ran off-screen —
and invisible slider rails. The integration fixtures live in
`crates/clipfarm-core/tests/ffmpeg_pipeline.rs`.
- A real window manager, HiDPI scaling, keyboard focus, file pickers and GPU drivers
  still need a manual pass on macOS, Windows and a desktop Linux session.
- Screenshot mode is a verification aid, not a shipping feature:
  `clipfarm-app --screenshot out.png [--light] [--project <id>] [--prefill <text>]`
  renders one frame and exits. It is how the README images were produced.
- Whisper.cpp, a whisper model and Ollama were not installed, so those paths were
  exercised only through their parsers, guards and graceful-degradation branches.

## Binary strategy

| Component | How clipfarm uses it | Why |
| --- | --- | --- |
| FFmpeg / ffprobe | subprocess, JSON and `-progress` parsing | No C build/link burden, exact cancellation, LGPL/GPL boundary stays with the user's build, hardware encoders appear automatically |
| yt-dlp | subprocess | Moves faster than any binding; format churn is its problem |
| whisper.cpp | subprocess, JSON output | Avoids shipping models and native build scripts; works with the user's existing build |
| Ollama | localhost HTTP | One loopback request format, no SDK, easy to replace with llama.cpp server |

## Mobile feasibility

**Recommendation for v1: do not ship Android or iOS yet.** The engine is portable Rust,
but the product assumptions are desktop-shaped:

- **UI:** `eframe/egui` has no supported Android/iOS path upstream; a mobile UI would be
  a separate renderer (android-activity + egui is experimental, iOS needs a custom
  winit backend). That is a rewrite of the app crate, not a rebuild.
- **FFmpeg:** cross-compiling per ABI is routine, but hardware encode/decode and file
  access need platform glue; iOS forbids spawning arbitrary subprocesses, so the
  subprocess architecture must become an in-process library there.
- **yt-dlp:** depends on a Python runtime and subprocess execution; not viable on iOS,
  fragile on Android.
- **Storage and thermals:** a 2-hour VOD plus intermediates is a poor fit for phones;
  a cloud-free clipping pass is CPU-heavy and will throttle.
- **Distribution:** Apple's rules around downloading/processing third-party video and
  model weights add review risk.

A realistic mobile plan is later and narrower: share clips into the app for **review and
refinement** (Rust core compiled as a library), with ingest/processing on desktop, or a
remote self-hosted compute node. The project JSON is already portable and would be the
sync unit.


## Accessibility and keyboard checklist

The app cannot be driven by a screen reader on a headless CI runner, so this is the
maintainer pass that CI cannot replace. Run it once per release on a machine with a
display, in both themes:

1. **Reach everything with the keyboard only.** `⌘/Ctrl+K` palette, `Tab` through the
   farm fields, the clip grid, the inspector and the bottom bar. Nothing should need a
   drag: `Alt+↑/↓` reorders, the trim sliders take arrow keys, and the frame slider
   takes arrows too.
2. **See where focus is.** Every focused control draws a visible focus ring on both
   surfaces; report any control whose ring disappears against `card` or `card_alt`.
3. **Hear what changed.** With a platform screen reader running, confirm a toast is
   announced after keep/reject (`K`/`R`), copy post (`C`), export and stop, and that the
   clip selection change is announced with its position in the filtered list.
4. **Read the copy sheet without colour.** The post counts and any "trimmed to fit"
   chip must be legible as text alone, not only as an amber tint.
5. **Stop what is running.** `Esc` stops the job, dismissal order is overlay → palette →
   toast, and the Stop button says the same thing as the shortcut.
6. **Check contrast on the small type.** The 10.5–11 pt labels (`faint` on `card`) are
   the ones most likely to fail; measure them rather than eyeballing.
7. **Check the newer surfaces.** Toast cards top-right dismiss on a click and announce
   status/error to a screen reader; the ⌘K palette keeps its last query with a working
   Clear; the bottom bar's "~Ns left" estimate is legible in both themes; the loading
   thumbnail placeholder announces which clip it waits for; the job bar's stage chip
   reads as text alone.
8. **Check the newest surfaces.** The sidebar names each room's `⌘1`–`⌘4`, the app
   reopens in the room it was left in (`--screen` still wins), the raw/render buttons
   announce "stream copy" and the chosen quality, the quality selectors announce the
   export preset, strip frames announce their clip title, harvest-queue rows announce
   their position and source, the In/Out and frame sliders announce their bounds, the
   clips search field and the `⌘K` query announce what they narrow, and `clipfarm
   observe --clear` deletes the local log in both its JSON and plain-table paths.

Record the build, OS, theme and any failure in a release issue; automated runs only
prove that the code compiles (see [Verification status](#verification-status)).
