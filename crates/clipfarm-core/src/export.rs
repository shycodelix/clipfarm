use anyhow::{anyhow, Result};
use std::path::{Path, PathBuf};

use crate::captions;
use crate::media;
use crate::model::{Clip, ExportKind, ExportRecord, MediaInfo, Project, MAX_CLIP_SECONDS};
use crate::tools::Tools;
use crate::util::human_bytes;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quality {
    High,
    Balanced,
    Small,
}

impl Quality {
    pub fn label(self) -> &'static str {
        match self {
            Quality::High => "high",
            Quality::Balanced => "balanced",
            Quality::Small => "small",
        }
    }

    fn crf(self) -> u32 {
        match self {
            Quality::High => 18,
            Quality::Balanced => 21,
            Quality::Small => 26,
        }
    }

    fn bitrate(self) -> &'static str {
        match self {
            Quality::High => "10M",
            Quality::Balanced => "6M",
            Quality::Small => "3M",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExportOptions {
    pub kind: ExportKind,
    pub output: PathBuf,
    pub quality: Quality,
}

impl ExportOptions {
    pub fn raw(output: impl Into<PathBuf>) -> Self {
        Self {
            kind: ExportKind::Raw,
            output: output.into(),
            quality: Quality::High,
        }
    }

    pub fn rendered(output: impl Into<PathBuf>) -> Self {
        Self {
            kind: ExportKind::Rendered,
            output: output.into(),
            quality: Quality::Balanced,
        }
    }
}

#[derive(Debug, Clone)]
pub struct ExportOutcome {
    pub clip_id: uuid::Uuid,
    pub path: PathBuf,
    pub kind: ExportKind,
    pub preset: String,
    pub bytes: u64,
    pub duration: f64,
    pub burned_captions: bool,
    pub encoder: String,
    pub note: String,
}

/// The one and only export entry point. Raw is a stream copy (fast, lossless
/// container-level trim); rendered burns captions, reframes to 9:16 and encodes
/// H.264/AAC with the best available encoder.
pub fn export_clip(
    tools: &Tools,
    project: &Project,
    clip: &Clip,
    options: &ExportOptions,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<ExportOutcome> {
    crate::cancel::check()?;
    clip.validate_duration()?;
    if clip.duration() > MAX_CLIP_SECONDS + 1e-6 {
        return Err(anyhow!("Refusing to export more than 60 seconds."));
    }
    let source = project
        .source
        .as_ref()
        .ok_or_else(|| anyhow!("This project has no source media."))?;
    if !source.path.is_file() {
        return Err(anyhow!(
            "Source media moved or disappeared: {}",
            source.path.display()
        ));
    }
    if let Some(parent) = options.output.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let media = match project.media.clone() {
        Some(media) => media,
        None => media::probe(tools, &source.path)?,
    };

    match options.kind {
        ExportKind::Raw => export_raw(tools, &source.path, clip, options, progress),
        ExportKind::Rendered => export_rendered(
            tools,
            &source.path,
            clip,
            &media,
            project,
            options,
            progress,
        ),
    }
}

fn export_raw(
    tools: &Tools,
    source: &Path,
    clip: &Clip,
    options: &ExportOptions,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<ExportOutcome> {
    progress(0.05, "stream copying");
    let args = vec![
        "-y".to_string(),
        "-ss".to_string(),
        format!("{:.3}", clip.start),
        "-to".to_string(),
        format!("{:.3}", clip.end),
        "-i".to_string(),
        source.display().to_string(),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-map".to_string(),
        "0:a?".to_string(),
        "-c".to_string(),
        "copy".to_string(),
        "-avoid_negative_ts".to_string(),
        "make_zero".to_string(),
        "-movflags".to_string(),
        "+faststart".to_string(),
        options.output.display().to_string(),
    ];
    media::run_ffmpeg_with_progress(tools, &args, clip.duration(), progress)?;

    // Keyframe-aligned cuts can overshoot the requested out-point. The 60s
    // ceiling is non-negotiable, so re-encode only the rare overshooting file.
    let actual = media::probe(tools, &options.output)
        .map(|info| info.duration)
        .unwrap_or(0.0);
    let mut note = format!(
        "Lossless stream copy. Cut points land on the nearest keyframe (actual {:.1}s).",
        actual
    );
    let mut encoder = "copy".to_string();
    let mut preset = "stream-copy".to_string();
    if actual > MAX_CLIP_SECONDS + 0.01 {
        progress(0.5, "re-encoding to respect the 60s ceiling");
        let fallback = vec![
            "-y".to_string(),
            "-ss".to_string(),
            format!("{:.3}", clip.start),
            "-i".to_string(),
            source.display().to_string(),
            "-t".to_string(),
            format!("{:.3}", clip.duration().min(MAX_CLIP_SECONDS)),
            "-map".to_string(),
            "0:v:0".to_string(),
            "-map".to_string(),
            "0:a?".to_string(),
            "-c:v".to_string(),
            "libx264".to_string(),
            "-preset".to_string(),
            "veryfast".to_string(),
            "-crf".to_string(),
            "16".to_string(),
            "-c:a".to_string(),
            "aac".to_string(),
            "-b:a".to_string(),
            "192k".to_string(),
            "-movflags".to_string(),
            "+faststart".to_string(),
            options.output.display().to_string(),
        ];
        media::run_ffmpeg_with_progress(tools, &fallback, clip.duration(), progress)?;
        encoder = "libx264".into();
        preset = "stream-copy-overshoot".into();
        note = "The keyframe cut overshot 60s, so this raw file was re-encoded at CRF 16 to keep the ceiling.".into();
    }
    let bytes = std::fs::metadata(&options.output)?.len();
    Ok(ExportOutcome {
        clip_id: clip.id,
        path: options.output.clone(),
        kind: ExportKind::Raw,
        preset,
        bytes,
        duration: actual,
        burned_captions: false,
        encoder,
        note: format!("{} ({})", note, human_bytes(bytes)),
    })
}

fn export_rendered(
    tools: &Tools,
    source: &Path,
    clip: &Clip,
    media: &MediaInfo,
    project: &Project,
    options: &ExportOptions,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<ExportOutcome> {
    let (encoder, encoder_note) = choose_encoder(tools, options.quality);
    let (width, height) = if clip.settings.vertical {
        (1080u32, 1920u32)
    } else {
        (media.width.max(2) & !1, media.height.max(2) & !1)
    };

    let mut filters: Vec<String> = Vec::new();
    if clip.settings.vertical {
        if media.width >= media.height {
            let crop_width = ((media.height as f64 * 9.0 / 16.0).round() as u32).max(2) & !1;
            let slack = media.width.saturating_sub(crop_width);
            let focus = clip.settings.focus_x.clamp(0.0, 1.0);
            let x = ((focus * media.width as f64) - crop_width as f64 / 2.0)
                .clamp(0.0, slack as f64) as u32
                & !1;
            filters.push(format!(
                "crop={crop_width}:{}:{x}:0",
                media.height.max(2) & !1
            ));
        }
        filters.push(format!(
            "scale={width}:{height}:force_original_aspect_ratio=decrease:flags=lanczos"
        ));
        filters.push(format!(
            "pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black"
        ));
    } else {
        filters.push(format!("scale={width}:{height}:flags=lanczos"));
    }

    let mut subtitle_file: Option<PathBuf> = None;
    let mut burned_captions = false;
    if clip.settings.captions_enabled && !clip.captions.is_empty() && tools.supports_subtitles() {
        let directory = std::env::temp_dir().join(format!("clipfarm-{}", clip.id));
        std::fs::create_dir_all(&directory)?;
        let srt = directory.join("captions.srt");
        std::fs::write(&srt, captions::to_srt(&clip.captions, clip.start))?;
        filters.push(format!(
            "subtitles=filename='{}':force_style='{}'",
            escape_filter_path(&srt),
            clip.settings.caption_style.force_style()
        ));
        subtitle_file = Some(directory);
        burned_captions = true;
    }

    let filter = filters.join(",");
    let args = vec![
        "-y".to_string(),
        "-ss".to_string(),
        format!("{:.3}", clip.start),
        "-i".to_string(),
        source.display().to_string(),
        "-t".to_string(),
        format!("{:.3}", clip.duration()),
        "-map".to_string(),
        "0:v:0".to_string(),
        "-map".to_string(),
        "0:a?".to_string(),
        "-vf".to_string(),
        filter,
        "-c:v".to_string(),
        encoder.to_string(),
        "-pix_fmt".to_string(),
        "yuv420p".to_string(),
    ];

    let mut args = args;
    match encoder.as_str() {
        "h264_videotoolbox" | "h264_nvenc" | "h264_qsv" | "h264_amf" => {
            args.push("-b:v".into());
            args.push(options.quality.bitrate().into());
        }
        _ => {
            args.push("-preset".into());
            args.push("medium".into());
            args.push("-crf".into());
            args.push(options.quality.crf().to_string());
        }
    }
    args.extend(
        [
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "-r",
            "30",
        ]
        .into_iter()
        .map(String::from),
    );
    args.push(options.output.display().to_string());

    let result = media::run_ffmpeg_with_progress(tools, &args, clip.duration(), progress);
    if let Some(directory) = subtitle_file {
        let _ = std::fs::remove_dir_all(directory);
    }
    result?;

    let bytes = std::fs::metadata(&options.output)?.len();
    let preset = format!(
        "{}-{}p-{}",
        project.platform.slug(),
        height,
        options.quality.label()
    );
    let note = if clip.settings.captions_enabled && !clip.captions.is_empty() && !burned_captions {
        "FFmpeg was built without libass, so captions were not burned in. Use the SRT sidecar or install a full FFmpeg build.".to_string()
    } else if burned_captions {
        format!(
            "{} burned in. {}",
            clip.settings.caption_style.label(),
            human_bytes(bytes)
        )
    } else {
        human_bytes(bytes)
    };
    Ok(ExportOutcome {
        clip_id: clip.id,
        path: options.output.clone(),
        kind: ExportKind::Rendered,
        preset,
        bytes,
        duration: clip.duration(),
        burned_captions,
        encoder: format!("{encoder} ({encoder_note})"),
        note,
    })
}

fn choose_encoder(tools: &Tools, quality: Quality) -> (String, String) {
    // Hardware encoders are faster but their rate control is less predictable.
    // Keep libx264 for the "small" preset so file size stays honest.
    if quality != Quality::Small {
        if let Some((encoder, label)) = tools.hardware_encoder() {
            return (encoder.to_string(), label.to_string());
        }
    }
    ("libx264".into(), "software, most compatible".into())
}

fn escape_filter_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .replace(':', "\\:")
        .replace('\'', "\\'")
}

/// Saves a `.srt` next to an export so editors can toggle captions later.
pub fn sidecar_subtitles(clip: &Clip, output: &Path) -> Result<Option<PathBuf>> {
    if clip.captions.is_empty() {
        return Ok(None);
    }
    let srt = output.with_extension("srt");
    std::fs::write(&srt, captions::to_srt(&clip.captions, clip.start))?;
    Ok(Some(srt))
}

pub fn record_export(clip: &mut Clip, outcome: &ExportOutcome) {
    clip.exports.push(ExportRecord {
        path: outcome.path.clone(),
        kind: outcome.kind,
        preset: outcome.preset.clone(),
        bytes: outcome.bytes,
        created_at: chrono::Utc::now(),
    });
    clip.status = crate::model::ClipStatus::Exported;
}

/// Grab one exact frame, so a cut can be checked without rendering the whole
/// clip. `at_seconds` is measured from the clip's in-point; the frame comes from
/// the source media, so it is the real frame and not the nearest keyframe.
pub fn preview_frame(
    tools: &Tools,
    project: &Project,
    clip: &Clip,
    at_seconds: f64,
    output: &Path,
) -> Result<PathBuf> {
    let source = project
        .source
        .as_ref()
        .ok_or_else(|| anyhow!("This project has no source media."))?;
    if !source.path.is_file() {
        return Err(anyhow!(
            "Source media moved or disappeared: {}",
            source.path.display()
        ));
    }
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let at = (clip.start + at_seconds.clamp(0.0, clip.duration())).max(0.0);
    let args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-ss".into(),
        format!("{at:.3}"),
        "-i".into(),
        source.path.display().to_string(),
        "-frames:v".into(),
        "1".into(),
        "-vf".into(),
        "scale='min(1080,iw)':-2".into(),
        "-q:v".into(),
        "2".into(),
        output.display().to_string(),
    ];
    media::run_ffmpeg_with_progress(tools, &args, clip.duration(), &mut |_fraction, _message| {})?;
    if !output.is_file() {
        return Err(anyhow!(
            "FFmpeg wrote no frame. Is there a picture at {at:.2}s?"
        ));
    }
    Ok(output.to_path_buf())
}

/// Export every clip in order, saving after each one, so a failure half-way still
/// leaves the project record honest. Overall progress is reported per clip.
pub fn export_all(
    tools: &Tools,
    project: &mut Project,
    kind: ExportKind,
    quality: Quality,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<Vec<ExportOutcome>> {
    export_all_in(tools, project, kind, quality, None, progress)
}

/// The same pass, but into a folder the caller chose instead of the project's
/// export folder. `clipfarm export-all --out` uses it; the app passes `None`.
pub fn export_all_in(
    tools: &Tools,
    project: &mut Project,
    kind: ExportKind,
    quality: Quality,
    dir: Option<&Path>,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<Vec<ExportOutcome>> {
    let indices: Vec<usize> = (0..project.clips.len()).collect();
    if indices.is_empty() {
        return Err(anyhow!("This project has no clips yet."));
    }
    export_indices_in(tools, project, &indices, kind, quality, dir, progress)
}

/// Export the given plan indices, in order, saving after each clip so a failure
/// half-way keeps the record of what already landed. Used by "render every
/// clip", "render the matches" and `clipfarm export-all`.
pub fn export_indices(
    tools: &Tools,
    project: &mut Project,
    indices: &[usize],
    kind: ExportKind,
    quality: Quality,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<Vec<ExportOutcome>> {
    export_indices_in(tools, project, indices, kind, quality, None, progress)
}

/// [`export_indices`] with an optional output folder.
pub fn export_indices_in(
    tools: &Tools,
    project: &mut Project,
    indices: &[usize],
    kind: ExportKind,
    quality: Quality,
    dir: Option<&Path>,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<Vec<ExportOutcome>> {
    let total = indices.len();
    if total == 0 {
        return Err(anyhow!("Nothing to export."));
    }
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir)?;
    }
    // As in the resilient batch path, reuse one probe result for every clip.
    if project.media.is_none() {
        if let Some(source) = project.source.as_ref() {
            if let Ok(media) = media::probe(tools, &source.path) {
                project.media = Some(media);
            }
        }
    }
    let mut outcomes = Vec::new();
    for (position, index) in indices.iter().enumerate() {
        crate::cancel::check()?;
        let Some(clip) = project.clips.get(*index).cloned() else {
            continue;
        };
        let output = export_output(project, &clip, *index, kind, dir);
        let options = ExportOptions {
            kind,
            output,
            quality,
        };
        let overall = |fraction: f32| (position as f32 + fraction) / total as f32;
        let mut report = |fraction: f32, message: &str| progress(overall(fraction), message);
        let outcome = export_clip(tools, project, &clip, &options, &mut report)?;
        if let Some(slot) = project.clips.get_mut(*index) {
            record_export(slot, &outcome);
        }
        if let Err(error) = crate::project::save_project(project) {
            progress(
                overall(1.0),
                &format!("exported, but could not save: {error}"),
            );
        }
        outcomes.push(outcome);
    }
    progress(1.0, "every selected clip is out");
    Ok(outcomes)
}

/// Seconds between the frames of a strip. The app maps a clicked strip frame
/// back onto a time, so the step lives here rather than being repeated.
pub const STRIP_STEP_SECONDS: f64 = 0.4;

/// What a batch export did: the clips that landed and the ones that did not.
#[derive(Debug, Clone, Default)]
pub struct BatchReport {
    pub outcomes: Vec<ExportOutcome>,
    /// The plan index and a one-line reason, for the clips that failed.
    pub failures: Vec<(usize, String)>,
    /// True when the user requested a stop before every selected clip finished.
    pub cancelled: bool,
}

impl BatchReport {
    pub fn exported(&self) -> usize {
        self.outcomes.len()
    }

    pub fn failed(&self) -> usize {
        self.failures.len()
    }

    /// A line for the toast: "9 exported, 1 failed — could not read clip 7".
    pub fn summary(&self, raw: bool) -> String {
        let label = if raw { "raw trims" } else { "shorts" };
        if self.cancelled {
            return format!(
                "Stopped after {} completed export(s); completed exports are kept.",
                self.outcomes.len()
            );
        }
        match self.failures.first() {
            Some((index, reason)) => format!(
                "{} exported as {label}, {} failed (clip {}: {reason}).",
                self.outcomes.len(),
                self.failures.len(),
                index + 1
            ),
            None => format!("{} clip(s) exported as {label}.", self.outcomes.len()),
        }
    }
}

/// Export a batch and keep going when one clip fails: a single unreadable clip
/// must not strand the other eleven. Every clip that lands is recorded and saved,
/// so an interrupted batch leaves an honest project behind.
pub fn export_batch(
    tools: &Tools,
    project: &mut Project,
    indices: &[usize],
    kind: ExportKind,
    quality: Quality,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<BatchReport> {
    export_batch_in(tools, project, indices, kind, quality, None, progress)
}

/// [`export_batch`] with an optional output folder.
pub fn export_batch_in(
    tools: &Tools,
    project: &mut Project,
    indices: &[usize],
    kind: ExportKind,
    quality: Quality,
    dir: Option<&Path>,
    progress: &mut dyn FnMut(f32, &str),
) -> Result<BatchReport> {
    let total = indices.len();
    if total == 0 {
        return Err(anyhow!("Nothing to export."));
    }
    if let Some(dir) = dir {
        std::fs::create_dir_all(dir)?;
    }
    // Probe once for the whole batch: without cached media info, every clip in
    // the batch pays for its own ffprobe.
    if project.media.is_none() {
        if let Some(source) = project.source.as_ref() {
            if let Ok(media) = media::probe(tools, &source.path) {
                project.media = Some(media);
            }
        }
    }
    let mut report = BatchReport::default();
    for (position, index) in indices.iter().enumerate() {
        if crate::cancel::is_cancelled() {
            // A stop between clips is honest: what landed is recorded, the rest
            // is simply not exported yet.
            report.cancelled = true;
            progress(position as f32 / total as f32, "stopping after this clip");
            break;
        }
        let overall = |fraction: f32| (position as f32 + fraction) / total as f32;
        let Some(clip) = project.clips.get(*index).cloned() else {
            report
                .failures
                .push((*index, "the clip disappeared mid-export".to_string()));
            continue;
        };
        let output = export_output(project, &clip, *index, kind, dir);
        let options = ExportOptions {
            kind,
            output,
            quality,
        };
        let mut local = |fraction: f32, message: &str| progress(overall(fraction), message);
        match export_clip(tools, project, &clip, &options, &mut local) {
            Ok(outcome) => {
                if let Some(slot) = project.clips.get_mut(*index) {
                    record_export(slot, &outcome);
                }
                report.outcomes.push(outcome);
            }
            Err(error) => {
                if crate::cancel::is_cancel(&error) {
                    // A stopped clip is not a broken one; leave the rest alone.
                    report.cancelled = true;
                    progress(overall(1.0), "stopped");
                    break;
                }
                progress(overall(1.0), &format!("clip {} failed", index + 1));
                report.failures.push((*index, format!("{error:#}")));
            }
        }
        if let Err(error) = crate::project::save_project(project) {
            // A landed export with a lost bookkeeping entry is a failure the
            // summary owns, not a line that scrolls away.
            let reason = format!("exported, but could not save the project: {error}");
            report.failures.push((*index, reason));
            progress(
                overall(1.0),
                &format!("exported, but could not save: {error}"),
            );
        }
    }
    progress(1.0, &report.summary(kind == ExportKind::Raw));
    Ok(report)
}

/// Grab a short strip of frames from the playhead forward, so an in-point can be
/// picked by eye without rendering the clip. Returns the paths in order.
pub fn preview_strip(
    tools: &Tools,
    project: &Project,
    clip: &Clip,
    at_seconds: f64,
    count: usize,
    directory: &Path,
) -> Result<Vec<PathBuf>> {
    let count = count.clamp(1, 6);
    let short = clip.id.to_string()[..8].to_string();
    std::fs::create_dir_all(directory)?;
    let mut paths = Vec::with_capacity(count);
    for index in 0..count {
        crate::cancel::check()?;
        let offset = at_seconds + index as f64 * STRIP_STEP_SECONDS;
        let path = directory.join(format!("{short}-strip-{index}.png"));
        preview_frame(tools, project, clip, offset, &path)?;
        paths.push(path);
    }
    Ok(paths)
}

/// Where one export lands: the project's export folder, or the folder a caller
/// chose. The file name is always the plan-order one, so two runs agree.
fn export_output(
    project: &Project,
    clip: &Clip,
    index: usize,
    kind: ExportKind,
    dir: Option<&Path>,
) -> PathBuf {
    let default = crate::pipeline::export_path(project, clip, index, kind);
    match dir {
        Some(dir) => match default.file_name() {
            Some(name) => dir.join(name),
            None => default,
        },
        None => default,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_paths_are_escaped_for_windows_drives() {
        let escaped = escape_filter_path(Path::new(r"C:\Users\me\clip farm\a.srt"));
        assert!(escaped.contains("C\\:/Users/me/clip farm/a.srt"));
        assert!(!escaped.contains("C:/"));
    }

    #[test]
    fn presets_are_sane() {
        assert!(Quality::High.crf() < Quality::Small.crf());
    }
}
