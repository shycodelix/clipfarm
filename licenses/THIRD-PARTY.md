# Third-party notices (bundled and optional binaries)

clipfarm is MIT-licensed (see [`LICENSE`](../LICENSE)). The binaries listed here
are separate programs that clipfarm runs as child processes — nothing is linked
into clipfarm's own executable. Each keeps its own licence terms.

| Component | Shipped in the installer? | Licence | Source |
| --- | --- | --- | --- |
| FFmpeg / ffprobe | yes, on Windows, Linux and macOS | GPL-2.0-or-later (builds used include libx264 GPL-2.0 and libass ISC) | <https://ffmpeg.org/download.html> · see [`FFMPEG-LICENSE.md`](FFMPEG-LICENSE.md) |
| yt-dlp | yes, on Windows, Linux and macOS | Unlicense (with MIT/ISC components, see its `THIRD_PARTY_LICENSES.txt`) | <https://github.com/yt-dlp/yt-dlp> |
| whisper.cpp | no — optional, detected at runtime | MIT | <https://github.com/ggml-org/whisper.cpp> |
| whisper model weights (`ggml-*.bin`) | no — downloaded by the user into `<data>/models` | as stated by the model publisher | <https://huggingface.co/ggerganov/whisper.cpp> |
| Ollama | no — optional, machine-wide service on loopback | MIT | <https://github.com/ollama/ollama> |
| egui / eframe | linked into the app | MIT / Apache-2.0 | <https://github.com/emilk/egui> |

## Why whisper.cpp and Ollama are not in the installer

- **whisper.cpp** publishes no downloadable binaries at its current release
  (`v1.9.6` ships source only; prebuilt artifacts live on nightly `bNNNN` tags).
  Building and staging it is one command when you have a build:
  `node scripts/fetch-binaries.mjs --target <triple> --stage whisper-cli=./whisper-cli`.
  clipfarm works without it (VAD-only clips, no word-level captions).
- **Ollama** is a machine-wide server with its own installer and a runtime of
  several hundred megabytes. Duplicating it inside clipfarm would triple the
  installer to reimplement a service the user already has. clipfarm only talks to
  it over loopback (`http://127.0.0.1:11434`), so the resolver and the preflight
  check detect it and say where it looked.

Both are listed in `scripts/binaries.manifest.json` with `"enabled": false` and a
note, so switching either one on is a manifest edit, not new code.

## Replacing a bundled binary

`clipfarm doctor` prints the resolved path and origin of every tool. To use your
own build:

1. set `CLIPFARM_FFMPEG` / `CLIPFARM_FFPROBE` / `CLIPFARM_YTDLP` /
   `CLIPFARM_WHISPER` / `CLIPFARM_OLLAMA` to an absolute path, or
2. drop the binary in `<data>/bin` (macOS: `~/Library/Application Support/clipfarm/bin`,
   Windows: `%APPDATA%\clipfarm\bin`, Linux: `~/.local/share/clipfarm/bin`), or
3. install it on `PATH` and remove the bundled copy from the install.

Resolution order: environment/config override, bundled copy, `<data>/bin`, `PATH`.
