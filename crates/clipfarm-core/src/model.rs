use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use uuid::Uuid;

/// Hard ceiling for every exported clip. Shorts platforms cap at 60s (TikTok now
/// allows longer, but retention and the brief both favor a strict ceiling).
pub const MAX_CLIP_SECONDS: f64 = 60.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    YoutubeShorts,
    TikTok,
    InstagramReels,
}

impl Platform {
    pub const ALL: [Platform; 3] = [
        Platform::YoutubeShorts,
        Platform::TikTok,
        Platform::InstagramReels,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Platform::YoutubeShorts => "YouTube Shorts",
            Platform::TikTok => "TikTok",
            Platform::InstagramReels => "Instagram Reels",
        }
    }

    pub fn slug(self) -> &'static str {
        match self {
            Platform::YoutubeShorts => "youtube_shorts",
            Platform::TikTok => "tiktok",
            Platform::InstagramReels => "instagram_reels",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value
            .trim()
            .to_ascii_lowercase()
            .replace([' ', '-'], "_")
            .as_str()
        {
            "youtube_shorts" | "shorts" | "youtube" => Ok(Platform::YoutubeShorts),
            "tiktok" | "tik_tok" => Ok(Platform::TikTok),
            "instagram_reels" | "reels" | "instagram" => Ok(Platform::InstagramReels),
            other => Err(anyhow!(
                "Unknown platform `{other}`. Use youtube_shorts, tiktok or instagram_reels."
            )),
        }
    }

    pub fn aspect(self) -> &'static str {
        "9:16"
    }

    /// The export aspect this platform is framed for.
    pub fn export_aspect(self) -> Aspect {
        Aspect::Portrait916
    }

    pub fn loudness_target_lufs(self) -> f64 {
        match self {
            Platform::YoutubeShorts | Platform::TikTok | Platform::InstagramReels => -14.0,
        }
    }

    pub fn target_seconds(self) -> (f64, f64) {
        match self {
            Platform::YoutubeShorts => (20.0, 58.0),
            Platform::TikTok => (15.0, 45.0),
            Platform::InstagramReels => (18.0, 50.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Niche {
    Podcast,
    Gaming,
    Fitness,
    Tech,
    Comedy,
    Education,
    Generic,
}

impl Niche {
    pub const ALL: [Niche; 7] = [
        Niche::Podcast,
        Niche::Gaming,
        Niche::Fitness,
        Niche::Tech,
        Niche::Comedy,
        Niche::Education,
        Niche::Generic,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Niche::Podcast => "Podcast / interview",
            Niche::Gaming => "Gaming",
            Niche::Fitness => "Fitness",
            Niche::Tech => "Tech",
            Niche::Comedy => "Comedy",
            Niche::Education => "Education",
            Niche::Generic => "Something else",
        }
    }

    pub fn slug(self) -> &'static str {
        match self {
            Niche::Podcast => "podcast",
            Niche::Gaming => "gaming",
            Niche::Fitness => "fitness",
            Niche::Tech => "tech",
            Niche::Comedy => "comedy",
            Niche::Education => "education",
            Niche::Generic => "generic",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "podcast" | "interview" => Ok(Niche::Podcast),
            "gaming" | "game" => Ok(Niche::Gaming),
            "fitness" | "gym" => Ok(Niche::Fitness),
            "tech" | "technology" => Ok(Niche::Tech),
            "comedy" | "funny" => Ok(Niche::Comedy),
            "education" | "edu" => Ok(Niche::Education),
            "generic" | "other" | "" => Ok(Niche::Generic),
            other => Err(anyhow!(
                "Unknown niche `{other}`. Try podcast, gaming, fitness, tech, comedy, education or generic."
            )),
        }
    }

    /// Words that make a moment feel native to the niche. Used by the hook scorer
    /// and the title generator; it is intentionally small and editable.
    pub fn keywords(self) -> &'static [&'static str] {
        match self {
            Niche::Podcast => &[
                "story", "actually", "never", "nobody", "truth", "mistake", "learned", "years",
                "money", "failed",
            ],
            Niche::Gaming => &[
                "clutch", "insane", "nerf", "buff", "meta", "wiped", "carry", "rank", "speedrun",
                "glitch",
            ],
            Niche::Fitness => &[
                "form",
                "reps",
                "protein",
                "bulk",
                "cut",
                "injury",
                "mobility",
                "sets",
                "progressive",
                "recovery",
            ],
            Niche::Tech => &[
                "benchmark",
                "shipping",
                "latency",
                "database",
                "compiler",
                "model",
                "open source",
                "latency",
                "security",
                "tradeoff",
            ],
            Niche::Comedy => &[
                "joke",
                "bit",
                "crowd",
                "hell",
                "literally",
                "unhinged",
                "chaos",
                "bit",
                "punchline",
                "wait",
            ],
            Niche::Education => &[
                "because",
                "therefore",
                "example",
                "means",
                "step",
                "principle",
                "proof",
                "remember",
                "concept",
                "explain",
            ],
            Niche::Generic => &["how", "why", "never", "best", "worst", "secret", "change"],
        }
    }
}

/// Output frame shapes clipfarm renders. The crop is always taken at the
/// source's native resolution: a 4K source exports 4K pixels, a 720p source
/// is never stretched to 1080p.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Aspect {
    #[default]
    Portrait916,
    Landscape169,
    Square11,
}

impl Aspect {
    pub const ALL: [Aspect; 3] = [Aspect::Portrait916, Aspect::Landscape169, Aspect::Square11];

    pub fn label(self) -> &'static str {
        match self {
            Aspect::Portrait916 => "9:16",
            Aspect::Landscape169 => "16:9",
            Aspect::Square11 => "1:1",
        }
    }

    pub fn ratio(self) -> f64 {
        match self {
            Aspect::Portrait916 => 9.0 / 16.0,
            Aspect::Landscape169 => 16.0 / 9.0,
            Aspect::Square11 => 1.0,
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value.trim() {
            "9:16" | "vertical" | "portrait" => Ok(Aspect::Portrait916),
            "16:9" | "landscape" | "horizontal" => Ok(Aspect::Landscape169),
            "1:1" | "square" => Ok(Aspect::Square11),
            other => Err(anyhow!("Unknown aspect `{other}`. Use 9:16, 16:9 or 1:1.")),
        }
    }

    /// Largest rect of this aspect inside a `width`×`height` source, slid by
    /// `focus` (0..1 fractions). Never larger than the source, never scaled:
    /// this is the zero-downscale rule as an algorithm, not a promise. Sizes
    /// are trimmed to even numbers for H.264 yuv420p.
    pub fn crop_rect(
        self,
        width: u32,
        height: u32,
        focus_x: f64,
        focus_y: f64,
    ) -> (u32, u32, u32, u32) {
        let ratio = self.ratio();
        let source_ratio = width as f64 / height.max(1) as f64;
        let (crop_w, crop_h) = if source_ratio > ratio {
            ((height as f64 * ratio).floor(), height as f64)
        } else {
            (width as f64, (width as f64 / ratio).floor())
        };
        let crop_w = (crop_w as u32).max(2) & !1;
        let crop_h = (crop_h as u32).max(2) & !1;
        let max_x = width.saturating_sub(crop_w);
        let max_y = height.saturating_sub(crop_h);
        let x = ((max_x as f64 * focus_x.clamp(0.0, 1.0)).round() as u32) & !1;
        let y = ((max_y as f64 * focus_y.clamp(0.0, 1.0)).round() as u32) & !1;
        (x.min(max_x) & !1, y.min(max_y) & !1, crop_w, crop_h)
    }
}

/// The resolved model lane a stage ran on, recorded in the job file and shown
/// in the UI. `heuristic` is the deterministic local scorer — still a model
/// decision with a name and an effort, never an anonymous default.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ModelRecord {
    pub lane: String,
    pub model: String,
    pub effort: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl ModelRecord {
    pub fn heuristic(effort: &str) -> Self {
        Self {
            lane: "local-free".into(),
            model: "clipfarm-heuristic".into(),
            effort: effort.into(),
            reason: Some("deterministic scorer; no network".into()),
        }
    }
}

/// The measured verdict on one rendered clip. A clip that fails QA is not
/// handed over as finished; the failures name exactly what was measured.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct QaReport {
    pub passed: bool,
    pub failures: Vec<String>,
    #[serde(default)]
    pub words_expected: usize,
    #[serde(default)]
    pub words_kept: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loudness_lufs: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_dbfs: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption_contrast: Option<f64>,
    #[serde(default)]
    pub qa_attempts: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub measured_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Local,
    Remote,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Source {
    pub kind: SourceKind,
    /// Absolute path on disk. For remote sources this is the downloaded file.
    pub path: PathBuf,
    /// Original URL, when the source came from yt-dlp.
    pub url: Option<String>,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MediaInfo {
    pub duration: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub has_audio: bool,
    pub video_codec: String,
    pub audio_codec: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub probability: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Caption {
    /// Source-media time, seconds.
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default)]
    pub words: Vec<Word>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Transcript {
    pub language: String,
    pub words: Vec<Word>,
    /// Audio duration reported by the transcriber; 0 when unknown.
    pub duration: f64,
}

impl Transcript {
    pub fn words_between(&self, start: f64, end: f64) -> Vec<Word> {
        self.words
            .iter()
            .filter(|word| word.end > start && word.start < end)
            .cloned()
            .collect()
    }

    pub fn text_between(&self, start: f64, end: f64) -> String {
        self.words_between(start, end)
            .into_iter()
            .map(|word| word.text)
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptionStyle {
    Clean,
    Bold,
    Karaoke,
}

impl CaptionStyle {
    pub const ALL: [CaptionStyle; 3] = [
        CaptionStyle::Clean,
        CaptionStyle::Bold,
        CaptionStyle::Karaoke,
    ];

    pub fn label(self) -> &'static str {
        match self {
            CaptionStyle::Clean => "Clean",
            CaptionStyle::Bold => "Bold",
            CaptionStyle::Karaoke => "Karaoke",
        }
    }

    /// (foreground, highlight, outline) as ASS `&HAABBGGRR` colours, drawn by
    /// our own renderer — no Remotion.
    pub fn ass_colors(self) -> (&'static str, &'static str, &'static str) {
        match self {
            CaptionStyle::Clean => ("&H00FFFFFF", "&H0000E5FF", "&H66000000"),
            CaptionStyle::Bold => ("&H00FFFFFF", "&H0000E5FF", "&H99000000"),
            CaptionStyle::Karaoke => ("&H0000E5FF", "&H0000E5FF", "&HAA000000"),
        }
    }

    /// libass force_style string for burned-in captions. Placement is kept
    /// inside the 9:16 safe zone (bottom 24% / right 14% are platform chrome).
    pub fn force_style(self) -> &'static str {
        match self {
            CaptionStyle::Clean => {
                "FontName=Helvetica,FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H66000000,BorderStyle=1,Outline=1,Shadow=0,Alignment=2,MarginV=80"
            }
            CaptionStyle::Bold => {
                "FontName=Helvetica,FontSize=20,Bold=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H99000000,BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=110"
            }
            CaptionStyle::Karaoke => {
                "FontName=Helvetica,FontSize=20,Bold=1,PrimaryColour=&H0000E5FF,OutlineColour=&HAA000000,BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=110"
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClipSettings {
    pub vertical: bool,
    pub captions_enabled: bool,
    pub caption_style: CaptionStyle,
    pub pad_start: f64,
    pub pad_end: f64,
    /// Center of the subject as a 0..1 fraction of the source width. Used to place
    /// the 9:16 window. 0.5 is dead center.
    pub focus_x: f64,
    /// Output aspect. `None` is the legacy vertical flag's meaning, kept so
    /// saved projects from before aspects existed still load.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect: Option<Aspect>,
    /// Brand preset name applied to this clip, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    /// Loudness target in LUFS for the render; `None` means the platform's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loudness_lufs: Option<f64>,
}

impl ClipSettings {
    pub fn aspect(&self) -> Aspect {
        self.aspect.unwrap_or(if self.vertical {
            Aspect::Portrait916
        } else {
            Aspect::Landscape169
        })
    }
}

impl Default for ClipSettings {
    fn default() -> Self {
        Self {
            vertical: true,
            captions_enabled: true,
            caption_style: CaptionStyle::Bold,
            pad_start: 0.08,
            pad_end: 0.14,
            focus_x: 0.5,
            aspect: None,
            brand: None,
            loudness_lufs: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportKind {
    Raw,
    Rendered,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportRecord {
    pub path: PathBuf,
    pub kind: ExportKind,
    pub preset: String,
    pub bytes: u64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClipStatus {
    Planned,
    Kept,
    Rejected,
    Exported,
}

impl ClipStatus {
    pub fn label(self) -> &'static str {
        match self {
            ClipStatus::Planned => "planned",
            ClipStatus::Kept => "kept",
            ClipStatus::Rejected => "rejected",
            ClipStatus::Exported => "exported",
        }
    }

    /// Parse a label back, for the saved view and `clips --only`. Anything else
    /// is `None`, which the caller treats as "no status switch".
    pub fn parse(value: &str) -> Option<ClipStatus> {
        match value.trim().to_ascii_lowercase().as_str() {
            "planned" => Some(ClipStatus::Planned),
            "kept" => Some(ClipStatus::Kept),
            "rejected" => Some(ClipStatus::Rejected),
            "exported" => Some(ClipStatus::Exported),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Clip {
    pub id: Uuid,
    pub start: f64,
    pub end: f64,
    pub score: f32,
    pub hook: String,
    pub reasons: Vec<String>,
    pub title: String,
    pub caption: String,
    pub hashtags: Vec<String>,
    #[serde(default)]
    pub captions: Vec<Caption>,
    pub settings: ClipSettings,
    pub status: ClipStatus,
    #[serde(default)]
    pub thumbnail: Option<PathBuf>,
    #[serde(default)]
    pub exports: Vec<ExportRecord>,
    /// Which model lane picked this moment, and at what effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRecord>,
    /// The last QA verdict, when this clip has been rendered and measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qa: Option<QaReport>,
    /// Why the reframe landed where it did (face, energy, centre fallback…).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reframe_reason: Option<String>,
    /// The smoothed subject track the render follows, when one was measured.
    /// `None` means the static `settings.focus_x` centre.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub camera_track: Option<crate::reframe::CameraTrack>,
}

impl Clip {
    pub fn duration(&self) -> f64 {
        (self.end - self.start).max(0.0)
    }

    /// Returns an error when a clip exceeds the platform-agnostic 60s ceiling.
    pub fn validate_duration(&self) -> Result<()> {
        if self.duration() > MAX_CLIP_SECONDS + 1e-6 {
            return Err(anyhow!(
                "Clip is {:.1}s — the hard ceiling is {}s. Trim it first.",
                self.duration(),
                MAX_CLIP_SECONDS as i64
            ));
        }
        if self.duration() < 2.0 {
            return Err(anyhow!(
                "Clip is too short to export ({:.1}s).",
                self.duration()
            ));
        }
        Ok(())
    }

    pub fn enforce_cap(&mut self) {
        if self.end - self.start > MAX_CLIP_SECONDS {
            self.end = self.start + MAX_CLIP_SECONDS;
        }
        self.start = self.start.max(0.0);
        self.end = self.end.max(self.start + 2.0);
    }

    pub fn shift(&mut self, delta: f64) {
        self.start = (self.start + delta).max(0.0);
        self.end = self.end.max(self.start + 2.0);
        self.enforce_cap();
    }

    pub fn tighten(&mut self, seconds: f64) {
        let target = seconds.clamp(2.0, MAX_CLIP_SECONDS);
        if self.end - self.start > target {
            self.end = self.start + target;
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSettings {
    pub target_clips: usize,
    pub max_clip_seconds: f64,
    pub captions_enabled: bool,
    pub vertical: bool,
    /// Local-only LLM assistance; disabled by default so nothing leaves the box.
    pub llm_enabled: bool,
    /// Dead-air floor in seconds: silences longer than this are removed
    /// inside a clip. 0 disables tightening.
    #[serde(default = "default_silence_floor")]
    pub silence_floor_seconds: f64,
    /// Active brand preset name, layered over the caption style.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    /// Publish is off by default and stays off until the user enables it.
    #[serde(default)]
    pub publish_enabled: bool,
}

fn default_silence_floor() -> f64 {
    0.6
}

impl Default for ProjectSettings {
    fn default() -> Self {
        Self {
            target_clips: 6,
            max_clip_seconds: MAX_CLIP_SECONDS,
            captions_enabled: true,
            vertical: true,
            llm_enabled: false,
            silence_floor_seconds: default_silence_floor(),
            brand: None,
            publish_enabled: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub schema_version: u32,
    pub id: Uuid,
    pub name: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub niche: Niche,
    pub platform: Platform,
    pub source: Option<Source>,
    pub media: Option<MediaInfo>,
    pub transcript: Transcript,
    pub clips: Vec<Clip>,
    pub settings: ProjectSettings,
    /// Resumable stage checkpoints (`ingest`, `audio`, `transcribe`, …) with
    /// durations, so a crash resumes at the stage it stopped on.
    #[serde(default)]
    pub stages: Vec<crate::jobs::StageRecord>,
    /// Resolved model lane for the last scoring run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_record: Option<ModelRecord>,
}

impl Project {
    pub fn total_clip_seconds(&self) -> f64 {
        self.clips.iter().map(Clip::duration).sum()
    }
}
