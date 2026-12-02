# FFmpeg licence notice (bundled binaries)

clipfarm ships a prebuilt **FFmpeg** and **ffprobe** inside every native installer
so no end user has to install or configure FFmpeg by hand. Neither binary is
linked into clipfarm: both run as separate processes that clipfarm orchestrates,
which is why clipfarm itself stays MIT-licensed while the bundled binaries keep
their own licences.

## What is bundled

| Platform | Build | Licence |
| --- | --- | --- |
| Windows (x86_64) | BtbN/FFmpeg-Builds static **GPL** build (`ffmpeg-n<series>-latest-win64-gpl`) | GPL-2.0-or-later (FFmpeg) with GPL-2.0 components (libx264) and ISC (libass) |
| Linux (x86_64) | BtbN/FFmpeg-Builds static **GPL** build (`ffmpeg-n<series>-latest-linux64-gpl`) | GPL-2.0-or-later (FFmpeg) with GPL-2.0 components (libx264) and ISC (libass) |
| macOS (arm64, x86_64) | `descriptinc/ffmpeg-ffprobe-static` release `b6.1.2-rc.1` | as published for that release (see its release page and the `darwin-*.LICENSE` assets) |

The exact release, asset pattern and SHA-256 source of every staged binary are
pinned in [`scripts/binaries.manifest.json`](../scripts/binaries.manifest.json);
`node scripts/fetch-binaries.mjs --list` prints the current plan, and the build
refuses to package an FFmpeg that does not report `libass`.

The GPL variant is deliberate: burning captions into a rendered clip needs
libass, and the static builds with libass also carry libx264. The alternative is
an LGPL build with no libx264 and no burned-in captions, which would push every
user into a Homebrew/apt/choco install — the failure mode this bundling exists to
remove.

## Obligations

Distributing a GPL build of FFmpeg alongside clipfarm means:

- this notice, and the FFmpeg `COPYING.GPLv2` text, travel with the binaries
  (they are packaged as installer resources under `licenses/`);
- the corresponding source of the exact build is available from the upstream
  release the manifest pins (links below);
- anyone may rebuild or replace the bundled copy: the resolver accepts a
  `CLIPFARM_FFMPEG` override, a copy in `<data>/bin`, or an FFmpeg already on
  `PATH`, in that order after the bundled one.

## Sources

- FFmpeg project — <https://ffmpeg.org/> · source: <https://ffmpeg.org/download.html>
- FFmpeg GPL licence text — <https://www.gnu.org/licenses/old-licenses/gpl-2.0.html>
- BtbN/FFmpeg-Builds (Windows + Linux static builds) — <https://github.com/BtbN/FFmpeg-Builds>
- descriptinc/ffmpeg-ffprobe-static (macOS builds) — <https://github.com/descriptinc/ffmpeg-ffprobe-static>
- libass (ISC) — <https://github.com/libass/libass>
- libx264 (GPL-2.0) — <https://www.videolan.org/developers/x264.html>

## Removing the bundled copy

Build or package without FFmpeg by running the stager with `--skip ffmpeg --skip
ffprobe`, or package on a machine where `target/<triple>/release` holds no
`ffmpeg-*` files. The app then falls back to `<data>/bin` and `PATH`, and
`clipfarm doctor` reports where it looked.
