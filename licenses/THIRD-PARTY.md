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
| faster-whisper (optional transcriber) | no — user-installed | MIT | <https://github.com/SYSTRAN/faster-whisper> |
| WhisperX (optional word alignment) | no — user-installed | BSD | <https://github.com/m-bain/whisperX> |
| silero-vad (optional ONNX VAD) | no — user-installed model | MIT | <https://github.com/snakers4/silero-vad> |
| ONNX Runtime (optional vision models) | no — not linked yet | MIT | <https://github.com/microsoft/onnxruntime> |

## Adopted-source notices (code copied under MIT/Apache/BSD/Unlicense only)

Every file adopted from another project carries its source URL, licence name
and author below. Ideas from AGPL/noncommercial/paid-licence projects
(reelsaw, neonclipping, supoclip, Remotion) were reimplemented, never copied —
see [`../docs/RESEARCH.md`](../docs/RESEARCH.md).

| Source URL | Licence | Author | What was taken |
| --- | --- | --- | --- |
| <https://github.com/ghost1412/shortsflow> | MIT | ghost1412 | MCP-ready job shape, per-clip note + fix pattern (ideas; Python not copied) |
| <https://github.com/fralapo/clippyme> | MIT | fralapo | still-camera-in-shot rule, resumable jobs, contain fallback (ideas) |
| <https://github.com/jameselle/clipper> | MIT | jameselle | QA contract: word survival, loudness, silence gates (`qa.rs`, ideas + thresholds) |
| <https://github.com/mehbul/chopify> | MIT | Mehbul Islam | resumable checkpoints, layered brand presets, SRT-edit contract (ideas) |
| <https://github.com/GrepCut/OpenClipper> | MIT | GrepCut | layout decision reasons retained, shot-cut tracker resets (ideas) |
| <https://github.com/WyattBlue/auto-editor> | Unlicense | WyattBlue | keep/cut label + margin model for dead-air floor (ideas) |

## licences.txt

The same adopted-source table is mirrored in [`licenses.txt`](licenses.txt)
for packagers that read a flat text file.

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
