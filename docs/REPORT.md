# Autoclipper report — continuation session, 2026-12-12

## 1. Research, in short

Full per-project record: `docs/RESEARCH.md`. Summary of what gave what:

| Project | Licence | Took |
| --- | --- | --- |
| ghost1412/shortsflow | MIT | MCP-ready job shape, per-clip note + fix pattern, fallback chain as a contract |
| fralapo/clippyme | MIT | Resumable long jobs, still-camera-in-shot rule, contain fallback as a first-class mode |
| jameselle/clipper | MIT | The QA contract: word survival ≥90%, loudness, silence, rotation; transcript cache per source |
| mehbul/chopify | MIT | Resumable stage checkpoints, layered brand presets, SRT-edit contract, audio-first evidence scoring |
| GrepCut/OpenClipper | MIT | Layout decision reasons retained in the job file, shot-cut tracker resets, batch queue |
| WyattBlue/auto-editor | Unlicense | Keep/cut labels, dead-air margin model |
| iamajmeena/neonclipping | **AGPL-3.0** | Study only — audio-first loudness-jump scoring *idea*, reimplemented (no code, no constants) |
| osbytes/reelsaw | AGPL-3.0 | Study only — checkpoint-per-stage idea |
| FujiwaraChoki/supoclip | noncommercial custom | Study only — not FOSS |
| ColinGPT9/clips-studio | Apache-2.0 (brief said AGPL; verified otherwise) | Study only this pass |
| Remotion | paid company licence | Rejected — captions drawn by our own ASS/libass renderer |

Corrections to the original brief, verified against the repos: there is no
Tauri shell and no `88900af` desk-plugin commit in clipfarm history; the app
is egui/eframe + cargo-packager and the pipeline was built there. avante has
no pre-existing model router; the router contract is specified in
`apps/web/ENGINE_MEDIA_CONTRACT.md` and implemented in clipfarm-core
(`router.rs`) and `@avante/score`.

## 2. Pipeline, stage by stage

1. **Ingest** — local file copied at full resolution, or yt-dlp download
   (`bv*[height<=1080]+ba` — see go-next: the height cap is a deviation from
   "master at full resolution" for URL ingest).
2. **Audio first** — energy VAD (streaming PCM, never whole-file in memory)
   plus `audio::score_pcm` hotspots: loudness jumps scored against the
   recording's own median baseline, before any transcription. Segment peaks
   feed the scorer as a recorded "raised voice" reason.
3. **Transcribe** — whisper.cpp with `--max-len 1 --split-on-word` for
   word-level timestamps; cached per source (`transcript.json`), a rerun
   never pays twice. No whisper configured → VAD-only planning, stated in
   the report, never silent.
4. **Pick moments** — 3–8/hour (target scaled by duration, clamped), 20–60 s,
   edges snapped to word/silence boundaries, every pick stores its score
   reasons and the resolved model record (lane, model, effort) from the
   router. Effort: high for score.
5. **Cut** — `silence_cuts` removes the middle of word gaps longer than the
   user's silence floor (default 0.6 s), never a word.
6. **Reframe** — native-resolution crop rect (`Aspect::crop_rect`, even-
   trimmed, never scaled), focus from the energy-window centre with a
   full-frame fallback; the reason is recorded per clip
   (`reframe_reason`). **Not** face/active-speaker tracking — no detector is
   wired in; see go-next.
7. **Captions** — `pop_lines` (≤5 words/line clamp, 4 used), ASS karaoke
   (`{\kf}` per word) burned via libass, safe-area gate in QA, contrast
   measured against the frame, never assumed white.
8. **Loudness + QA** — loudnorm to the platform target (TP −1.5), then
   measured QA: word survival vs transcript, caption safe-area budget,
   loudness within 1.5 LUFS of target, peak ≤ −1.0 dBFS, caption contrast
   ≥ 3:1 against the measured frame mean.
9. **Export** — 9:16/16:9/1:1 at the source's native crop size, H.264
   (libx264/hardware), SRT sidecar, batch with resumable per-clip outcomes.
10. **Publish** — off by default (`publish_enabled: false`); the publish
    command shows exact copy and posts nothing in this build.

Router contract (part 3): local-free lane first; paid only after two QA
failures **and** balance above the $0.25 reserve; credit error falls back to
free; offline queues. Effort per stage: minimal ingest/export/loudness, low
captions/audio/transcribe, balanced cut/reframe, high score. Every stage
checkpoints `(stage, started, finished, duration_ms, model)` into the
project file; `run_stage` runs one stage alone.

### The real run (CI, clipfarm `c3fa7d0`)

32-minute (1920.0 s) synthetic source with speech-like loud bursts every
47 s, `clipfarm autoclip --clips 8 --json`:

- 8 clips planned, 8 exported, 0 failed; model `local-free /
  clipfarm-heuristic`, effort `high`.
- Stage durations: ingest 56 ms, audio 1939 ms, transcribe/score/cut/
  reframe/captions/loudness 0 ms (VAD-only path — no whisper in CI, stated
  in the report).
- QA-passing clips (measured): all 8 at preset `9x16-606x1080-balanced`,
  ~30.2 s each, loudness −14.0 LUFS, peak −8.9…−9.9 dBFS, caption contrast
  4.0–4.2:1 against the measured frame:
  - `01-the-something-else-moment-at-0-00-short.mp4` — 30.16 s, −14.0 LUFS, peak −9.5, contrast 4.0:1
  - `02-the-something-else-moment-at-0-47-short.mp4` — 30.20 s, −14.0 LUFS, peak −9.9, contrast 4.0:1
  - `03-the-something-else-moment-at-1-34-short.mp4` — 30.23 s, −14.0 LUFS, peak −9.8, contrast 4.0:1
  - `04-the-something-else-moment-at-2-21-short.mp4` — 30.20 s, −14.0 LUFS, peak −9.1, contrast 4.2:1
  - `05-the-something-else-moment-at-3-08-short.mp4` — 30.23 s, −14.0 LUFS, peak −9.8, contrast 4.0:1
  - `06-the-something-else-moment-at-3-55-short.mp4` — 30.23 s, −14.0 LUFS, peak −8.9, contrast 4.0:1
  - `07-the-something-else-moment-at-4-42-short.mp4` — 30.23 s, −14.0 LUFS, peak −9.8, contrast 4.0:1
  - `08-the-something-else-moment-at-5-29-short.mp4` — 30.23 s, −14.0 LUFS, peak −9.8, contrast 4.2:1

Artifact: `autoclip-acceptance-c3fa7d041e50f8e8904be6522bb13d8dd9c7f39f`
(run 48959921791, job 150586506964) — report.json plus the 8 mp4s and SRTs.

Honest limits of that run: the source is generated (testsrc2 + tone bursts),
there is no whisper in CI so word-survival QA is vacuous there (0 words
expected), and contrast is measured against a test pattern, not a talking
head. The binding measurements are resolution, duration, loudness, peak.

## 3. Shas

- clipfarm: `c3fa7d0` (this session: JSON-clean progress, deep-stack main,
  wired audio-first peaks, QA contrast pin fix). CI 10/10 passed, including
  Windows tests and the acceptance job above.
- avante: `281a030` (licence regeneration `282346d`, merge `b9f191c`, gate
  fixes `63fedb6`, merge `4f26252`, ANIMATES/heartbeat `6673c89`, merge
  `9bcb25f`, test fix `4905d47`, merge `281a030`). CI 8 passed / 4 skipped
  (skips are dispatch-only jobs), including shallow, engine, windows.
- Pins: clipfarm at `281a030` (Cargo.toml, Cargo.lock, avante.manifest.json
  agree; `avante:verify` green in CI). avanteesports' check requires the pin
  to be exactly at avante's tip, so it sits at `484ca97` (the tip when moved);
  its scheduled engine-pin workflow owns keeping it there. avante master
  keeps moving under both — clipfarm's relock resolves the newest green
  revision nightly, esports pins the tip nightly.

## 4. go next

- [x] Re-pinned: clipfarm → `281a030` (all three files, verified in CI);
      avanteesports → `484ca97` (current tip at move time). Both consumers'
      scheduled workflows keep them current from here.
- [x] URL ingest: yt-dlp height cap dropped (`bv*+ba/b`, full-resolution
      master, pinned by a test so a cap cannot silently return).
- [x] Subject-tracked reframe: per-clip camera track sampled at 1 fps,
      EMA-smoothed, reset at scene cuts, full native height/width window
      (never a chin-crop), centred full-frame fallback with the reason
      recorded. Still energy-window focus, not a face detector — see below.
- [ ] Face / active-speaker tracking for reframe (YuNet-class ONNX model,
      MIT-licensed weights checked first). The track type is
      detector-agnostic, so a detector drops in without touching export.
      **Needs Andrew:** which model + weights clipfarm may bundle.
- [ ] silero-vad / PySceneDetect as optional user-installed stages behind
      the same stage checkpoints; licences already recorded as candidates in
      RESEARCH.md, nothing vendored.
- [x] Whisper acceptance job: espeak-ng spoken source + whisper.cpp built
      from source (pinned v1.9.6) + base.en weights; the gate fails unless
      a QA-passing clip has transcript words bound (`words_expected > 0`).
      (Job added; its first green/red run is the proof — see CI.)
- [ ] Publish uploaders (YouTube/TikTok) behind `publish_enabled` + the
      existing approval copy; off by default, as now.
- [x] Windows release build proven on every push: CI builds the release
      binaries, stages bundled tools strictly, packages NSIS and
      smoke-tests install + doctor + uninstall. Publishing a release
      (tag → GitHub Release) is still `release.yml`'s job, unchanged.
- [ ] Andrew by name: which ONNX face model (licence + weights) clipfarm may
      bundle; and whether the paid router lane should ever be registered
      (today `register_paid` has no caller). The yt-dlp height-cap decision
      is taken (full resolution) — flag if download sizes say otherwise.

Everything above is Linux/Windows CI-verified for what CI ran; nothing here
claims a local or native build that a runner did not produce.
