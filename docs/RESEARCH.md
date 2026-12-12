# Research — autoclipper survey (read before any code)

Method: each repository was read from its public GitHub README/LICENCE via the
API/raw file on 2026-12-12, not from memory. Licence is taken from the actual
`LICENSE` file / GitHub licence metadata, not the brief. For every project:
what it does, how it finds moments, how it reframes, how it draws captions,
how it exports, licence verdict, what we take.

Rule applied throughout: copy code only from MIT / Apache-2.0 / BSD / Unlicense.
Ideas from AGPL / noncommercial / paid-licence projects are reimplemented,
never copied, and never vendored.

## Corrections to the starting brief (verified, not assumed)

- clipfarm on `main` is **862b345**, an **egui/eframe + cargo-packager** Rust app
  pinned to avante `7ff7edf8…`. There is no Tauri shell, no `41f81a8`, and no
  commit `88900af` in clipfarm or avante (`git log` → unknown revision). The
  "desk plugins at 88900af" do not exist in either history. We therefore build
  the full pipeline **in the existing Rust core + egui app + CLI**; converting
  to Tauri/React would be a rewrite of a working app for no functional gain.
  (OpenClipper below proves Tauri is viable, but clipfarm already ships.)
- avante has **no model router**: no OpenRouter lane, no $0.25 reserve, no
  effort reporting in `crates/avante-engine` or `avante-runtime` (searched).
  The §3 router contract is therefore *specified* as a typed engine package
  (`@avante/score` + `docs/ENGINE_MEDIA_CONTRACT.md`) with a local-first
  resolver clipfarm implements against, not invented as existing code.
- `iamajmeena/neonclipping` is **AGPL-3.0** (verified LICENSE file), not
  "check licence" → study-only, exactly like reelsaw.
- `ColinGPT9/clips-studio` is **Apache-2.0** (verified LICENSE file), not AGPL
  as the brief states. Still study-first: we take ideas, and any copied file
  would need Apache attribution/NOTICE + modification notices.
- Remotion: **paid company licence** required above 3 people / for automation
  products ($100/mo minimum tier at time of reading). Does **not** fit FOSS.
  → Captions are drawn by our own Rust renderer (libass/ASS via FFmpeg,
  already the clipfarm mechanism), word-highlight included.
- FFmpeg in clipfarm's bundled builds is GPL-2.0-or-later (libx264) per
  `licenses/THIRD-PARTY.md` — the brief's "LGPL, keep flags clean" does not
  match the shipped binaries. Our gate records the real licence; we do not
  relabel GPL builds as LGPL.

## 1. ghost1412/shortsflow — MIT (take ideas + patterns; Python, no direct copy into Rust)

- Does: self-hosted Opus-Clip alternative. Local Whisper, face tracking,
  active-speaker cuts, MCP server, REST API, highlights/dubbing/recaps.
- Moments: LLM (Gemini/Ollama/OpenRouter…) picks by meaning (`--find`), or
  heuristic without a key; published recall@8 0.36 on its own benchmark —
  honest evidence that heuristic picking alone is weak.
- Reframe: crop follows faces, cuts to whoever is talking (`--layout auto`),
  game framing crop-vs-fit choice.
- Captions: optional animated captions via Remotion (own licence — see above);
  plain captions without Node.
- Export: 9:16 clips; YouTube upload via user's own OAuth.
- Licence: MIT (repo + LICENSE).
- **Take**: MCP-ready job shape (clipfarm already emits JSON; keep it),
  "worth a look" per-clip note + one-click fix pattern, cold-open idea,
  fallback chain (local model → keyword) written down as a contract.
  **Reject**: Remotion dependency; Python pipeline (clipfarm is Rust).

## 2. fralapo/clippyme — MIT (take product patterns; self-hosted web app)

- Does: FastAPI + React, Docker. YouTube/upload → transcribe → Gemini picks →
  9:16 → browser edit → publish/schedule via Zernio; live monitor for
  Twitch/Kick/YouTube.
- Moments: Gemini ranks; without a key it splits by topic, unranked. Edges on
  sentence/silence boundaries, never mid-word (same rule we adopt).
- Reframe: active-speaker tracking, camera still within a shot; subject-centre
  or letterboxed full-frame fallback switchable per clip.
- Captions: six animated styles; silence + filler removal; transcript trim.
- Export: download or publish/schedule.
- Licence: MIT (fork of openshorts).
- **Take**: "still within a shot" camera rule (smooth, don't chase),
  resumable long jobs surviving restart, letterboxed fallback as a first-class
  mode. **Reject**: cloud transcription defaults (Deepgram/ElevenLabs),
  Zernio publishing dependency, Docker/server shape for a desktop app.

## 3. jameselle/clipper — MIT (closest to our spec; take the QA contract)

- Does: Node/TypeScript + FFmpeg + whisper.cpp. Claude Code (skill) picks
  moments; everything else deterministic. `spec.json` per clip.
- Moments: 3–5 clips, 20–60 s, self-contained, hook ≤2 s, payoff at end.
  (Our target: 3–8/hour, 20–60 s — same shape, wider count.)
- Cut: silence longer than a user floor removed; **QA check that every word
  inside the chosen moment survived**.
- Captions: word-by-word pop, current word highlighted; made from the
  finished audio so they match what is actually said; transcript spelling
  wins on re-hearing.
- QA: vertical format, audio present, ≈−14 LUFS, no black frames, no dead
  air, no leftover rotation tag, opening words, ≥90% words kept; contact sheet.
- Export: files only ("Nothing is ever posted").
- Licence: MIT.
- **Take**: the QA-pass contract almost verbatim (word-survival, loudness,
  silence, rotation), transcript-cache-per-source, spec-as-data, review-page
  notes idea (clipfarm egui inspector + frame strip covers the desktop half).
  **Reject**: Claude-Code-as-picker (paid/cloud) — picker stays local/engine.

## 4. mehbul/chopify — MIT (verified LICENSE; take resumability + presets)

- Does: Python CLI + local browser dashboard. Local files & yt-dlp URLs.
- Moments: every sentence a possible start; overlapping candidates; natural
  endpoint ladder 15 s–5 min; absolute 0–10 score, default keep ≥8.0.
  Audio-first 1 Hz timeline + cached 2 fps visual evidence for sparse sources.
- Reframe: face-follow single crop; podcast split-screen (two fixed crops —
  explicitly *not* diarization); stacked facecam-over-gameplay layout.
- Captions: 13 looks + Caption Studio (font/size/colour/outline/words-per-cue/
  position/box/motion); burnt captions and SRT share one timeline; SRT edit
  before render.
- Export: 16:9 / 9:16 / 1:1, H.264+AAC, SRT + poster + metadata JSON.
- Internals worth stealing as *ideas*: resumable projects (reuse downloads,
  transcripts, renders; retry failed job without discarding successes),
  30-min transcript chunks saved per part, brand presets layered
  preset → brand → project override, live clipping.
- Licence: **MIT** (Copyright © 2026 Mehbul Islam) — brief said "check".
- **Take**: resumable stage checkpoints, layered brand presets, SRT-edit
  contract, audio/visual evidence scoring for speech-sparse sources.
  **Reject**: 480 MB Parakeet auto-download default absent opt-in here
  (clipfarm's whisper is user-configured/managed, §BINARIES.md).

## 5. GrepCut/OpenClipper — MIT (verified; take the reframe/write-up discipline)

- Does: Tauri 2 + React 19 desktop app, Windows-first. Local Parakeet/Whisper
  or cloud (Groq/OpenRouter, user's key); MDX vocals isolation.
- Moments: auto-parts (fixed 15/30/45/60 s targets aligned to keyframes) or
  manual or MCP-agent picks from transcript. *Not* viral-moment AI by default.
- Reframe: AutoFlip-derived graph — shot cuts, YuNet faces + YOLOX objects at
  5 fps, ByteTrack, Light-ASD active-speaker, camera path per aspect
  (9:16/4:5/1:1/16:9), split panels, `contain` fallback, layouts scored with
  decision reasons retained.
- Captions: transcript word edit/hide, 20 presets.
- Export: batch queue, direct TikTok/YouTube publish (provider-verified),
  files for other platforms. MCP over HTTP/stdio.
- Licence: **MIT** (source; bundled models carry their own terms).
- **Take**: retain *decision reasons* for layout choice (our job file does
  this for picks; extend to reframe), shot-cut reset of trackers, contain
  fallback, batch queue across formats. **Reject**: WinML/DirectML Windows-only
  vision stack, cloud transcription, hosted Studio upsell.

## 6. iamajmeena/neonclipping — AGPL-3.0 (STUDY ONLY — do not copy)

- Does: Python, "paste a link, ~2 min clips". Audio-first fast mode:
  loudness jumps/raised voices scored before transcription; YouTube captions
  when available; local LLM (Ollama).
- Licence: **AGPL-3.0** (LICENSE file, © 2026 Ajay K Meena). Copying code
  would force clipfarm (MIT) to AGPL. Ideas only.
- **Take (idea, reimplemented)**: score loudness jumps against a local
  baseline *before* paying for transcription; never transcribe a quiet hour.
  clipfarm's energy VAD already streams PCM cheaply; the new `audio_score`
  stage adds jump/peak scoring on top of it. No neonclipping code or constants.

## 7. WyattBlue/auto-editor — Unlicense (take the silence model)

- Does: Nim CLI. First pass cuts dead space; `--edit audio:-19dB`,
  motion methods, `--margin` padding, integer labels (0=cut, 1=keep),
  export XML/EDL to editors.
- Licence: **Unlicense** (public domain dedication).
- **Take**: label-based keep/cut model and the margin concept map cleanly
  onto clipfarm words/silence boundaries; auto-editor is an acknowledged
  dependency of clippyme (above). We implement our own dead-air floor.

## Study-only (read ideas, write our own code)

### osbytes/reelsaw — AGPL-3.0
TypeScript, pg-boss resumable stages with checkpoints, map→pool→rank picking
(median-of-k + pairwise), YuNet/LR-ASD reframe with "heavy tripod" smoothing,
ASS karaoke captions, EBU R128 −14 LUFS, SRT/VTT in/out, MCP.
**Take ideas only**: checkpoint-per-stage resumability, pairwise/median
scoring *concept* (we keep our additive table — it is already golden-pinned
Rust↔JS), loudness measured on the source range. No code, no constants.

### ColinGPT9/clips-studio — Apache-2.0 (brief's "AGPL" is wrong)
Python, local Ollama/Whisper or OpenRouter, auto-posting. Because it is
Apache-2.0 it *could* be copied with attribution + NOTICE + change marks;
we still take ideas only in this pass (24/7 auto-post loop) and record it
accurately so a future adoption is legal-by-default.

### FujiwaraChoki/supoclip — noncommercial custom licence ("Other")
SupoClip Noncommercial Source License v1.1: noncommercial + individual-creator
monetisation only; commercial/team/hosted use needs written permission;
attribution required. Explicitly **not** FOSS. **Study only** — no code,
no assets. (Earlier AGPL rights noted in its §1 do not apply to a clean-room
reimplementation that never reads the code as source.)

## Libraries (licence checked; none vendored this pass)

| Library | Licence | Role in clipfarm vNext |
| --- | --- | --- |
| faster-whisper | MIT | optional transcriber (user-installed) |
| WhisperX | BSD-2/3 | optional; word alignment |
| silero-vad | MIT | future ONNX VAD; current PCM energy VAD is ours |
| PySceneDetect | BSD-3 | scene cuts (concept; engine `scene_cuts` maths exists) |
| yt-dlp | Unlicense | ingest (already bundled) |
| FFmpeg | **GPL-2.0-or-later as bundled** (libx264/libass build) | encode/probe (already) |
| ONNX Runtime | MIT | future face/VAD models |
| Remotion | **paid company licence** | **rejected** — captions drawn via libass/ASS |

## What we take, in one list (implemented this pass)

1. Multi-aspect export 9:16/16:9/1:1 at source-native crop size (chopify/OpenClipper).
2. Audio-first scoring before transcription (neonclipping *idea*).
3. Word-survival + loudness + silence QA gate (jameselle/clipper).
4. Resumable stage checkpoints + layered brand presets (chopify).
5. Reframe decision reasons recorded; contain fallback; still-camera-in-shot (clippyme/OpenClipper).
6. Dead-air floor + margin/label model (auto-editor/clipper).
7. Engine packages `@avante/media|jobs|captions|score` publishing the already
   golden-pinned table (avante `media.rs` ↔ clipfarm `analyze.rs` ↔ SDK JS).
