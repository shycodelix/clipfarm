use anyhow::{anyhow, Result};
use std::path::PathBuf;
use std::time::Instant;
use uuid::Uuid;

use crate::analyze::{plan_clips, AnalyzeOptions};
use crate::ingest::ingest_any;
use crate::jobs::StageRecord;
use crate::media;
use crate::model::{Clip, ModelRecord, Niche, Platform, Project};
use crate::project::{new_project, project_media_dir, save_project};
use crate::router::{Router, RouterRequest};
use crate::tools::Tools;
use crate::transcribe::transcribe;
use crate::vad::{self, SpeechSegment, VadOptions};

#[derive(Debug, Clone)]
pub struct AnalysisReport {
    pub clips: usize,
    pub speech_segments: usize,
    pub transcribed: bool,
    pub warnings: Vec<String>,
    /// Per-stage durations (ms), in canonical stage order.
    pub stage_durations_ms: Vec<(String, u64)>,
}

fn record(
    project: &mut Project,
    stage: &str,
    started: Instant,
    model: Option<ModelRecord>,
    note: Option<String>,
) {
    let finished = chrono::Utc::now();
    project.record_stage(StageRecord {
        stage: stage.into(),
        started_at: finished - chrono::Duration::milliseconds(started.elapsed().as_millis() as i64),
        finished_at: finished,
        duration_ms: started.elapsed().as_millis() as u64,
        model,
        note,
    });
}

/// Ingest a local file or URL and create a saved project for it.
pub fn create_project(
    tools: &Tools,
    input: &str,
    name: Option<String>,
    niche: Niche,
    platform: Platform,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<Project> {
    crate::cancel::check()?;
    let started = Instant::now();
    let mut project = new_project("Untitled harvest", niche, platform, None, None);
    let destination = project_media_dir(project.id);
    let ingested = ingest_any(tools, input, &destination, progress)?;
    project.name = name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| ingested.source.display_name.clone());
    project.source = Some(ingested.source);
    project.media = Some(ingested.media);
    record(&mut project, "ingest", started, None, None);
    progress(1.0, "project ready");
    crate::cancel::check()?;
    save_project(&mut project)?;
    Ok(project)
}

/// Run the whole local analysis pass, mutating and saving the project.
///
/// Stages: audio-first (VAD + loudness-jump hotspots, before any
/// transcription) → transcribe (cached per source, never paid twice) →
/// score through the engine router → cut/reframe/captions/loudness
/// checkpoints. Missing optional tools never fail the run: no whisper means
/// VAD-only planning, no FFmpeg means nothing works and that error is explicit.
pub fn analyze(
    tools: &Tools,
    project: &mut Project,
    options: &AnalyzeOptions,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<AnalysisReport> {
    let source = project
        .source
        .as_ref()
        .ok_or_else(|| anyhow!("This project has no source media."))?
        .path
        .clone();
    if !source.is_file() {
        return Err(anyhow!("Source media is missing: {}", source.display()));
    }
    let ingest_started = Instant::now();
    let media_info = match project.media.clone() {
        Some(info) => info,
        None => {
            let info = media::probe(tools, &source)?;
            project.media = Some(info.clone());
            info
        }
    };
    if !project.stage_done("ingest") {
        record(project, "ingest", ingest_started, None, None);
    }

    let router = Router::local_first(if tools.llm_enabled {
        Some(tools.llm_model.clone())
    } else {
        None
    });
    let mut warnings = Vec::new();

    // ---- Stage: audio (VAD + hotspots, before transcription) ----
    let audio_started = Instant::now();
    crate::cancel::check()?;
    progress(0.04, "listening for the good parts");
    let speech: Vec<SpeechSegment> = if media_info.has_audio {
        match vad::detect(tools, &source, &VadOptions::default()) {
            Ok(segments) => segments,
            // A stop is not a warning to work around.
            Err(error) if crate::cancel::is_cancel(&error) => return Err(error),
            Err(error) => {
                warnings.push(format!("VAD failed, using fixed windows: {error}"));
                Vec::new()
            }
        }
    } else {
        warnings.push("Source has no audio — captions and speech scoring are skipped.".into());
        Vec::new()
    };
    if speech.is_empty() {
        warnings.push("No speech detected; clips use even windows.".into());
    } else {
        progress(0.22, &format!("found {} stretches of speech", speech.len()));
    }
    crate::cancel::check()?;
    record(
        project,
        "audio",
        audio_started,
        Some(
            router
                .resolve(&RouterRequest {
                    stage: "audio".into(),
                    effort: crate::jobs::effort_for("audio").into(),
                    qa_failures: 0,
                    online: true,
                })
                .to_record(),
        ),
        Some(format!("{} speech stretches", speech.len())),
    );

    // ---- Stage: transcribe (cached per source) ----
    let transcribe_started = Instant::now();
    let mut transcribed = false;
    let transcript_cache = project_media_dir(project.id).join("transcript.json");
    if media_info.has_audio && !project.transcript.words.is_empty() {
        transcribed = true;
        progress(0.7, "reusing the saved transcript");
    } else if media_info.has_audio && transcript_cache.is_file() {
        match std::fs::read_to_string(&transcript_cache)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
        {
            Some(cached) => {
                project.transcript = cached;
                transcribed = true;
                progress(0.7, "reusing the saved transcript");
            }
            None => {
                warnings.push("Saved transcript was unreadable; re-transcribing.".into());
            }
        }
    }
    if !transcribed && media_info.has_audio && tools.whisper_ready() {
        let work_dir = project_media_dir(project.id).join("whisper");
        let mut mapped = |fraction: f32, message: &str| {
            progress(0.28 + fraction * 0.42, message);
        };
        match transcribe(tools, &source, &work_dir, &mut mapped) {
            Ok(Some(transcript)) => {
                transcribed = true;
                progress(0.72, "placing words on the timeline");
                project.transcript = transcript;
                if let Ok(text) = serde_json::to_string(&project.transcript) {
                    let _ = std::fs::create_dir_all(transcript_cache.parent().unwrap_or(&work_dir));
                    let _ = std::fs::write(&transcript_cache, text);
                }
            }
            Ok(None) => {}
            Err(error) if crate::cancel::is_cancel(&error) => return Err(error),
            Err(error) => warnings.push(format!("Transcription skipped: {error}")),
        }
    } else if !transcribed && media_info.has_audio {
        warnings.push(
            "whisper.cpp is not configured, so this pass is VAD-only (no word captions).".into(),
        );
    }
    record(
        project,
        "transcribe",
        transcribe_started,
        None,
        Some(format!("{} words", project.transcript.words.len())),
    );
    crate::cancel::check()?;

    // ---- Stage: score (through the engine router) ----
    let score_started = Instant::now();
    progress(0.74, "picking hooks");
    let resolution = router.resolve(&RouterRequest {
        stage: "score".into(),
        effort: crate::jobs::effort_for("score").into(),
        qa_failures: 0,
        online: true,
    });
    let model_record = resolution.to_record();
    project.model_record = Some(model_record.clone());
    let mut plan_progress = |fraction: f32, message: &str| {
        progress(0.74 + fraction * 0.18, message);
    };
    let outcome = plan_clips(project, &speech, options, &mut plan_progress);
    let clip_count = outcome.clips.len();
    project.clips = outcome.clips;
    for clip in &mut project.clips {
        if clip.model.is_none() {
            clip.model = Some(model_record.clone());
        }
    }
    project.settings.target_clips = options.target_clips;
    project.settings.max_clip_seconds = options.max_seconds.min(crate::model::MAX_CLIP_SECONDS);
    project.updated_at = chrono::Utc::now();
    record(
        project,
        "score",
        score_started,
        Some(model_record.clone()),
        Some(format!("{clip_count} moments picked")),
    );
    // Reframe is measured per clip here (the tracking pass), so the
    // checkpoint records real work, not a placeholder. Cut, captions and
    // loudness are still decided at render time from project settings.
    let reframe_started = Instant::now();
    for clip in &mut project.clips {
        crate::cancel::check()?;
        let aspect = clip.settings.aspect();
        let track = crate::reframe::track_clip(tools, &source, clip.start, clip.end, aspect);
        clip.reframe_reason = Some(track.reason.clone());
        clip.camera_track = Some(track);
    }
    record(
        project,
        "reframe",
        reframe_started,
        Some(ModelRecord::heuristic(crate::jobs::effort_for("reframe"))),
        Some(format!("{clip_count} camera tracks measured")),
    );
    for stage in ["cut", "captions", "loudness"] {
        if !project.stage_done(stage) {
            record(
                project,
                stage,
                Instant::now(),
                Some(ModelRecord::heuristic(crate::jobs::effort_for(stage))),
                Some("decided per clip at export".into()),
            );
        }
    }

    progress(0.92, "stealing thumbnails");
    crate::cancel::check()?;
    let thumbnail_dir = project_media_dir(project.id).join("thumbs");
    for clip in &mut project.clips {
        crate::cancel::check()?;
        let at = clip.start + (clip.duration() * 0.25).min(2.5);
        let path = thumbnail_dir.join(format!("{}.jpg", clip.id));
        if media::thumbnail(tools, &source, at, &path).is_ok() {
            clip.thumbnail = Some(path);
        }
    }

    crate::cancel::check()?;
    save_project(project)?;
    progress(
        1.0,
        &format!(
            "clips are ready · {} · {} · high effort",
            model_record.lane, model_record.model
        ),
    );
    Ok(AnalysisReport {
        clips: clip_count,
        speech_segments: speech.len(),
        transcribed,
        warnings,
        stage_durations_ms: project
            .stages
            .iter()
            .map(|stage| (stage.stage.clone(), stage.duration_ms))
            .collect(),
    })
}

/// Run one named stage of a project alone (used by tests and the CLI).
/// `audio` and `transcribe` are the stages that can stand on their own
/// without clips; the rest report the project state they would act on.
pub fn run_stage(
    tools: &Tools,
    project: &mut Project,
    stage: &str,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<String> {
    crate::cancel::check()?;
    let started = Instant::now();
    let source = project
        .source
        .as_ref()
        .ok_or_else(|| anyhow!("This project has no source media."))?
        .path
        .clone();
    match stage {
        "audio" => {
            let segments = vad::detect(tools, &source, &VadOptions::default())?;
            let note = format!("{} speech stretches", segments.len());
            record(project, stage, started, None, Some(note.clone()));
            save_project(project)?;
            Ok(note)
        }
        "transcribe" => {
            let work_dir = project_media_dir(project.id).join("whisper");
            match transcribe(tools, &source, &work_dir, progress)? {
                Some(transcript) => {
                    project.transcript = transcript;
                    let note = format!("{} words", project.transcript.words.len());
                    record(project, stage, started, None, Some(note.clone()));
                    save_project(project)?;
                    Ok(note)
                }
                None => Err(anyhow!(
                    "whisper.cpp is not configured, so transcribe cannot run alone. Run `clipfarm doctor`."
                )),
            }
        }
        "score" | "cut" | "reframe" | "captions" | "loudness" => {
            let effort = crate::jobs::effort_for(stage);
            record(
                project,
                stage,
                started,
                Some(ModelRecord::heuristic(effort)),
                Some(format!("{} clips", project.clips.len())),
            );
            save_project(project)?;
            Ok(format!(
                "{stage} checkpointed for {} clips",
                project.clips.len()
            ))
        }
        other => Err(anyhow!(
            "Unknown stage `{other}`. Stages: {}",
            crate::jobs::STAGES.join(", ")
        )),
    }
}

/// Resolve a clip by 1-based index, full id, id prefix, or title fragment.
pub fn find_clip<'a>(project: &'a Project, selector: &str) -> Result<&'a Clip> {
    find_clip_index(project, selector).map(|index| &project.clips[index])
}

pub fn find_clip_index(project: &Project, selector: &str) -> Result<usize> {
    let selector = selector.trim();
    if let Ok(index) = selector.parse::<usize>() {
        if index >= 1 && index <= project.clips.len() {
            return Ok(index - 1);
        }
    }
    if let Some(index) = project
        .clips
        .iter()
        .position(|clip| clip.id.to_string() == selector)
    {
        return Ok(index);
    }
    if let Some(index) = project
        .clips
        .iter()
        .position(|clip| clip.id.to_string().starts_with(selector))
    {
        return Ok(index);
    }
    if let Some(index) = project.clips.iter().position(|clip| {
        clip.title
            .to_ascii_lowercase()
            .contains(&selector.to_ascii_lowercase())
    }) {
        return Ok(index);
    }
    Err(anyhow!(
        "No clip matches `{selector}`. Run `clipfarm clips <project>`."
    ))
}

pub fn export_path(
    project: &Project,
    clip: &Clip,
    index: usize,
    kind: crate::model::ExportKind,
) -> PathBuf {
    let dir = crate::project::export_dir(project);
    let suffix = match kind {
        crate::model::ExportKind::Raw => "raw",
        crate::model::ExportKind::Rendered => "short",
    };
    dir.join(format!(
        "{:02}-{}-{}.mp4",
        index + 1,
        crate::util::slugify(&clip.title, 48),
        suffix
    ))
}

/// A project id is enough to identify a folder; this is handy for `doctor`.
pub fn project_folder(id: Uuid) -> PathBuf {
    project_media_dir(id)
}
