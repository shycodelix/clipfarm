#![warn(missing_docs)]

//! clipfarm core: everything that turns a long video into short, exportable clips.
//!
//! The crate is deliberately synchronous and subprocess-based. FFmpeg, yt-dlp and
//! whisper.cpp are external tools that clipfarm orchestrates; the only "AI" that
//! requires a network is an explicitly configured, local-only Ollama endpoint.

pub mod analyze;
pub mod audio;
pub mod binaries;
pub mod brands;
pub mod cancel;
pub mod captions;
pub mod config;
pub mod export;
pub mod filter;
pub mod ingest;
pub mod jobs;
pub mod llm;
pub mod media;
pub mod metadata;
pub mod model;
pub mod models;
pub mod observe;
pub mod pipeline;
pub mod project;
pub mod qa;
pub mod refine;
pub mod reframe;
pub mod router;
pub mod share;
pub mod style_profile;
pub mod tools;
pub mod transcribe;
pub mod trends;
pub mod undo;
pub mod updates;
pub mod util;
pub mod vad;
pub mod view;

pub use analyze::{plan_clips, AnalyzeOptions, PlanOutcome};
pub use config::AppConfig;
pub use export::{
    export_all, export_all_in, export_batch, export_batch_in, export_clip, export_indices,
    export_indices_in, preview_frame, preview_strip, sidecar_subtitles, BatchReport, ExportOptions,
    ExportOutcome, Quality,
};
pub use model::{
    Aspect, Caption, CaptionStyle, Clip, ClipSettings, ExportKind, MediaInfo, ModelRecord, Niche,
    Platform, Project, QaReport, Source, SourceKind, Transcript, Word, MAX_CLIP_SECONDS,
};
pub use project::{data_dir, load_project, new_project, save_project};
pub use reframe::{track_clip, CameraTrack, TrackPoint};
pub use style_profile::{builtin_profile_named, builtin_profiles, edl, StyleProfile};
pub use tools::{
    check_runtime_dependencies, Capabilities, Inventory, Preflight, ToolSource, Tools,
};

/// Friendly one-line product promise used by the CLI and the UI.
pub const TAGLINE: &str = "Long video in. Shorts out. No cloud, no credits.";
