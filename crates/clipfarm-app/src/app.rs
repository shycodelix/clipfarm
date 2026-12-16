use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use clipfarm_core::analyze::AnalyzeOptions;
use clipfarm_core::cancel;
use clipfarm_core::export::{ExportOptions, ExportOutcome, Quality};
use clipfarm_core::model::{
    Clip, ClipStatus, ExportKind, Niche, Platform, Project, MAX_CLIP_SECONDS,
};
use clipfarm_core::observe;
use clipfarm_core::pipeline;
use clipfarm_core::project::{self, ProjectSummary};
use clipfarm_core::refine;
use clipfarm_core::tools::{self, Preflight, Tools};
use clipfarm_core::trends;
use clipfarm_core::undo;
use clipfarm_core::util::{human_bytes, human_duration};
use clipfarm_core::view::View;
use clipfarm_core::AppConfig;
use egui::{Color32, Context, Layout, Margin, RichText, ScrollArea, Sense, TextureHandle, Ui};
use uuid::Uuid;

use crate::palette;
use crate::theme::{self, Palette};
use clipfarm_core::filter::{ClipFilter, ClipSort};

fn project_qa_loudness(project: &Option<Project>, clip_id: Uuid) -> f64 {
    project
        .as_ref()
        .and_then(|project| project.clips.iter().find(|clip| clip.id == clip_id))
        .and_then(|clip| clip.qa.as_ref())
        .and_then(|qa| qa.loudness_lufs)
        .unwrap_or(f64::NAN)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Screen {
    Farm,
    Clips,
    Trends,
    Tuning,
}

impl Screen {
    fn label(self) -> &'static str {
        match self {
            Screen::Farm => "The farm",
            Screen::Clips => "The clips",
            Screen::Trends => "Trend desk",
            Screen::Tuning => "Tuning",
        }
    }

    /// The stable name saved in `config.json`, so the room survives a relaunch.
    fn slug(self) -> &'static str {
        match self {
            Screen::Farm => "farm",
            Screen::Clips => "clips",
            Screen::Trends => "trends",
            Screen::Tuning => "tuning",
        }
    }
}

/// One row in the command palette. The label is what you type against and read;
/// the command is what runs. Adding an action is one entry here, not a new
/// shortcut to learn.
#[derive(Clone)]
struct PaletteEntry {
    label: String,
    hint: String,
    command: PaletteCommand,
}

#[derive(Clone)]
enum PaletteCommand {
    Screen(Screen),
    NewHarvest,
    OpenProject(Uuid),
    RecheckTools,
    StopJob,
    AdoptTools,
    DownloadModel,
    UpdateYtdlp,
    RenderAll,
    ExportSelected(ExportKind),
    FrameStrip,
    CopyPost,
    WriteSidecar,
    WriteEdl,
    KeepFiltered,
    RejectFiltered,
    StyleFiltered,
    RenderMatches,
    ResetView,
    Undo,
    Redo,
    PrunePreviews,
    RefreshProjects,
    ClearRecents,
    /// Toggle one of the seven desk plugins (`/plugins <id>`).
    TogglePlugin(&'static str),
}

struct Job {
    label: String,
    stage: String,
    message: String,
    fraction: f32,
    started: Instant,
    /// Preview renders open in the system player and are not recorded as exports.
    preview: bool,
    /// Resolved model lane for this job, shown in the job bar.
    model: Option<String>,
}

#[derive(Clone)]
struct HarvestRequest {
    input: String,
    name: String,
    niche: Niche,
    platform: Platform,
    target_clips: usize,
    max_seconds: f64,
}

enum JobEvent {
    Progress {
        stage: String,
        fraction: f32,
        message: String,
    },
    /// A finished render plus its measured QA verdict.
    ExportedQa(Box<(ExportOutcome, clipfarm_core::model::QaReport)>),
    Harvest {
        project: Box<Project>,
        warnings: Vec<String>,
    },
    Exported(Box<ExportOutcome>),
    ModelReady(PathBuf),
    Batch {
        clips: usize,
        failed: usize,
        cancelled: bool,
        kind: ExportKind,
    },
    Frame(Box<(Uuid, f32, PathBuf, bool)>),
    Strip(Box<(Uuid, Vec<PathBuf>)>),
    Done(String),
    Failed(String),
}

struct Toast {
    text: String,
    good: bool,
    at: Instant,
}

/// Composed post copy per (clip id, platform slug), with the clip text it was
/// composed from, so an edit rebuilds it and nothing stale survives.
type PostCopyCache = HashMap<
    (Uuid, &'static str),
    (
        (String, String, Vec<String>),
        clipfarm_core::share::PostCopy,
    ),
>;

pub struct ClipfarmApp {
    dark: bool,
    screen: Screen,
    /// The room shown last frame, so leaving the clips room flushes its view
    /// state even when the search field never lost focus.
    last_screen: Screen,
    project: Option<Project>,
    projects: Vec<ProjectSummary>,
    projects_error: Option<String>,
    selected: usize,

    input: String,
    name: String,
    harvest_queue: VecDeque<HarvestRequest>,
    niche: Niche,
    platform: Platform,
    target_clips: usize,
    max_seconds: f64,

    config: AppConfig,
    /// Startup dependency check: every tool, the exact path it resolved to, and
    /// what the bundled FFmpeg can do. Refreshed from Tuning.
    preflight: Preflight,
    preflight_rx: Option<Receiver<Preflight>>,

    job: Option<Job>,
    rx: Option<Receiver<JobEvent>>,
    thumbnails: HashMap<Uuid, TextureHandle>,

    /// The last few messages, newest last. A batch render and a re-harvest can
    /// finish in the same second, and one slot would drop one of them.
    toasts: Vec<Toast>,
    warnings: Vec<String>,
    refine_text: String,
    /// The trend feed URL typed on the desk, kept while moving between screens.
    trend_url: String,
    /// A local feed file previewed on the desk; nothing from it is saved.
    trend_preview_path: String,
    trend_preview: Option<Result<Vec<trends::TrendProfile>, String>>,
    /// The saved trend override, read from disk once instead of on every frame;
    /// cleared when a refresh finishes so the desk reloads what it wrote.
    trend_override: Option<Result<Option<Vec<trends::TrendProfile>>, String>>,
    /// When the post copy last landed on the clipboard, so the button can say so
    /// instead of only the toast.
    copied_at: Option<Instant>,
    /// Composed post copy per (clip id, platform slug), rebuilt only when the
    /// clip's title, caption or hashtags change, so the inspector does not
    /// re-compose every frame.
    copy_cache: PostCopyCache,
    /// The inspector's selected clip, cloned once per (clip id, last project
    /// save) instead of on every frame. The clone exists because the inspector's
    /// text fields need `&mut` into `project.clips` while the same frame reads
    /// the clip; keeping the last one means a frame that only scrolls or draws
    /// pays for no clone at all. A save bumps `updated_at`, which invalidates it.
    inspector_clip: Option<std::sync::Arc<Clip>>,
    inspector_key: Option<(Uuid, chrono::DateTime<chrono::Utc>)>,
    /// Thumbnail decode workers. Each decodes one batch of
    /// [`THUMBNAILS_PER_FRAME`] images and hands the pixels back; the UI thread
    /// only uploads them into a texture.
    thumb_rx: Vec<Receiver<Vec<(Uuid, egui::ColorImage)>>>,
    /// The clip cards the clips room actually drew last frame, so decode work
    /// follows what is on screen, not a guess from the selection index.
    rendered_thumbs: HashSet<Uuid>,
    /// Where keyboard focus was before the palette opened, so closing it puts
    /// the caret back where it was.
    palette_return_focus: Option<egui::Id>,
    /// The palette field takes focus once per opening, even when a previous
    /// query is still filled.
    palette_focus_requested: bool,
    refine_log: Vec<String>,
    quality: Quality,
    screenshot_path: Option<PathBuf>,
    screenshot_frames: u32,
    screenshot_requested: bool,

    /// Local-only usage observation store. Created lazily after config is loaded so
    /// it respects the opt-in setting.
    observe: Option<observe::Store>,

    /// `⌘/Ctrl+K`: every action in one filterable, keyboard-driven list.
    palette_open: bool,
    palette_query: String,
    palette_selected: usize,
    /// `⌘/Ctrl+F` asked for the clips search field; focused once, next frame.
    focus_search: bool,
    /// The last few palette commands, most recent last, shown first so the thing
    /// someone does twice is one keystroke away.
    palette_recent: Vec<String>,
    /// `?` shows the shortcut list, drawn from `crate::shortcuts::SHORTCUTS`.
    help_open: bool,
    /// Frame preview per clip: where in the clip, the texture it produced, and
    /// the strip of frames around the playhead.
    frame_at: HashMap<Uuid, f32>,
    frame_previews: HashMap<Uuid, TextureHandle>,
    frame_strips: HashMap<Uuid, Vec<TextureHandle>>,
    frame_preview_due: Option<(Uuid, Instant)>,
    frame_scrub_dragging: bool,
    /// The palette, reduced-motion and zoom state the egui style was last built
    /// for, so the whole style is not rebuilt on every frame.
    applied_theme: Option<(bool, bool, f32)>,
    /// Search, switches and order for the clips room.
    clip_filter: ClipFilter,
    compare_clip: Option<Uuid>,
    trim_drag_undo: bool,
    /// Snapshots taken before an explicit edit, so Cmd/Ctrl+Z can put a clip
    /// back. `undo::Stack` owns the cap, the labels and the redo branch.
    undo: undo::Stack<Project>,
    /// A title/caption field is focused and its step is already on the stack, so
    /// one typing burst is one undo step rather than one per keystroke.
    typing_undo: bool,
    /// The seven desk plugins (`/plugins`): on by default, one switch each.
    plugins: crate::plugins::PluginHost,
}

impl ClipfarmApp {
    pub fn new(cc: &eframe::CreationContext<'_>) -> Self {
        let config = AppConfig::load();
        let dark = if config.follow_system_theme {
            cc.egui_ctx
                .system_theme()
                .map(|theme| theme == egui::Theme::Dark)
                .unwrap_or_else(|| config.dark.unwrap_or(true))
        } else {
            config.dark.unwrap_or(true)
        };
        let quality = quality_from_preset(&config.export_preset);
        let palette_recent = config.palette_recent.clone();
        let start_screen = match config.screen.as_deref() {
            Some("clips") => Screen::Clips,
            Some("trends") => Screen::Trends,
            Some("tuning") => Screen::Tuning,
            _ => Screen::Farm,
        };
        let mut app = Self {
            dark,
            screen: start_screen,
            last_screen: Screen::Farm,
            project: None,
            projects: Vec::new(),
            projects_error: None,
            selected: 0,
            input: String::new(),
            name: String::new(),
            harvest_queue: VecDeque::new(),
            niche: Niche::Podcast,
            platform: Platform::TikTok,
            target_clips: 6,
            max_seconds: MAX_CLIP_SECONDS,
            config,
            preflight: tools::pending(),
            preflight_rx: None,
            job: None,
            rx: None,
            thumbnails: HashMap::new(),
            toasts: Vec::new(),
            warnings: Vec::new(),
            refine_text: String::new(),
            refine_log: Vec::new(),
            quality,
            screenshot_path: None,
            screenshot_frames: 0,
            screenshot_requested: false,
            observe: None,
            palette_open: false,
            palette_query: String::new(),
            palette_selected: 0,
            focus_search: false,
            palette_recent,
            help_open: false,
            frame_at: HashMap::new(),
            frame_previews: HashMap::new(),
            frame_strips: HashMap::new(),
            frame_preview_due: None,
            frame_scrub_dragging: false,
            applied_theme: None,
            clip_filter: ClipFilter::default(),
            compare_clip: None,
            trim_drag_undo: false,
            undo: undo::Stack::new(20),
            typing_undo: false,
            trend_url: String::new(),
            trend_preview_path: String::new(),
            trend_preview: None,
            trend_override: None,
            copied_at: None,
            copy_cache: HashMap::new(),
            inspector_clip: None,
            inspector_key: None,
            thumb_rx: Vec::new(),
            rendered_thumbs: HashSet::new(),
            palette_return_focus: None,
            palette_focus_requested: false,
            plugins: crate::plugins::PluginHost::new(),
        };
        app.refresh_projects();
        let broken = project::unreadable_projects();
        if !broken.is_empty() {
            app.toast(
                format!(
                    "{} project file(s) could not be read. `clipfarm projects` names them.",
                    broken.len()
                ),
                false,
            );
        }
        app.observe = observe::Store::new(app.config.observe_enabled).ok();
        if let Some(observe) = app.observe.as_ref() {
            let _ = observe.append(observe::Event {
                kind: observe::EventKind::AppStarted,
                screen: None,
                source_kind: None,
                clip_count_bucket: None,
                whisper_used: None,
                llm_enabled: None,
                failure_category: None,
                refine_shape: None,
                export_kind: None,
                caption_on: None,
                vertical: None,
                encoder_bucket: None,
            });
        }
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--screenshot" => app.screenshot_path = args.next().map(PathBuf::from),
                "--prefill" => app.input = args.next().unwrap_or_default(),
                "--light" => app.dark = false,
                "--screen" => match args.next().as_deref() {
                    Some("clips") => app.screen = Screen::Clips,
                    Some("trends") => app.screen = Screen::Trends,
                    Some("tuning") => app.screen = Screen::Tuning,
                    _ => app.screen = Screen::Farm,
                },
                "--project" => {
                    if let Some(selector) = args.next() {
                        match project::load_project(&selector) {
                            Ok(project) => {
                                app.project = Some(project);
                                app.screen = Screen::Clips;
                            }
                            Err(error) => eprintln!("Could not load project: {error:#}"),
                        }
                    }
                }
                _ => {}
            }
        }
        app.recheck();
        app
    }

    fn observe_store(&mut self) -> Option<&observe::Store> {
        self.observe.as_ref()
    }

    fn record_event(&mut self, event: observe::Event) {
        if let Some(store) = self.observe_store() {
            let _ = store.append(event);
        }
    }

    fn refresh_projects(&mut self) {
        match project::list_projects() {
            Ok(projects) => {
                self.projects = projects;
                self.projects_error = None;
            }
            Err(error) => self.projects_error = Some(format!("{error:#}")),
        }
    }

    fn toggle_theme(&mut self) {
        self.dark = !self.dark;
        self.config.follow_system_theme = false;
        self.config.dark = Some(self.dark);
        let _ = self.config.save();
    }

    fn toast(&mut self, text: impl Into<String>, good: bool) {
        self.toasts.push(Toast {
            text: text.into(),
            good,
            at: Instant::now(),
        });
        if self.toasts.len() > 3 {
            self.toasts.remove(0);
        }
    }

    fn save(&mut self) {
        if let Some(project) = self.project.as_mut() {
            if let Err(error) = project::save_project(project) {
                self.toast(format!("Could not save: {error}"), false);
            }
        }
    }

    fn enqueue_harvest(&mut self) -> bool {
        let input = self.input.trim().to_string();
        if input.is_empty() {
            self.toast("Give me a file or a link first.", false);
            return false;
        }
        self.harvest_queue.push_back(HarvestRequest {
            input: input.clone(),
            name: self.name.trim().to_string(),
            niche: self.niche,
            platform: self.platform,
            target_clips: self.target_clips,
            max_seconds: self.max_seconds.min(MAX_CLIP_SECONDS),
        });
        self.input.clear();
        self.name.clear();
        self.toast(format!("Queued {}.", compact(&input, 72)), true);
        true
    }

    /// Fetch a user's HTTPS trend feed without freezing the window: the job bar
    /// and Stop already exist, so the refresh reuses them.
    fn start_trend_refresh(&mut self) {
        if self.job.is_some() {
            return;
        }
        let url = self.trend_url.trim().to_string();
        if !url.to_ascii_lowercase().starts_with("https://") {
            self.toast("Trend feeds must use HTTPS.", false);
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Refreshing trends".into(),
            stage: "trends".into(),
            message: "fetching your feed".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let event = match clipfarm_core::trends::refresh_from_url(&url) {
                Ok(count) => JobEvent::Done(format!("Refreshed {count} trend profile(s).")),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn start_harvest(&mut self) {
        if !self.input.trim().is_empty() {
            self.enqueue_harvest();
        }
        self.start_next_harvest();
    }

    fn start_next_harvest(&mut self) {
        if self.job.is_some() {
            return;
        }
        let Some(request) = self.harvest_queue.pop_front() else {
            self.toast("Add a source before starting the queue.", false);
            return;
        };
        let source_kind = if Path::new(&request.input).is_file() {
            observe::SourceKind::Local
        } else {
            observe::SourceKind::Remote
        };
        self.record_event(observe::Event {
            kind: observe::EventKind::HarvestStarted,
            screen: None,
            source_kind: Some(source_kind),
            clip_count_bucket: None,
            whisper_used: None,
            llm_enabled: None,
            failure_category: None,
            refine_shape: None,
            export_kind: None,
            caption_on: None,
            vertical: None,
            encoder_bucket: None,
        });
        let config = self.config.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Harvesting".into(),
            stage: "starting".into(),
            message: "warming up the tractor".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        self.warnings.clear();
        self.thumbnails.clear();
        self.rendered_thumbs.clear();
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<(Project, Vec<String>)> {
                let tools = Tools::discover(&config)?;
                let mut project = pipeline::create_project(
                    &tools,
                    &request.input,
                    if request.name.is_empty() {
                        None
                    } else {
                        Some(request.name)
                    },
                    request.niche,
                    request.platform,
                    &mut |fraction, message| {
                        let _ = tx.send(JobEvent::Progress {
                            stage: "ingest".into(),
                            fraction: fraction * 0.18,
                            message: message.to_string(),
                        });
                    },
                )?;
                let options = AnalyzeOptions {
                    target_clips: request.target_clips,
                    max_seconds: request.max_seconds,
                    min_seconds: 10.0,
                    clips_per_hour: 5,
                };
                let report =
                    pipeline::analyze(&tools, &mut project, &options, &mut |fraction, message| {
                        let _ = tx.send(JobEvent::Progress {
                            stage: "analyze".into(),
                            fraction: 0.18 + fraction * 0.80,
                            message: message.to_string(),
                        });
                    })?;
                Ok((project, report.warnings))
            })();
            let event = match result {
                Ok((project, warnings)) => JobEvent::Harvest {
                    project: Box::new(project),
                    warnings,
                },
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn start_reanalyze(&mut self) {
        if self.job.is_some() {
            return;
        }
        self.push_undo("re-harvest");
        let Some(mut project) = self.project.clone() else {
            return;
        };
        self.record_event(observe::Event {
            kind: observe::EventKind::HarvestStarted,
            screen: None,
            source_kind: None,
            clip_count_bucket: None,
            whisper_used: None,
            llm_enabled: None,
            failure_category: None,
            refine_shape: None,
            export_kind: None,
            caption_on: None,
            vertical: None,
            encoder_bucket: None,
        });
        let config = self.config.clone();
        let target_clips = self.target_clips;
        let max_seconds = self.max_seconds.min(MAX_CLIP_SECONDS);
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Re-harvesting".into(),
            stage: "analysis".into(),
            message: "asking the footage for a second draft".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<(Project, Vec<String>)> {
                let tools = Tools::discover(&config)?;
                let options = AnalyzeOptions {
                    target_clips,
                    max_seconds,
                    min_seconds: 10.0,
                    clips_per_hour: 5,
                };
                let report =
                    pipeline::analyze(&tools, &mut project, &options, &mut |fraction, message| {
                        let _ = tx.send(JobEvent::Progress {
                            stage: "analyze".into(),
                            fraction: fraction * 0.98,
                            message: message.to_string(),
                        });
                    })?;
                Ok((project, report.warnings))
            })();
            let event = match result {
                Ok((project, warnings)) => JobEvent::Harvest {
                    project: Box::new(project),
                    warnings,
                },
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    /// Render a small file and hand it to the system player. Not an export:
    /// nothing is recorded against the clip.
    fn start_preview(&mut self) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            self.toast("Pick a clip first.", false);
            return;
        };
        let preview_dir = project::data_dir().join("previews");
        if let Err(error) = std::fs::create_dir_all(&preview_dir) {
            self.toast(format!("Could not create {preview_dir:?}: {error}"), false);
            return;
        }
        let output = preview_dir.join(format!("{}-preview.mp4", &clip.id.to_string()[..8]));
        let config = self.config.clone();
        let project_snapshot = project.clone();
        let options = ExportOptions {
            kind: ExportKind::Rendered,
            output,
            quality: Quality::Small,
            aspect: None,
            qa_gate: false,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Previewing".into(),
            stage: "export".into(),
            message: "rendering a small file to watch".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: true,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<ExportOutcome> {
                let tools = Tools::discover(&config)?;
                clipfarm_core::export_clip(
                    &tools,
                    &project_snapshot,
                    &clip,
                    &options,
                    &mut |fraction, message| {
                        let _ = tx.send(JobEvent::Progress {
                            stage: "export".into(),
                            fraction,
                            message: message.to_string(),
                        });
                    },
                )
            })();
            let event = match result {
                Ok(outcome) => JobEvent::Exported(Box::new(outcome)),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn start_export(&mut self, kind: ExportKind) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            self.toast("Pick a clip first.", false);
            return;
        };
        let output = pipeline::export_path(project, &clip, self.selected, kind);
        let clip_id = clip.id;
        let config = self.config.clone();
        let quality = self.quality;
        let project_snapshot = project.clone();
        let options = ExportOptions {
            kind,
            output,
            quality,
            aspect: None,
            qa_gate: kind == ExportKind::Rendered,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: if kind == ExportKind::Raw {
                "Exporting raw".into()
            } else {
                "Rendering short".into()
            },
            stage: "export".into(),
            message: if kind == ExportKind::Raw {
                "copying streams, no re-encode".into()
            } else {
                "burning pixels politely".into()
            },
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let with_qa = options.qa_gate;
            let result = (|| -> anyhow::Result<Box<JobEvent>> {
                let tools = Tools::discover(&config)?;
                if with_qa {
                    let (outcome, report) = clipfarm_core::export::export_with_qa(
                        &tools,
                        &project_snapshot,
                        &clip,
                        &options,
                        &mut |fraction, message| {
                            let _ = tx.send(JobEvent::Progress {
                                stage: "export".into(),
                                fraction,
                                message: message.to_string(),
                            });
                        },
                    )?;
                    Ok(Box::new(JobEvent::ExportedQa(Box::new((outcome, report)))))
                } else {
                    let outcome = clipfarm_core::export_clip(
                        &tools,
                        &project_snapshot,
                        &clip,
                        &options,
                        &mut |fraction, message| {
                            let _ = tx.send(JobEvent::Progress {
                                stage: "export".into(),
                                fraction,
                                message: message.to_string(),
                            });
                        },
                    )?;
                    Ok(Box::new(JobEvent::Exported(Box::new(outcome))))
                }
            })();
            let event = match result {
                Ok(event) => *event,
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
            let _ = clip_id;
        });
    }

    fn poll_jobs(&mut self, ctx: &Context) {
        let preflight_result = self.preflight_rx.as_ref().map(|rx| rx.try_recv());
        match preflight_result {
            Some(Ok(report)) => {
                self.preflight = report;
                self.preflight_rx = None;
            }
            Some(Err(std::sync::mpsc::TryRecvError::Disconnected)) => {
                self.preflight_rx = None;
            }
            _ => {}
        }
        let mut finished = false;
        let mut advance_queue = false;
        let mut events = Vec::new();
        if let Some(rx) = self.rx.as_ref() {
            while let Ok(event) = rx.try_recv() {
                events.push(event);
            }
        }
        for event in events {
            match event {
                JobEvent::Progress {
                    stage,
                    fraction,
                    message,
                } => {
                    if let Some(job) = self.job.as_mut() {
                        job.stage = stage;
                        job.fraction = fraction.clamp(0.0, 1.0);
                        job.message = message;
                    }
                }
                JobEvent::Harvest { project, warnings } => {
                    advance_queue = true;
                    let clips = project.clips.len();
                    let name = project.name.clone();
                    let whisper_used = self.config.whisper_cli.is_some();
                    let llm_enabled = self.config.llm_allowed();
                    self.project = Some(*project);
                    self.selected = 0;
                    self.screen = Screen::Clips;
                    self.warnings = warnings;
                    self.thumbnails.clear();
                    self.rendered_thumbs.clear();
                    self.frame_previews.clear();
                    self.frame_strips.clear();
                    self.clip_filter = ClipFilter::default();
                    self.undo.clear();
                    self.typing_undo = false;
                    self.refresh_projects();
                    self.toast(format!("{clips} clips from “{name}”. Go be picky."), true);
                    self.record_event(observe::Event {
                        kind: observe::EventKind::HarvestCompleted,
                        screen: None,
                        source_kind: None,
                        clip_count_bucket: Some(observe::ClipCountBucket::of_clip_count(clips)),
                        whisper_used: Some(whisper_used),
                        llm_enabled: Some(llm_enabled),
                        failure_category: None,
                        refine_shape: None,
                        export_kind: None,
                        caption_on: None,
                        vertical: None,
                        encoder_bucket: None,
                    });
                    finished = true;
                }
                JobEvent::ExportedQa(pair) => {
                    let (outcome, report) = *pair;
                    let passed = report.passed;
                    let failures = report.failures.clone();
                    if let Some(project) = self.project.as_mut() {
                        if let Some(clip) = project
                            .clips
                            .iter_mut()
                            .find(|clip| clip.id == outcome.clip_id)
                        {
                            clipfarm_core::export::record_export(clip, &outcome);
                            clip.qa = Some(report);
                        }
                        if let Err(error) = project::save_project(project) {
                            self.toast(format!("Exported, but could not save: {error}"), false);
                        }
                    }
                    self.refresh_projects();
                    if passed {
                        self.toast(
                            format!(
                                "QA pass · {:.1} LUFS · {} words kept",
                                project_qa_loudness(&self.project, outcome.clip_id),
                                outcome.path.display()
                            ),
                            true,
                        );
                    } else {
                        self.toast(format!("QA FAIL: {}", failures.join("; ")), false);
                    }
                    finished = true;
                }
                JobEvent::Exported(outcome) => {
                    let preview = self.job.as_ref().map(|job| job.preview).unwrap_or(false);
                    if preview {
                        open_path(&outcome.path);
                        self.toast("Preview opened in your player.", true);
                        finished = true;
                        continue;
                    }

                    let message = format!(
                        "{} · {} · {}",
                        match outcome.kind {
                            ExportKind::Raw => "raw export",
                            ExportKind::Rendered => "rendered short",
                        },
                        human_bytes(outcome.bytes),
                        human_duration(outcome.duration)
                    );
                    if let Some(project) = self.project.as_mut() {
                        if let Some(clip) = project
                            .clips
                            .iter_mut()
                            .find(|clip| clip.id == outcome.clip_id)
                        {
                            clipfarm_core::export::record_export(clip, &outcome);
                        }
                        if let Err(error) = project::save_project(project) {
                            self.toast(format!("Exported, but could not save: {error}"), false);
                        }
                    }
                    self.refresh_projects();
                    self.toast(message, true);

                    let caption_on = self
                        .project
                        .as_ref()
                        .and_then(|p| p.clips.iter().find(|c| c.id == outcome.clip_id))
                        .map(|c| c.settings.captions_enabled);
                    let vertical = self
                        .project
                        .as_ref()
                        .and_then(|p| p.clips.iter().find(|c| c.id == outcome.clip_id))
                        .map(|c| c.settings.vertical);
                    let export_kind = match outcome.kind {
                        ExportKind::Raw => "raw",
                        ExportKind::Rendered => "rendered",
                    };
                    self.record_event(observe::Event {
                        kind: observe::EventKind::ClipExported,
                        screen: None,
                        source_kind: None,
                        clip_count_bucket: None,
                        whisper_used: None,
                        llm_enabled: None,
                        failure_category: None,
                        refine_shape: None,
                        export_kind: Some(export_kind.to_string()),
                        caption_on,
                        vertical,
                        encoder_bucket: Some(observe::EncoderBucket::from_encoder_name(
                            &outcome.encoder,
                        )),
                    });
                    finished = true;
                }
                JobEvent::ModelReady(path) => {
                    self.recheck();
                    self.toast(format!("Whisper model ready: {}", path.display()), true);
                    finished = true;
                }
                JobEvent::Batch {
                    clips,
                    failed,
                    cancelled,
                    kind,
                } => {
                    self.refresh_projects();
                    // The batch saved the project from the worker thread; reload
                    // it and keep the selection on the same clip.
                    let selected_id = self
                        .project
                        .as_ref()
                        .and_then(|project| project.clips.get(self.selected))
                        .map(|clip| clip.id);
                    if let Some(project) = self.project.as_ref() {
                        let selector = project.id.to_string();
                        if let Ok(reloaded) = project::load_project(&selector) {
                            self.project = Some(reloaded);
                        }
                    }
                    if let Some(id) = selected_id {
                        let index = self.project.as_ref().and_then(|project| {
                            project.clips.iter().position(|clip| clip.id == id)
                        });
                        if let Some(index) = index {
                            self.selected = index;
                        }
                    }
                    let label = if kind == ExportKind::Raw {
                        "raw trims"
                    } else {
                        "shorts"
                    };
                    if cancelled {
                        self.toast(
                            format!("Stopped after {clips} {label}; completed exports are kept."),
                            false,
                        );
                    } else if failed > 0 {
                        self.toast(
                            format!(
                                "{clips} exported as {label}; {failed} failed. The reason is on the clip."
                            ),
                            false,
                        );
                    } else {
                        self.toast(format!("{clips} clip(s) exported as {label}."), true);
                    }
                    finished = true;
                }
                JobEvent::Frame(payload) => {
                    let (clip_id, at, path, notify) = *payload;
                    let selected_id = self
                        .project
                        .as_ref()
                        .and_then(|project| project.clips.get(self.selected))
                        .map(|clip| clip.id);
                    let selected_at = self.frame_at.get(&clip_id).copied().unwrap_or(0.0);
                    if selected_id == Some(clip_id) && (selected_at - at).abs() < 0.001 {
                        match image::open(&path) {
                            Ok(dynamic) => {
                                let rgba = dynamic.to_rgba8();
                                let size = [rgba.width() as usize, rgba.height() as usize];
                                let image = egui::ColorImage::from_rgba_unmultiplied(size, &rgba);
                                let texture = ctx.load_texture(
                                    format!("frame-{clip_id}"),
                                    image,
                                    egui::TextureOptions::LINEAR,
                                );
                                self.frame_previews.insert(clip_id, texture);
                                self.prune_preview_caches(clip_id);
                                if notify {
                                    self.toast(
                                        "Frame grabbed. Check the cut, not the vibes.",
                                        true,
                                    );
                                }
                            }
                            Err(error) => self.toast(
                                format!("Could not read {}: {error}", path.display()),
                                false,
                            ),
                        }
                    }
                    finished = true;
                }
                JobEvent::Strip(payload) => {
                    let (clip_id, paths) = *payload;
                    // Reuse the previous strip's textures when the counts match,
                    // so repeated grabs churn no GPU handles.
                    let reusable = self
                        .frame_strips
                        .get(&clip_id)
                        .map(|strip| strip.len() == paths.len())
                        .unwrap_or(false);
                    let mut textures: Vec<TextureHandle> = Vec::with_capacity(paths.len());
                    for (index, path) in paths.iter().enumerate() {
                        if let Ok(dynamic) = image::open(path) {
                            let rgba = dynamic.to_rgba8();
                            let size = [rgba.width() as usize, rgba.height() as usize];
                            let image = egui::ColorImage::from_rgba_unmultiplied(size, &rgba);
                            if reusable {
                                if let Some(existing) = self
                                    .frame_strips
                                    .get_mut(&clip_id)
                                    .and_then(|strip| strip.get_mut(index))
                                {
                                    existing.set(image, egui::TextureOptions::LINEAR);
                                    textures.push(existing.clone());
                                    continue;
                                }
                            }
                            let texture = ctx.load_texture(
                                format!("strip-{clip_id}-{index}"),
                                image,
                                egui::TextureOptions::LINEAR,
                            );
                            textures.push(texture);
                        }
                    }
                    if textures.is_empty() {
                        self.toast("Could not read the frame strip.", false);
                    } else {
                        self.frame_strips.insert(clip_id, textures);
                        self.prune_preview_caches(clip_id);
                        self.toast(
                            format!("{} frames grabbed. Pick the better in-point.", paths.len()),
                            true,
                        );
                    }
                    finished = true;
                }
                JobEvent::Done(message) => {
                    let was_trends = self
                        .job
                        .as_ref()
                        .map(|job| job.label == "Refreshing trends")
                        .unwrap_or(false);
                    if was_trends {
                        // The feed on disk just changed; read it on the next draw.
                        self.trend_override = None;
                        self.record_event(observe::Event {
                            kind: observe::EventKind::TrendRefreshed,
                            screen: Some(observe::Screen::Trends),
                            source_kind: None,
                            clip_count_bucket: None,
                            whisper_used: None,
                            llm_enabled: None,
                            failure_category: None,
                            refine_shape: None,
                            export_kind: None,
                            caption_on: None,
                            vertical: None,
                            encoder_bucket: None,
                        });
                    }
                    self.recheck();
                    self.toast(message, true);
                    finished = true;
                }
                JobEvent::Failed(error) => {
                    if cancel::says_cancelled(&error) {
                        // A stop the user asked for is not a failure to report,
                        // and it stops the rest of the queue with it.
                        self.harvest_queue.clear();
                        let was_trends = self
                            .job
                            .as_ref()
                            .map(|job| job.label == "Refreshing trends")
                            .unwrap_or(false);
                        self.toast(
                            if was_trends {
                                "Trend refresh stopped; the saved feed is unchanged."
                            } else {
                                "Stopped."
                            },
                            false,
                        );
                        finished = true;
                        continue;
                    }
                    advance_queue = self
                        .job
                        .as_ref()
                        .map(|job| job.label == "Harvesting")
                        .unwrap_or(false);
                    let category = observe::FailureCategory::from_error_text(&error);
                    self.toast(error, false);
                    let was_trends = self
                        .job
                        .as_ref()
                        .map(|job| job.label == "Refreshing trends")
                        .unwrap_or(false);
                    if was_trends {
                        // The feed on disk just changed; read it on the next draw.
                        self.trend_override = None;
                        self.record_event(observe::Event {
                            kind: observe::EventKind::TrendRefreshFailed,
                            screen: Some(observe::Screen::Trends),
                            source_kind: None,
                            clip_count_bucket: None,
                            whisper_used: None,
                            llm_enabled: None,
                            failure_category: Some(category),
                            refine_shape: None,
                            export_kind: None,
                            caption_on: None,
                            vertical: None,
                            encoder_bucket: None,
                        });
                    }
                    self.record_event(observe::Event {
                        kind: observe::EventKind::HarvestFailed,
                        screen: None,
                        source_kind: None,
                        clip_count_bucket: None,
                        whisper_used: None,
                        llm_enabled: None,
                        failure_category: Some(category),
                        refine_shape: None,
                        export_kind: None,
                        caption_on: None,
                        vertical: None,
                        encoder_bucket: None,
                    });
                    finished = true;
                }
            }
        }
        if finished {
            self.job = None;
            self.rx = None;
            // A stop covers one job only: the next one starts uncancelled.
            cancel::reset();
            if advance_queue && !self.harvest_queue.is_empty() {
                self.start_next_harvest();
            }
        } else if self.job.is_some() || self.preflight_rx.is_some() {
            ctx.request_repaint_after(Duration::from_millis(90));
        }
        self.toasts
            .retain(|toast| toast.at.elapsed() <= Duration::from_secs(TOAST_LIFETIME_SECS));
        if !self.toasts.is_empty() {
            ctx.request_repaint_after(Duration::from_millis(400));
        }
    }

    fn load(&mut self, id: Uuid) {
        match project::load_project(&id.to_string()) {
            Ok(project) => {
                self.project = Some(project);
                self.selected = 0;
                self.thumbnails.clear();
                self.rendered_thumbs.clear();
                self.frame_previews.clear();
                self.frame_strips.clear();
                self.frame_preview_due = None;
                self.frame_scrub_dragging = false;
                self.warnings.clear();
                self.refine_log.clear();
                self.load_filter(id);
                self.undo.clear();
                self.typing_undo = false;
                self.copied_at = None;
                self.copy_cache.clear();
                self.screen = Screen::Clips;
            }
            Err(error) => self.toast(format!("{error:#}"), false),
        }
    }

    fn select_clip(&mut self, index: usize) {
        if self.selected != index {
            self.selected = index;
            self.copied_at = None;
            self.frame_previews.clear();
            self.frame_strips.clear();
            self.frame_preview_due = None;
            self.frame_scrub_dragging = false;
            if self
                .project
                .as_ref()
                .and_then(|project| project.clips.get(index))
                .map(|clip| Some(clip.id) == self.compare_clip)
                .unwrap_or(false)
            {
                self.compare_clip = None;
            }
            // Keep the copy cache for the clip now shown; drop the rest.
            let keep = self
                .project
                .as_ref()
                .and_then(|project| project.clips.get(index))
                .map(|clip| clip.id);
            self.copy_cache.retain(|(id, _), _| Some(*id) == keep);
        }
    }

    fn pick_input(&mut self, path: &Path) {
        self.input = path.display().to_string();
        if let Some(stem) = path.file_stem() {
            self.name = stem.to_string_lossy().to_string();
        }
    }

    fn ensure_thumbnails(&mut self, ctx: &Context) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let start = self.selected.saturating_sub(THUMBNAIL_HALF_WINDOW);
        let end = start
            .saturating_add(THUMBNAIL_HALF_WINDOW * 2)
            .min(project.clips.len());
        // The keep set is the union of the selection window and whatever the
        // grid drew last frame, so a filter change does not thrash textures.
        let mut keep: HashSet<Uuid> = project.clips[start..end]
            .iter()
            .map(|clip| clip.id)
            .collect();
        keep.extend(self.rendered_thumbs.iter().copied());
        self.thumbnails.retain(|id, _| keep.contains(id));

        // Full-size PNG decodes never run on the UI thread: a worker decodes a
        // small batch and hands the pixels back. What is on screen asks first;
        // with nothing rendered yet, the window around the selection does.
        let mut pending: Vec<(Uuid, PathBuf, usize)> = if self.rendered_thumbs.is_empty() {
            project.clips[start..end]
                .iter()
                .enumerate()
                .filter(|(_, clip)| !self.thumbnails.contains_key(&clip.id))
                .filter_map(|(offset, clip)| {
                    clip.thumbnail.clone().map(|path| (clip.id, path, offset))
                })
                .collect()
        } else {
            project
                .clips
                .iter()
                .enumerate()
                .filter(|(_, clip)| {
                    self.rendered_thumbs.contains(&clip.id)
                        && !self.thumbnails.contains_key(&clip.id)
                })
                .filter_map(|(offset, clip)| {
                    clip.thumbnail.clone().map(|path| (clip.id, path, offset))
                })
                .collect()
        };
        pending.sort_by_key(|(_, _, offset)| thumbnail_priority(*offset, THUMBNAIL_HALF_WINDOW));

        self.collect_thumbnail_results(ctx, &keep);
        // While a media job runs, leave the disk to FFmpeg: queued results still
        // drain, but no new decode batches start.
        if self.job.is_some() {
            return;
        }
        if pending.is_empty() || self.thumb_rx.len() >= THUMBNAIL_WORKERS {
            return;
        }
        let batch: Vec<(Uuid, PathBuf)> = pending
            .into_iter()
            .take(THUMBNAILS_PER_FRAME)
            .map(|(id, path, _)| (id, path))
            .collect();
        let (tx, rx) = std::sync::mpsc::channel();
        self.thumb_rx.push(rx);
        std::thread::spawn(move || {
            let mut decoded = Vec::with_capacity(batch.len());
            for (id, path) in batch {
                if let Ok(dynamic) = image::open(&path) {
                    let rgba = dynamic.to_rgba8();
                    let size = [rgba.width() as usize, rgba.height() as usize];
                    let image = egui::ColorImage::from_rgba_unmultiplied(size, &rgba);
                    decoded.push((id, image));
                }
            }
            let _ = tx.send(decoded);
        });
        // Without input there is no repaint, so schedule the next batch.
        ctx.request_repaint_after(Duration::from_millis(REPAINT_SOON_MS));
    }

    /// Drain finished decode workers and upload their pixels. Results for clips
    /// that left the window meanwhile are dropped, and a texture that already
    /// exists is kept instead of being rebuilt.
    fn collect_thumbnail_results(&mut self, ctx: &Context, keep: &HashSet<Uuid>) {
        let mut remaining = Vec::new();
        let mut finished = Vec::new();
        for rx in self.thumb_rx.drain(..) {
            match rx.try_recv() {
                Ok(batch) => finished.push(batch),
                Err(std::sync::mpsc::TryRecvError::Empty) => remaining.push(rx),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {}
            }
        }
        self.thumb_rx = remaining;
        for batch in finished {
            for (id, image) in batch {
                if keep.contains(&id) && !self.thumbnails.contains_key(&id) {
                    let texture = ctx.load_texture(
                        format!("thumb-{id}"),
                        image,
                        egui::TextureOptions::LINEAR,
                    );
                    self.thumbnails.insert(id, texture);
                }
            }
        }
    }

    fn reorder_enabled(&self) -> bool {
        self.clip_filter.sort == ClipSort::Plan && !self.clip_filter.active()
    }

    fn move_selected(&mut self, offset: isize) {
        if !self.reorder_enabled() {
            return;
        }
        let Some(target) = self.selected.checked_add_signed(offset) else {
            return;
        };
        let clip_id = self
            .project
            .as_ref()
            .and_then(|project| project.clips.get(self.selected))
            .map(|clip| clip.id);
        if let Some(clip_id) = clip_id {
            self.move_clip_to(clip_id, target);
        }
    }

    fn move_clip_to(&mut self, clip_id: Uuid, target: usize) {
        if !self.reorder_enabled() {
            return;
        }
        let Some(from) = self
            .project
            .as_ref()
            .and_then(|project| project.clips.iter().position(|clip| clip.id == clip_id))
        else {
            return;
        };
        if from == target {
            return;
        }
        self.push_undo("plan order");
        let selected_id = self
            .project
            .as_ref()
            .and_then(|project| project.clips.get(self.selected))
            .map(|clip| clip.id);
        let Some(project) = self.project.as_mut() else {
            return;
        };
        let clip = project.clips.remove(from);
        let destination = target.min(project.clips.len());
        project.clips.insert(destination, clip);
        self.selected = selected_id
            .and_then(|id| project.clips.iter().position(|clip| clip.id == id))
            .unwrap_or(destination.min(project.clips.len().saturating_sub(1)));
        match project::save_project(project) {
            Ok(()) => self.toast("Plan order updated.", true),
            Err(error) => self.toast(format!("Could not save order: {error}"), false),
        }
    }

    fn apply_refine(&mut self) {
        let instruction = self.refine_text.trim().to_string();
        if instruction.is_empty() {
            return;
        }
        self.push_undo("refine");
        let llm = if self.config.llm_allowed() {
            Some((
                self.config.llm_endpoint.as_str(),
                self.config.llm_model.as_str(),
            ))
        } else {
            None
        };
        let shape = {
            let Some(project) = self.project.as_mut() else {
                return;
            };
            let snapshot = project.clone();
            let Some(clip) = project.clips.get_mut(self.selected) else {
                return;
            };
            match refine::refine(&snapshot, clip, &instruction, llm) {
                Some(changes) => {
                    self.refine_log = changes;
                    self.refine_text.clear();
                    observe::RefineShape::from_refine_changes(&self.refine_log)
                }
                None => {
                    // Nothing was applied, so there is nothing to undo.
                    self.undo.discard_last();
                    self.refine_log.clear();
                    self.toast(
                        "No changes from that instruction. Try again or undo and tweak the prompt.",
                        false,
                    );
                    return;
                }
            }
        };
        self.record_event(observe::Event {
            kind: observe::EventKind::ClipRefined,
            screen: None,
            source_kind: None,
            clip_count_bucket: None,
            whisper_used: None,
            llm_enabled: None,
            failure_category: None,
            refine_shape: Some(shape),
            export_kind: None,
            caption_on: None,
            vertical: None,
            encoder_bucket: None,
        });
        if let Some(project) = self.project.as_mut() {
            if let Err(error) = project::save_project(project) {
                self.toast(format!("Could not save: {error}"), false);
            }
        }
    }

    /// Sidebar: brand, navigation, and the engine pulse.
    fn sidebar(&mut self, ui: &mut Ui, p: &Palette) {
        ui.set_width(238.0);
        // Brand lockup: mark + wordmark with tracking. The sidebar is now a
        // touch wider to breathe around the wordmark.
        let _ = theme::brand(ui, p, 38.0);
        ui.add_space(22.0);
        theme::kicker(ui, p, "Workspace");
        ui.add_space(4.0);
        for (number, screen) in [Screen::Farm, Screen::Clips, Screen::Trends, Screen::Tuning]
            .into_iter()
            .enumerate()
        {
            let selected = self.screen == screen;
            // The room's keyboard number is on the button itself, so switching
            // rooms is learned by looking rather than only by asking the reader.
            let text = format!("{} · ⌘{}", screen.label(), number + 1);
            let response = ui.add_sized(
                [206.0, 34.0],
                egui::Button::new(RichText::new(text).size(13.0).color(if selected {
                    p.ink
                } else {
                    p.muted
                }))
                .fill(if selected { p.card_alt } else { p.panel })
                .frame(false),
            );
            // The label names the room and its keyboard number, so a screen
            // reader and a new keyboard user learn the switch together.
            response.widget_info(|| {
                egui::WidgetInfo::labeled(
                    egui::WidgetType::Button,
                    true,
                    format!("{} · ⌘/Ctrl+{}", screen.label(), number + 1),
                )
            });
            if response.clicked() {
                self.screen = screen;
            }
        }
        ui.add_space(24.0);
        ui.add_space(14.0);
        let theme_label = if self.dark { "Light room" } else { "Dark room" };
        if theme::quiet(ui, p, theme_label).clicked() {
            self.toggle_theme();
        }
        ui.horizontal(|ui| {
            theme::chip(ui, p.card_alt, p.ink, "⌘K");
            ui.label(RichText::new("anything at all").size(10.5).color(p.faint));
        });
        ui.add_space(18.0);
        theme::kicker(ui, p, "Today's grain");
        ui.add_space(4.0);
        let clips = self
            .project
            .as_ref()
            .map(|project| project.clips.len())
            .unwrap_or(0);
        ui.label(
            RichText::new(if clips == 0 {
                "no clips in the barn".to_string()
            } else {
                format!("{clips} clips in the barn")
            })
            .size(12.0)
            .color(p.muted),
        );
        if let Some(project) = &self.project {
            ui.label(
                RichText::new(format!(
                    "{} · {}",
                    project.niche.label(),
                    project.platform.label()
                ))
                .size(11.0)
                .color(p.faint),
            );
        }
        ui.with_layout(Layout::bottom_up(egui::Align::Min), |ui| {
            let (dot, label) = if self.preflight.checking {
                (p.amber, "checking local tools".to_string())
            } else if self.preflight.ready {
                (p.mint, "engines ready".to_string())
            } else {
                (p.amber, "engine missing".to_string())
            };
            ui.horizontal(|ui| {
                ui.label(RichText::new("●").size(10.0).color(dot));
                ui.label(RichText::new(label).size(11.0).color(p.muted));
            });
            ui.label(
                RichText::new("clipfarm · long video in, shorts out")
                    .size(10.0)
                    .strong()
                    .color(p.muted),
            );
            ui.add_space(10.0);
            ui.label(
                RichText::new("No cloud, no credits — every render stays on this machine.")
                    .size(10.5)
                    .color(p.faint),
            );
        });
    }

    fn topbar(&mut self, ui: &mut Ui, p: &Palette) {
        ui.horizontal(|ui| {
            let project_name = self
                .project
                .as_ref()
                .map(|project| project.name.clone())
                .unwrap_or_else(|| "No harvest loaded".into());
            theme::kicker(ui, p, &project_name);
            ui.add_space(6.0);
            if let Some(project) = &self.project {
                theme::chip(
                    ui,
                    if p.dark {
                        Color32::from_rgb(38, 33, 27)
                    } else {
                        Color32::from_rgb(248, 230, 204)
                    },
                    p.amber,
                    project.platform.label(),
                );
            }
            ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                if theme::quiet(ui, p, if self.dark { "☀ light" } else { "☾ dark" }).clicked() {
                    self.toggle_theme();
                }
                if theme::secondary(ui, p, "New harvest").clicked() {
                    self.project = None;
                    self.screen = Screen::Farm;
                }
            });
        });
        if let Some(job) = &self.job {
            ui.horizontal(|ui| {
                theme::chip(
                    ui,
                    p.card_alt,
                    p.amber,
                    &format!(
                        "● {} · {} · running in the background",
                        job.label, job.stage
                    ),
                );
                if let Some(model) = &job.model {
                    ui.label(RichText::new(model.clone()).size(10.5).color(p.faint));
                }
                ui.label(
                    RichText::new(format!(
                        "{:.0}% · {}s",
                        job.fraction * 100.0,
                        job.started.elapsed().as_secs()
                    ))
                    .size(10.5)
                    .color(p.muted),
                );
            });
        } else if let Some(project) = &self.project {
            if let Some(model) = &project.model_record {
                ui.horizontal(|ui| {
                    ui.label(
                        RichText::new(format!(
                            "model {} · {} · {} effort",
                            model.lane, model.model, model.effort
                        ))
                        .size(10.5)
                        .color(p.faint),
                    );
                    if !project.stages.is_empty() {
                        let summary: Vec<String> = project
                            .stages
                            .iter()
                            .map(|stage| {
                                format!("{} {:.1}s", stage.stage, stage.duration_ms as f64 / 1000.0)
                            })
                            .collect();
                        ui.label(RichText::new(summary.join(" · ")).size(10.5).color(p.faint));
                    }
                    if let Some(next) = project.next_stage() {
                        ui.label(
                            RichText::new(format!("next: {next}"))
                                .size(10.5)
                                .color(p.muted),
                        );
                    }
                });
            }
        }
        ui.add_space(10.0);
    }

    fn screen_farm(&mut self, ui: &mut Ui, p: &Palette) {
        // Brand header: mark lockup + wordmark at the top of the canvas so the
        // app reads as clipfarm before any content.
        ui.horizontal(|ui| {
            let _ = theme::brand(ui, p, 46.0);
        });
        ui.add_space(18.0);
        ui.label(
            RichText::new("Feed the algorithm something worth watching.")
                .size(30.0)
                .strong()
                .color(p.ink),
        );
        ui.add_space(2.0);
        ui.label(
            RichText::new("Drop a VOD, paste a link, or point at a file. The dull parts get removed. The good parts get captions.")
                .size(13.5)
                .color(p.muted),
        );
        ui.add_space(18.0);

        theme::card_frame(p).show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.0));
            theme::kicker(ui, p, "Source");
            let input = ui.add(
                egui::TextEdit::singleline(&mut self.input)
                    .hint_text("https://youtube.com/watch?v=…  or  ~/Videos/interview.mp4")
                    .desired_width(f32::INFINITY)
                    .margin(egui::Margin::symmetric(10, 8)),
            );
            if input.changed() {
                if let Some(stem) = Path::new(self.input.trim()).file_stem() {
                    if self.name.is_empty() {
                        self.name = stem.to_string_lossy().to_string();
                    }
                }
            }
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.label(RichText::new("Called").size(12.0).color(p.muted));
                ui.add(
                    egui::TextEdit::singleline(&mut self.name)
                        .hint_text("project name (optional)")
                        .desired_width(240.0),
                );
                if theme::quiet(ui, p, "Clear").clicked() {
                    self.name.clear();
                }
            });
            ui.add_space(14.0);
            theme::kicker(ui, p, "Niche");
            ui.horizontal_wrapped(|ui| {
                for niche in Niche::ALL {
                    let selected = self.niche == niche;
                    if ui
                        .add(
                            egui::Button::new(
                                RichText::new(niche.label()).size(11.5).color(if selected {
                                    p.accent_ink
                                } else {
                                    p.muted
                                }),
                            )
                            .fill(if selected { p.accent } else { p.card_alt })
                            .min_size(egui::vec2(0.0, 26.0)),
                        )
                        .clicked()
                    {
                        self.niche = niche;
                    }
                }
            });
            ui.add_space(12.0);
            theme::kicker(ui, p, "Feed");
            ui.horizontal_wrapped(|ui| {
                for platform in Platform::ALL {
                    let selected = self.platform == platform;
                    if ui
                        .add(
                            egui::Button::new(
                                RichText::new(platform.label())
                                    .size(11.5)
                                    .color(if selected { p.accent_ink } else { p.muted }),
                            )
                            .fill(if selected { p.accent } else { p.card_alt })
                            .min_size(egui::vec2(0.0, 26.0)),
                        )
                        .clicked()
                    {
                        self.platform = platform;
                    }
                }
            });
            ui.add_space(14.0);
            ui.horizontal(|ui| {
                ui.vertical(|ui| {
                    theme::kicker(ui, p, "Clips to find");
                    ui.add(
                        egui::Slider::new(&mut self.target_clips, 1..=12)
                            .show_value(true)
                            .trailing_fill(true),
                    );
                    ui.label(
                        RichText::new("Be picky at review time.")
                            .size(10.0)
                            .color(p.faint),
                    );
                });
                ui.add_space(42.0);
                ui.vertical(|ui| {
                    theme::kicker(ui, p, "Maximum length");
                    ui.add(
                        egui::Slider::new(&mut self.max_seconds, 10.0..=60.0)
                            .suffix("s")
                            .show_value(true)
                            .trailing_fill(true),
                    );
                    ui.label(
                        RichText::new("60s is a wall, not a suggestion.")
                            .size(10.0)
                            .color(p.faint),
                    );
                });
            });
            ui.add_space(12.0);
            let llm_available = self.config.llm_allowed();
            ui.horizontal(|ui| {
                ui.checkbox(
                    &mut self.config.llm_enabled,
                    RichText::new("Let a local model polish titles").size(12.0),
                );
                theme::chip(
                    ui,
                    p.card_alt,
                    if llm_available { p.mint } else { p.faint },
                    if llm_available {
                        "ollama · loopback"
                    } else {
                        "heuristics only"
                    },
                );
            });
            ui.add_space(16.0);
            ui.horizontal(|ui| {
                let busy = self.job.is_some();
                let can_start =
                    !busy && (!self.harvest_queue.is_empty() || !self.input.trim().is_empty());
                if ui
                    .add_enabled(
                        can_start,
                        egui::Button::new(
                            RichText::new(if busy {
                                "Harvesting…"
                            } else if self.harvest_queue.is_empty() {
                                "Start the harvest"
                            } else {
                                "Start queue"
                            })
                            .strong()
                            .color(p.accent_ink),
                        )
                        .fill(p.accent)
                        .min_size(egui::vec2(190.0, 38.0)),
                    )
                    .clicked()
                {
                    let _ = self.config.save();
                    self.start_harvest();
                }
                if ui
                    .add_enabled(
                        !self.input.trim().is_empty(),
                        egui::Button::new("Add to queue"),
                    )
                    .clicked()
                {
                    self.enqueue_harvest();
                }
                if let Some(job) = &self.job {
                    theme::progress_bar(ui, p, job.fraction, 220.0);
                    ui.label(RichText::new(&job.message).size(11.0).color(p.muted));
                } else {
                    ui.label(
                        RichText::new(
                            "FFmpeg does the lifting. whisper.cpp adds words. You keep the taste.",
                        )
                        .size(11.0)
                        .color(p.faint),
                    );
                }
            });
        });

        if !self.harvest_queue.is_empty() {
            ui.add_space(8.0);
            theme::kicker(
                ui,
                p,
                &format!("Harvest queue · {}", self.harvest_queue.len()),
            );
            let mut queue_action = None;
            for (index, request) in self.harvest_queue.iter().enumerate() {
                ui.horizontal(|ui| {
                    let row = ui.label(
                        RichText::new(format!("{}. {}", index + 1, compact(&request.input, 62)))
                            .size(11.0)
                            .color(p.muted),
                    );
                    // The row already prints its number; the announcement adds
                    // where in the queue it is and what it will harvest.
                    row.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::WidgetType::Label,
                            true,
                            format!(
                                "queue position {} of {} · {} on {}",
                                index + 1,
                                self.harvest_queue.len(),
                                request.niche.label(),
                                request.platform.label()
                            ),
                        )
                    });
                    theme::chip(ui, p.card_alt, p.muted, request.niche.label());
                    theme::chip(ui, p.card_alt, p.muted, request.platform.label());
                    if ui
                        .add_enabled(index > 0, egui::Button::new("Move up"))
                        .clicked()
                    {
                        queue_action = Some((index, -1));
                    }
                    if ui
                        .add_enabled(
                            index + 1 < self.harvest_queue.len(),
                            egui::Button::new("Move down"),
                        )
                        .clicked()
                    {
                        queue_action = Some((index, 1));
                    }
                    if ui.button("Remove").clicked() {
                        queue_action = Some((index, 2));
                    }
                });
            }
            if let Some((index, action)) = queue_action {
                match action {
                    -1 if index > 0 => self.harvest_queue.swap(index, index - 1),
                    1 if index + 1 < self.harvest_queue.len() => {
                        self.harvest_queue.swap(index, index + 1)
                    }
                    2 => {
                        self.harvest_queue.remove(index);
                    }
                    _ => {}
                }
            }
        }

        if !self.warnings.is_empty() {
            ui.add_space(8.0);
            for warning in &self.warnings {
                ui.label(
                    RichText::new(format!("! {warning}"))
                        .size(11.0)
                        .color(p.amber),
                );
            }
        }

        ui.add_space(24.0);
        ui.horizontal(|ui| {
            theme::kicker(ui, p, "Recent harvests");
            ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                if theme::quiet(ui, p, "Refresh").clicked() {
                    self.refresh_projects();
                }
            });
        });
        if let Some(error) = &self.projects_error {
            ui.label(RichText::new(error).size(12.0).color(p.amber));
        }
        if self.projects.is_empty() {
            ui.add_space(6.0);
            theme::flat_frame(p).show(ui, |ui| {
                ui.set_width(ui.available_width().min(880.0));
                ui.label(
                    RichText::new("Nothing here but pixels and potential.")
                        .size(15.0)
                        .strong()
                        .color(p.ink),
                );
                ui.label(
                    RichText::new(
                        "Your first harvest will show up here, with its clips and its excuses.",
                    )
                    .size(12.0)
                    .color(p.muted),
                );
            });
            return;
        }
        for summary in self.projects.clone() {
            let response = egui::Frame::default()
                .fill(p.card)
                .stroke(egui::Stroke::new(1.0_f32, p.line))
                .inner_margin(Margin::symmetric(14, 10))
                .show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(
                                RichText::new(&summary.name)
                                    .size(13.5)
                                    .strong()
                                    .color(p.ink),
                            );
                            ui.label(
                                RichText::new(format!(
                                    "{} clips · {} · {} · {}",
                                    summary.clips,
                                    human_duration(summary.duration),
                                    summary.niche.label(),
                                    summary.platform.label()
                                ))
                                .size(11.0)
                                .color(p.faint),
                            );
                        });
                        ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                            if theme::quiet(ui, p, "Open").clicked() {
                                self.load(summary.id);
                            }
                            theme::chip(ui, p.card_alt, p.muted, &summary.id.to_string()[..8]);
                        });
                    });
                })
                .response;
            if response.interact(Sense::click()).clicked() {
                self.load(summary.id);
            }
            ui.add_space(2.0);
        }
    }

    fn clip_card(
        &self,
        ui: &mut Ui,
        p: &Palette,
        clip: &Clip,
        index: usize,
        selected: bool,
    ) -> bool {
        let response = egui::Frame::default()
            .fill(if selected { p.card_alt } else { p.card })
            .stroke(egui::Stroke::new(
                1.0_f32,
                if selected { p.accent } else { p.line },
            ))
            .inner_margin(Margin::same(12))
            .show(ui, |ui| {
                ui.set_width(236.0);
                let (rect, hover) =
                    ui.allocate_exact_size(egui::vec2(236.0, 132.0), Sense::hover());
                if let Some(texture) = self.thumbnails.get(&clip.id) {
                    ui.painter().image(
                        texture.id(),
                        rect,
                        egui::Rect::from_min_max(egui::pos2(0.0, 0.0), egui::pos2(1.0, 1.0)),
                        Color32::WHITE,
                    );
                } else {
                    ui.painter().rect_filled(rect, 6.0, p.card_alt);
                    ui.painter().text(
                        rect.center(),
                        egui::Align2::CENTER_CENTER,
                        "still loading",
                        egui::FontId::proportional(11.0),
                        p.faint,
                    );
                    hover.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::WidgetType::Button,
                            true,
                            format!("thumbnail for clip {} is loading", index + 1),
                        )
                    });
                }
                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    theme::chip(ui, p.accent, p.accent_ink, &format!("{:.0}", clip.score));
                    ui.label(
                        RichText::new(format!("{:.1}s", clip.duration()))
                            .size(11.0)
                            .strong()
                            .color(p.ink),
                    );
                    ui.label(
                        RichText::new(format!("#{}", index + 1))
                            .size(10.5)
                            .color(p.faint),
                    );
                });
                ui.label(
                    RichText::new(compact(&clip.title, 48))
                        .size(12.5)
                        .strong()
                        .color(p.ink),
                )
                .on_hover_text(clip.title.as_str());
                if !clip.hook.is_empty() && clip.hook != clip.title {
                    ui.label(
                        RichText::new(compact(&clip.hook, 62))
                            .size(11.0)
                            .color(p.muted),
                    )
                    .on_hover_text(clip.hook.as_str());
                }
            })
            .response;
        // One control for a screen reader: the card announces its position, the
        // selection state and the title instead of three loose labels.
        let clicked = response.interact(Sense::click());
        let total = self
            .project
            .as_ref()
            .map(|project| project.clips.len())
            .unwrap_or(0);
        let state = if selected { "selected" } else { "not selected" };
        clicked.widget_info(|| {
            egui::WidgetInfo::labeled(
                egui::WidgetType::Button,
                true,
                format!(
                    "clip {} of {total}, {}, {}, {}",
                    index + 1,
                    state,
                    clip.status.label(),
                    compact(&clip.title, 48)
                ),
            )
        });
        clicked.clicked()
    }

    fn screen_clips(&mut self, ui: &mut Ui, p: &Palette) {
        if self.project.is_none() {
            theme::flat_frame(p).show(ui, |ui| {
                ui.set_width(ui.available_width().min(720.0));
                ui.label(
                    RichText::new("The barn is empty.")
                        .size(22.0)
                        .strong()
                        .color(p.ink),
                );
                ui.label(
                    RichText::new(
                        "Start a harvest and this room fills with short, loud little files.",
                    )
                    .size(13.0)
                    .color(p.muted),
                );
                ui.add_space(10.0);
                if theme::primary(ui, p, "Start a harvest").clicked() {
                    self.screen = Screen::Farm;
                }
            });
            return;
        }

        let mut do_export: Option<ExportKind> = None;
        let mut do_preview = false;
        let mut do_render_all = false;
        let mut do_frame = false;
        let mut do_strip = false;
        let mut do_inpoint: Option<usize> = None;
        let mut filter_changed = false;
        let mut do_clear_filter = false;
        let mut do_keep = false;
        let mut do_reject = false;
        let mut do_style = false;
        let mut do_render_matches = false;
        let mut begin_typing = false;
        let mut end_typing = false;
        let mut toggle_captions: Option<bool> = None;
        let mut toggle_vertical: Option<bool> = None;
        let mut caption_word_edit: Option<(usize, String)> = None;
        let mut caption_word_hide: Option<usize> = None;
        let mut aspect_pick: Option<clipfarm_core::model::Aspect> = None;
        let mut brand_pick: Option<String> = None;
        let mut publish_toggle: Option<bool> = None;
        let mut do_undo = false;
        let mut do_redo = false;
        let mut do_reanalyze = false;
        let mut do_refine = false;
        let mut do_move: Option<isize> = None;
        let mut do_reorder: Option<(Uuid, usize)> = None;
        let mut trim_update: Option<(f64, f64)> = None;
        let mut trim_drag_active = false;
        let mut dirty = false;
        let mut copy_post: Option<String> = None;

        let (project_id, name, niche, platform, clip_count) = {
            let project = self.project.as_ref().unwrap();
            (
                project.id,
                project.name.clone(),
                project.niche,
                project.platform,
                project.clips.len(),
            )
        };
        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(RichText::new(&name).size(24.0).strong().color(p.ink));
                ui.label(
                    RichText::new(format!(
                        "{clip_count} clips · {} · {} · every clip capped at 60s",
                        niche.label(),
                        platform.label()
                    ))
                    .size(11.5)
                    .color(p.faint),
                );
            });
            ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                if theme::secondary(ui, p, "Re-harvest").clicked() {
                    do_reanalyze = true;
                }
                if theme::secondary(ui, p, "Render all").clicked() {
                    do_render_all = true;
                }
                if let Some(label) = self.undo.undo_label() {
                    if theme::quiet(ui, p, &format!("Undo {label}")).clicked() {
                        do_undo = true;
                    }
                }
                if let Some(label) = self.undo.redo_label() {
                    if theme::quiet(ui, p, &format!("Redo {label}")).clicked() {
                        do_redo = true;
                    }
                }
            });
        });
        for warning in &self.warnings {
            ui.label(
                RichText::new(format!("! {warning}"))
                    .size(10.5)
                    .color(p.amber),
            );
        }
        ui.add_space(10.0);

        if self
            .project
            .as_ref()
            .map(|project| project.clips.is_empty())
            .unwrap_or(true)
        {
            theme::flat_frame(p).show(ui, |ui| {
                ui.label(
                    RichText::new("No clips yet. The machines are stretching.")
                        .size(15.0)
                        .color(p.ink),
                );
                ui.label(
                    RichText::new("Re-harvest this project, or go back and start a new one.")
                        .size(12.0)
                        .color(p.muted),
                );
                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    if theme::primary(ui, p, "Re-harvest").clicked() {
                        self.start_reanalyze();
                    }
                    if theme::secondary(ui, p, "Start a new harvest").clicked() {
                        self.screen = Screen::Farm;
                        self.project = None;
                    }
                });
            });
            return;
        }

        ui.add_space(8.0);
        ui.horizontal_wrapped(|ui| {
            let search = ui.add(
                egui::TextEdit::singleline(&mut self.clip_filter.query)
                    .hint_text("search titles, captions, hooks…")
                    .desired_width(200.0),
            );
            if self.focus_search {
                search.request_focus();
                self.focus_search = false;
            }
            // Say what the field narrows, so the filter is never only visible as
            // text a screen-reader user has to hunt for.
            let narrowing = match self.clip_filter.query.trim() {
                "" => "search titles, captions and hooks".to_string(),
                query => format!("search: {query}"),
            };
            search.widget_info(|| {
                egui::WidgetInfo::labeled(egui::WidgetType::TextEdit, true, &narrowing)
            });
            // The list filters live; the file is written when focus leaves, so a
            // search is not a disk write per keystroke.
            if search.lost_focus() {
                filter_changed = true;
            }
            if ui
                .checkbox(
                    &mut self.clip_filter.only_unexported,
                    RichText::new("unexported").size(11.5),
                )
                .changed()
            {
                filter_changed = true;
            }
            if ui
                .checkbox(
                    &mut self.clip_filter.only_captions_off,
                    RichText::new("captions off").size(11.5),
                )
                .changed()
            {
                filter_changed = true;
            }
            ui.label(RichText::new("sort").size(10.5).color(p.faint));
            for sort in ClipSort::ALL {
                let selected = self.clip_filter.sort == sort;
                if ui
                    .selectable_label(selected, RichText::new(sort.label()).size(11.0))
                    .clicked()
                {
                    self.clip_filter.sort = sort;
                    filter_changed = true;
                }
            }
            if self.clip_filter.active() {
                if theme::quiet(ui, p, "Clear").clicked() {
                    self.clip_filter = ClipFilter::default();
                    filter_changed = true;
                }
                if theme::quiet(ui, p, "Keep these").clicked() {
                    do_keep = true;
                }
                if theme::quiet(ui, p, "Reject these").clicked() {
                    do_reject = true;
                }
                if theme::quiet(ui, p, "Style these").clicked() {
                    do_style = true;
                }
                if theme::quiet(ui, p, "Render these").clicked() {
                    do_render_matches = true;
                }
            }
        });
        ui.add_space(4.0);

        let visible = self
            .project
            .as_ref()
            .map(|project| self.clip_filter.order(&project.clips))
            .unwrap_or_default();
        let total = self
            .project
            .as_ref()
            .map(|project| project.clips.len())
            .unwrap_or(0);

        let allow_reorder = self.reorder_enabled();
        ui.horizontal_top(|ui| {
            // Clip grid.
            let grid_width = (ui.available_width() - 352.0).max(480.0);
            ScrollArea::vertical()
                .id_salt(("clip-grid", project_id))
                .max_height(ui.available_height() - 8.0)
                .show(ui, |ui| {
                    ui.set_width(grid_width);
                    if visible.is_empty() {
                        theme::flat_frame(p).show(ui, |ui| {
                            ui.label(
                                RichText::new("No clip matches that filter.")
                                    .size(15.0)
                                    .strong()
                                    .color(p.ink),
                            );
                            ui.label(
                                RichText::new(format!(
                                    "{total} clips are in the barn; clear the filter to see them."
                                ))
                                .size(12.0)
                                .color(p.muted),
                            );
                            ui.add_space(6.0);
                            if theme::secondary(ui, p, "Clear the filter").clicked() {
                                do_clear_filter = true;
                            }
                        });
                    } else if self.clip_filter.active() {
                        ui.label(
                            RichText::new(format!("{} of {total} clips", visible.len()))
                                .size(10.5)
                                .color(p.faint),
                        );
                    }
                    ui.horizontal_wrapped(|ui| {
                        let mut do_select: Option<usize> = None;
                        let mut rendered: HashSet<Uuid> = HashSet::new();
                        for index in visible {
                            // The clips are borrowed, not cloned per frame: a
                            // card is a read, and every mutation is deferred.
                            let Some(clip) = self
                                .project
                                .as_ref()
                                .and_then(|project| project.clips.get(index))
                            else {
                                continue;
                            };
                            rendered.insert(clip.id);
                            if allow_reorder {
                                let (zone, payload) =
                                    ui.dnd_drop_zone::<Uuid, _>(egui::Frame::default(), |ui| {
                                        ui.dnd_drag_source(
                                            egui::Id::new(("clip-order", clip.id)),
                                            clip.id,
                                            |ui| {
                                                self.clip_card(
                                                    ui,
                                                    p,
                                                    clip,
                                                    index,
                                                    index == self.selected,
                                                )
                                            },
                                        )
                                        .inner
                                    });
                                if zone.inner {
                                    do_select = Some(index);
                                }
                                if let Some(source) = payload {
                                    if *source != clip.id {
                                        do_reorder = Some((*source, index));
                                    }
                                }
                            } else {
                                // A stable id per clip card, so egui's own widget
                                // ids do not move when the plan order changes.
                                let clicked = ui
                                    .push_id(clip.id, |ui| {
                                        self.clip_card(ui, p, clip, index, index == self.selected)
                                    })
                                    .inner;
                                if clicked {
                                    do_select = Some(index);
                                }
                            }
                        }
                        self.rendered_thumbs = rendered;
                        if let Some(index) = do_select {
                            self.select_clip(index);
                            self.refine_log.clear();
                        }
                    });
                });

            ui.add_space(10.0);
            // Inspector.
            let inspector_width = 330.0;
            ScrollArea::vertical()
                .id_salt(("inspector", project_id))
                .max_height(ui.available_height() - 8.0)
                .show(ui, |ui| {
                    ui.set_width(inspector_width);
                    // The scroll area sits inside a horizontal layout; force a
                    // vertical stack or every field lands on one runaway row.
                    ui.vertical(|ui| {
                        // The inspector's clip is a cached clone, keyed by clip
                        // id and the project's last save: the fields below need
                        // `&mut` into project.clips, which a borrow of the clip
                        // cannot survive. Only a save (which bumps updated_at)
                        // or a different selection can change this clip, so an
                        // idle frame pays no clone.
                        let next_key = self.project.as_ref().and_then(|project| {
                            project
                                .clips
                                .get(self.selected)
                                .map(|clip| (clip.id, project.updated_at))
                        });
                        if self.inspector_key != next_key {
                            self.inspector_clip = self
                                .project
                                .as_ref()
                                .and_then(|project| project.clips.get(self.selected))
                                .cloned()
                                .map(std::sync::Arc::new);
                            self.inspector_key = next_key;
                        }
                        let Some(clip) = self.inspector_clip.clone() else {
                            return;
                        };
                        // One composition per clip and platform, reused across
                        // frames and shared by the copy button and the palette.
                        let copy = Self::cached_post_copy(
                            &mut self.copy_cache,
                            clip.as_ref(),
                            platform,
                        );
                        if allow_reorder {
                            ui.horizontal(|ui| {
                                if ui
                                    .add_enabled(
                                        self.selected > 0,
                                        egui::Button::new("↑ Move earlier").frame(false),
                                    )
                                    .clicked()
                                {
                                    do_move = Some(-1);
                                }
                                if ui
                                    .add_enabled(
                                        self.selected + 1 < clip_count,
                                        egui::Button::new("↓ Move later").frame(false),
                                    )
                                    .clicked()
                                {
                                    do_move = Some(1);
                                }
                            });
                        }
                        egui::Frame::default()
                            .fill(p.card)
                            .inner_margin(Margin::same(16))
                            .show(ui, |ui| {
                                ui.set_width(inspector_width - 32.0);
                                let (preview_rect, preview_hover) = ui.allocate_exact_size(
                                    egui::vec2(ui.available_width(), 110.0),
                                    Sense::hover(),
                                );
                                if let Some(texture) = self.thumbnails.get(&clip.id) {
                                    ui.painter().image(
                                        texture.id(),
                                        preview_rect,
                                        egui::Rect::from_min_max(
                                            egui::pos2(0.0, 0.0),
                                            egui::pos2(1.0, 1.0),
                                        ),
                                        Color32::WHITE,
                                    );
                                } else {
                                    ui.painter().rect_filled(preview_rect, 6.0, p.card_alt);
                                    ui.painter().text(
                                        preview_rect.center(),
                                        egui::Align2::CENTER_CENTER,
                                        "no still yet",
                                        egui::FontId::proportional(11.0),
                                        p.faint,
                                    );
                                    preview_hover.widget_info(|| {
                                        egui::WidgetInfo::labeled(
                                            egui::WidgetType::Button,
                                            true,
                                            format!(
                                                "the inspector still for clip {} has not been grabbed yet",
                                                self.selected + 1
                                            ),
                                        )
                                    });
                                }
                                ui.add_space(10.0);
                                ui.horizontal(|ui| {
                                    theme::chip(
                                        ui,
                                        p.accent,
                                        p.accent_ink,
                                        &format!("{:.0} hook", clip.score),
                                    );
                                    theme::chip(
                                        ui,
                                        p.card_alt,
                                        p.muted,
                                        &format!("{:.1}s", clip.duration()),
                                    );
                                    if !clip.exports.is_empty() {
                                        theme::chip(ui, p.card_alt, p.mint, "exported");
                                    }
                                });
                                ui.add_space(8.0);
                                theme::kicker(ui, p, "Title");
                                if let Some(project) = self.project.as_mut() {
                                    if let Some(clip) = project.clips.get_mut(self.selected) {
                                        let response = ui.add(
                                            egui::TextEdit::multiline(&mut clip.title)
                                                .desired_rows(2)
                                                .desired_width(f32::INFINITY),
                                        );
                                        if response.gained_focus() {
                                            begin_typing = true;
                                        }
                                        if response.lost_focus() {
                                            end_typing = true;
                                        }
                                        if response.changed() {
                                            dirty = true;
                                        }
                                    }
                                }
                                ui.add_space(8.0);
                                theme::kicker(ui, p, "Caption on the post");
                                if let Some(project) = self.project.as_mut() {
                                    if let Some(clip) = project.clips.get_mut(self.selected) {
                                        let response = ui.add(
                                            egui::TextEdit::multiline(&mut clip.caption)
                                                .desired_rows(2)
                                                .desired_width(f32::INFINITY),
                                        );
                                        if response.gained_focus() {
                                            begin_typing = true;
                                        }
                                        if response.lost_focus() {
                                            end_typing = true;
                                        }
                                        if response.changed() {
                                            dirty = true;
                                        }
                                        ui.label(
                                            RichText::new(
                                                clip.hashtags
                                                    .iter()
                                                    .map(|tag| format!("#{tag}"))
                                                    .collect::<Vec<_>>()
                                                    .join(" "),
                                            )
                                            .size(11.0)
                                            .color(p.muted),
                                        );
                                        // The copy that leaves with the export: trimmed to
                                        // the platform's own budgets, so a paste needs no
                                        // second edit on the phone. Composed once per clip
                                        // above and cached.
                                        let limits = clipfarm_core::share::limits(platform);
                                        let title_cut = copy.title.chars().count()
                                            < clip.title.trim().chars().count();
                                        let caption_cut = copy.caption.chars().count()
                                            < clip.caption.trim().chars().count();
                                        let trimmed = title_cut || caption_cut;
                                        ui.add_space(6.0);
                                        let copied = self
                                            .copied_at
                                            .map(|at| at.elapsed().as_millis() < 1_200)
                                            .unwrap_or(false);
                                        ui.horizontal_wrapped(|ui| {
                                            let button =
                                                if copied { "Copied ✓" } else { "Copy post" };
                                            if theme::quiet(ui, p, button).clicked() {
                                                copy_post = Some(copy.text());
                                            }
                                            if trimmed {
                                                theme::chip(
                                                    ui,
                                                    p.card_alt,
                                                    p.amber,
                                                    "trimmed to fit",
                                                );
                                            }
                                            ui.label(
                                                RichText::new(format!(
                                                    "{} · title {}/{} · caption {}/{}",
                                                    platform.label(),
                                                    copy.title.chars().count(),
                                                    limits.title_chars,
                                                    copy.caption.chars().count(),
                                                    limits.caption_chars
                                                ))
                                                .size(10.5)
                                                .color(p.faint),
                                            );
                                        });
                                    }
                                }
                                ui.collapsing("Compare hooks", |ui| {
                                    let candidates: Vec<(Uuid, String, String)> = self
                                        .project
                                        .as_ref()
                                        .map(|project| {
                                            project
                                                .clips
                                                .iter()
                                                .filter(|candidate| candidate.id != clip.id)
                                                .map(|candidate| {
                                                    (
                                                        candidate.id,
                                                        candidate.title.clone(),
                                                        candidate.hook.clone(),
                                                    )
                                                })
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                    let chosen = self.compare_clip.and_then(|id| {
                                        candidates.iter().find(|candidate| candidate.0 == id)
                                    });
                                    egui::ComboBox::from_id_salt(("compare-hook", clip.id))
                                        .selected_text(
                                            chosen
                                                .map(|candidate| compact(&candidate.1, 34))
                                                .unwrap_or_else(|| "Choose another clip".into()),
                                        )
                                        .show_ui(ui, |ui| {
                                            for (id, title, _) in &candidates {
                                                ui.selectable_value(
                                                    &mut self.compare_clip,
                                                    Some(*id),
                                                    compact(title, 34),
                                                );
                                            }
                                        });
                                    if let Some((_, title, hook)) =
                                        self.compare_clip.and_then(|id| {
                                            candidates.iter().find(|candidate| candidate.0 == id)
                                        })
                                    {
                                        ui.columns(2, |columns| {
                                            columns[0].label("Selected");
                                            columns[0].label(&clip.hook);
                                            columns[1].label(compact(title, 30));
                                            columns[1].label(hook);
                                        });
                                    } else if candidates.is_empty() {
                                        ui.label("Add another clip to compare its hook.");
                                    }
                                });
                                ui.add_space(10.0);
                                ui.horizontal_wrapped(|ui| {
                                    if let Some(project) = self.project.as_mut() {
                                        if let Some(clip) = project.clips.get_mut(self.selected) {
                                            // The toggles are applied after the inspector, so
                                            // the undo snapshot is taken before the change.
                                            let mut captions_enabled =
                                                clip.settings.captions_enabled;
                                            if ui
                                                .checkbox(
                                                    &mut captions_enabled,
                                                    RichText::new("captions").size(12.0),
                                                )
                                                .changed()
                                            {
                                                toggle_captions = Some(captions_enabled);
                                            }
                                            let mut vertical = clip.settings.vertical;
                                            if ui
                                                .checkbox(
                                                    &mut vertical,
                                                    RichText::new("9:16").size(12.0),
                                                )
                                                .changed()
                                            {
                                                toggle_vertical = Some(vertical);
                                            }
                                        }
                                    }
                                });
                                ui.add_space(10.0);
                                theme::kicker(ui, p, "Refine like a human");
                                ui.add(
                                    egui::TextEdit::singleline(&mut self.refine_text)
                                        .hint_text("“30 seconds, tighter, captions off”")
                                        .desired_width(f32::INFINITY),
                                );
                                ui.horizontal_wrapped(|ui| {
                                    for suggestion in
                                        ["30 seconds", "tighter", "start 2s later", "captions off"]
                                    {
                                        if theme::quiet(ui, p, suggestion).clicked() {
                                            self.refine_text = suggestion.to_string();
                                        }
                                    }
                                });
                                if ui
                                    .add(
                                        egui::Button::new(
                                            RichText::new("Apply edit")
                                                .strong()
                                                .color(p.accent_ink),
                                        )
                                        .fill(p.accent)
                                        .min_size(egui::vec2(ui.available_width(), 30.0)),
                                    )
                                    .clicked()
                                {
                                    do_refine = true;
                                }
                                for change in &self.refine_log {
                                    ui.label(
                                        RichText::new(format!("· {change}"))
                                            .size(11.0)
                                            .color(p.mint),
                                    );
                                }
                                // Caption word editor: click a word's ✎ to fix
                                // a mis-hearing, ✕ to hide it from the captions.
                                // Words feed the pop renderer, so the fix lands
                                // in the burn and the SRT alike.
                                ui.add_space(10.0);
                                theme::kicker(ui, p, "Caption words");
                                let caption_words: Vec<String> = clip
                                    .captions
                                    .iter()
                                    .flat_map(|caption| {
                                        caption.words.iter().map(|word| word.text.clone())
                                    })
                                    .collect();
                                if caption_words.is_empty() {
                                    ui.label(
                                        RichText::new("No word captions on this clip.")
                                            .size(11.0)
                                            .color(p.faint),
                                    );
                                } else {
                                    for (word_index, word_text) in caption_words.iter().enumerate() {
                                        ui.horizontal(|ui| {
                                            ui.label(RichText::new(word_text).size(11.5).color(p.muted));
                                            let mut edited = word_text.clone();
                                            let response = ui.add(
                                                egui::TextEdit::singleline(&mut edited)
                                                    .desired_width(110.0)
                                                    .hint_text("fix word"),
                                            );
                                            if response.lost_focus() && edited != *word_text && !edited.trim().is_empty() {
                                                caption_word_edit = Some((word_index, edited));
                                            }
                                            if ui.button("✕").clicked() {
                                                caption_word_hide = Some(word_index);
                                            }
                                        });
                                    }
                                }
                                ui.add_space(10.0);
                                theme::kicker(ui, p, "Aspect");
                                let current_aspect = clip.settings.aspect();
                                ui.horizontal_wrapped(|ui| {
                                    for aspect in clipfarm_core::model::Aspect::ALL {
                                        let selected = aspect == current_aspect;
                                        if ui
                                            .add(
                                                egui::Button::new(
                                                    RichText::new(aspect.label()).size(11.5).color(
                                                        if selected { p.accent_ink } else { p.muted },
                                                    ),
                                                )
                                                .fill(if selected { p.accent } else { p.card_alt }),
                                            )
                                            .clicked()
                                            && !selected
                                        {
                                            aspect_pick = Some(aspect);
                                        }
                                    }
                                });
                                let brands = clipfarm_core::brands::list_brands();
                                if !brands.is_empty() {
                                    ui.add_space(8.0);
                                    theme::kicker(ui, p, "Brand preset");
                                    ui.horizontal_wrapped(|ui| {
                                        for brand in &brands {
                                            if theme::quiet(ui, p, &brand.name).clicked() {
                                                brand_pick = Some(brand.name.clone());
                                            }
                                        }
                                    });
                                }
                                if let Some(model) = &clip.model {
                                    ui.add_space(8.0);
                                    ui.label(
                                        RichText::new(format!(
                                            "picked by {} · {} · {} effort",
                                            model.lane, model.model, model.effort
                                        ))
                                        .size(10.5)
                                        .color(p.faint),
                                    );
                                }
                                if let Some(reason) = &clip.reframe_reason {
                                    ui.label(
                                        RichText::new(format!("reframe: {reason}"))
                                            .size(10.5)
                                            .color(p.faint),
                                    );
                                }
                                if let Some(qa) = &clip.qa {
                                    ui.add_space(6.0);
                                    let (lufs, peak, contrast) = (
                                        qa.loudness_lufs.unwrap_or(f64::NAN),
                                        qa.peak_dbfs.unwrap_or(f64::NAN),
                                        qa.caption_contrast.unwrap_or(f64::NAN),
                                    );
                                    ui.label(
                                        RichText::new(format!(
                                            "QA {} · {lufs:.1} LUFS · peak {peak:.1} dBFS · contrast {contrast:.1}:1 · words {}/{}",
                                            if qa.passed { "PASS" } else { "FAIL" },
                                            qa.words_kept,
                                            qa.words_expected,
                                        ))
                                        .size(11.0)
                                        .color(if qa.passed { p.mint } else { p.amber }),
                                    );
                                    for failure in &qa.failures {
                                        ui.label(
                                            RichText::new(format!("✗ {failure}"))
                                                .size(10.5)
                                                .color(p.amber),
                                        );
                                    }
                                }
                                ui.add_space(10.0);
                                theme::kicker(ui, p, "Publish (off by default)");
                                let mut publish_on = self
                                    .project
                                    .as_ref()
                                    .map(|project| project.settings.publish_enabled)
                                    .unwrap_or(false);
                                if ui
                                    .checkbox(
                                        &mut publish_on,
                                        RichText::new("allow publishing after approval").size(12.0),
                                    )
                                    .changed()
                                {
                                    publish_toggle = Some(publish_on);
                                }
                                ui.label(
                                    RichText::new(
                                        "Exact title, caption and hashtags are shown for approval first; nothing posts from here without it.",
                                    )
                                    .size(10.5)
                                    .color(p.faint),
                                );
                                ui.add_space(12.0);
                                ui.separator();
                                ui.add_space(8.0);
                                theme::kicker(ui, p, "Export");
                                ui.label(
                                    RichText::new(
                                        "Raw keeps your options. Rendered keeps your dignity.",
                                    )
                                    .size(11.0)
                                    .color(p.faint),
                                );
                                ui.add_space(6.0);
                                theme::kicker(ui, p, "Trim handles");
                                let source_end = self
                                    .project
                                    .as_ref()
                                    .and_then(|project| project.media.as_ref())
                                    .map(|media| media.duration)
                                    .unwrap_or(clip.end);
                                let mut in_point = clip.start;
                                let in_min = (clip.end - MAX_CLIP_SECONDS).max(0.0);
                                let in_max = (clip.end - 2.0).max(in_min);
                                let in_response = ui.add(
                                    egui::Slider::new(&mut in_point, in_min..=in_max)
                                        .text("In")
                                        .suffix("s"),
                                );
                                // The value is only half of it: a screen reader
                                // needs the bounds the arrow keys may cross.
                                in_response.widget_info(|| {
                                    egui::WidgetInfo::labeled(
                                        egui::WidgetType::Slider,
                                        true,
                                        format!(
                                            "In point · {in_min:.1}–{in_max:.1}s, now {in_point:.1}s"
                                        ),
                                    )
                                });
                                let mut out_point = clip.end;
                                let out_min = in_point + 2.0;
                                let out_max =
                                    source_end.min(in_point + MAX_CLIP_SECONDS).max(out_min);
                                let out_response = ui.add(
                                    egui::Slider::new(&mut out_point, out_min..=out_max)
                                        .text("Out")
                                        .suffix("s"),
                                );
                                out_response.widget_info(|| {
                                    egui::WidgetInfo::labeled(
                                        egui::WidgetType::Slider,
                                        true,
                                        format!(
                                            "Out point · {out_min:.1}–{out_max:.1}s, now {out_point:.1}s"
                                        ),
                                    )
                                });
                                if in_response.changed() || out_response.changed() {
                                    trim_update = Some((in_point, out_point));
                                }
                                trim_drag_active |= in_response.dragged() || out_response.dragged();
                                ui.add_space(6.0);
                                let frame_at = self.frame_at.entry(clip.id).or_insert(0.0);
                                let frame_end = clip.duration().max(0.1) as f32;
                                *frame_at = (*frame_at).clamp(0.0, frame_end);
                                let frame_response = ui
                                    .horizontal(|ui| {
                                        ui.label(RichText::new("Frame").size(10.5).color(p.faint));
                                        let slider = ui.add(
                                            egui::Slider::new(frame_at, 0.0..=frame_end)
                                                .suffix("s")
                                                .show_value(true),
                                        );
                                        slider.widget_info(|| {
                                            egui::WidgetInfo::labeled(
                                                egui::WidgetType::Slider,
                                                true,
                                                format!(
                                                    "Frame · 0.0–{frame_end:.1}s, now {:.1}s",
                                                    *frame_at
                                                ),
                                            )
                                        });
                                        slider
                                    })
                                    .inner;
                                self.frame_scrub_dragging = frame_response.dragged();
                                if frame_response.changed() {
                                    self.frame_preview_due = Some((
                                        clip.id,
                                        Instant::now() + Duration::from_millis(SCRUB_SETTLE_MS),
                                    ));
                                }
                                // Say when the still is being fetched instead of
                                // showing the old frame as if it were current.
                                if self
                                    .job
                                    .as_ref()
                                    .map(|job| job.label == "Scrub preview")
                                    .unwrap_or(false)
                                {
                                    theme::chip(ui, p.card_alt, p.amber, "updating the frame…");
                                }
                                let grab_frame = theme::quiet(ui, p, "Grab this exact frame");
                                grab_frame.widget_info(|| {
                                    egui::WidgetInfo::labeled(
                                        egui::WidgetType::Button,
                                        true,
                                        "Grab this exact frame · one PNG still",
                                    )
                                });
                                if grab_frame.clicked() {
                                    do_frame = true;
                                }
                                let grab_strip = theme::quiet(ui, p, "Grab a strip");
                                grab_strip.widget_info(|| {
                                    egui::WidgetInfo::labeled(
                                        egui::WidgetType::Button,
                                        true,
                                        "Grab a strip · four frames to pick a cut",
                                    )
                                });
                                if grab_strip.clicked() {
                                    do_strip = true;
                                }
                                if let Some(strip) = self.frame_strips.get(&clip.id) {
                                    ui.label(
                                        RichText::new("click a frame to move the in-point")
                                            .size(10.0)
                                            .color(p.faint),
                                    );
                                    ui.horizontal(|ui| {
                                        for (frame, texture) in strip.iter().enumerate() {
                                            let (rect, response) = ui.allocate_exact_size(
                                                egui::vec2(78.0, 46.0),
                                                Sense::click(),
                                            );
                                            // One accessible control per frame,
                                            // announcing where it points.
                                            let seconds = frame as f64
                                                * clipfarm_core::export::STRIP_STEP_SECONDS;
                                            response.widget_info(|| {
                                                egui::WidgetInfo::labeled(
                                                    egui::WidgetType::Button,
                                                    true,
                                                    format!(
                                                        "strip frame {frame} of “{}” at {seconds:.1}s from the in-point",
                                                        clip.title
                                                    ),
                                                )
                                            });
                                            ui.painter().image(
                                                texture.id(),
                                                rect,
                                                egui::Rect::from_min_max(
                                                    egui::pos2(0.0, 0.0),
                                                    egui::pos2(1.0, 1.0),
                                                ),
                                                Color32::WHITE,
                                            );
                                            if response.clicked() {
                                                do_inpoint = Some(frame);
                                            }
                                        }
                                    });
                                }
                                if let Some(texture) = self.frame_previews.get(&clip.id) {
                                    let (rect, _) = ui.allocate_exact_size(
                                        egui::vec2(ui.available_width(), 104.0),
                                        Sense::hover(),
                                    );
                                    ui.painter().image(
                                        texture.id(),
                                        rect,
                                        egui::Rect::from_min_max(
                                            egui::pos2(0.0, 0.0),
                                            egui::pos2(1.0, 1.0),
                                        ),
                                        Color32::WHITE,
                                    );
                                }
                                ui.add_space(6.0);
                                if theme::secondary(ui, p, "Preview this cut").clicked() {
                                    do_preview = true;
                                }
                                ui.horizontal(|ui| {
                                    // Say what each button writes, not only that
                                    // it writes: a stream copy, or a render at
                                    // the quality picked below.
                                    let raw = theme::secondary(ui, p, "Raw (trim only)");
                                    raw.widget_info(|| {
                                        egui::WidgetInfo::labeled(
                                            egui::WidgetType::Button,
                                            true,
                                            "Raw (trim only) · stream copy",
                                        )
                                    });
                                    if raw.clicked() {
                                        do_export = Some(ExportKind::Raw);
                                    }
                                    let render = ui.add(
                                        egui::Button::new(
                                            RichText::new("Render 9:16")
                                                .strong()
                                                .color(p.accent_ink),
                                        )
                                        .fill(p.accent)
                                        .min_size(egui::vec2(0.0, 32.0)),
                                    );
                                    render.widget_info(|| {
                                        egui::WidgetInfo::labeled(
                                            egui::WidgetType::Button,
                                            true,
                                            format!(
                                                "Render 9:16 · {} quality",
                                                self.quality.label()
                                            ),
                                        )
                                    });
                                    if render.clicked() {
                                        do_export = Some(ExportKind::Rendered);
                                    }
                                });
                                ui.horizontal(|ui| {
                                    ui.label(RichText::new("Quality").size(10.5).color(p.faint));
                                    for quality in
                                        [Quality::High, Quality::Balanced, Quality::Small]
                                    {
                                        let response = ui.selectable_label(
                                            self.quality == quality,
                                            RichText::new(quality.label()).size(10.5),
                                        );
                                        // Say what the choice changes: the
                                        // export preset, not just a word.
                                        response.widget_info(|| {
                                            egui::WidgetInfo::labeled(
                                                egui::WidgetType::SelectableLabel,
                                                true,
                                                format!("{} export preset", quality.label()),
                                            )
                                        });
                                        if response.clicked() {
                                            self.quality = quality;
                                            self.config.export_preset = quality.label().to_string();
                                            if let Err(error) = self.config.save() {
                                                self.toast(
                                                    format!(
                                                        "Could not save export preset: {error}"
                                                    ),
                                                    false,
                                                );
                                            }
                                        }
                                    }
                                });
                                ui.add_space(8.0);
                                if clip.exports.is_empty() {
                                    ui.label(
                                        RichText::new(
                                            "No files yet. The good part is still theoretical.",
                                        )
                                        .size(11.0)
                                        .color(p.faint),
                                    );
                                }
                                for record in clip.exports.iter().rev().take(3) {
                                    ui.horizontal(|ui| {
                                        ui.label(
                                            RichText::new(format!(
                                                "{} · {}",
                                                match record.kind {
                                                    ExportKind::Raw => "raw",
                                                    ExportKind::Rendered => "short",
                                                },
                                                human_bytes(record.bytes)
                                            ))
                                            .size(10.5)
                                            .color(p.muted),
                                        );
                                        if theme::quiet(ui, p, "Open").clicked() {
                                            open_path(&record.path);
                                        }
                                    });
                                }
                            });
                    });
                });
        });

        // One typing burst is one undo step: snapshot when a title or caption
        // field gains focus, and start a new step when focus leaves.
        if begin_typing && !self.typing_undo {
            self.push_undo("title or caption");
            self.typing_undo = true;
        }
        if end_typing {
            self.typing_undo = false;
        }
        if let Some((start, end)) = trim_update {
            if !self.trim_drag_undo {
                self.push_undo("trim");
                self.trim_drag_undo = true;
            }
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    clip.start = start;
                    clip.end = end;
                    clip.enforce_cap();
                }
            }
            self.save();
        }
        if !trim_drag_active {
            self.trim_drag_undo = false;
        }
        if let Some(enabled) = toggle_captions {
            self.push_undo("captions");
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    clip.settings.captions_enabled = enabled;
                }
            }
            self.save();
        }
        if let Some(enabled) = toggle_vertical {
            self.push_undo("9:16");
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    clip.settings.vertical = enabled;
                }
            }
            self.save();
        }
        if do_undo {
            self.undo();
        }
        if do_redo {
            self.redo();
        }

        if let Some((word_index, text)) = caption_word_edit {
            self.push_undo("caption word");
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    let mut flat: Vec<_> = clip
                        .captions
                        .iter_mut()
                        .flat_map(|caption| caption.words.iter_mut())
                        .collect();
                    if let Some(word) = flat.get_mut(word_index) {
                        word.text = text;
                    }
                    let words: Vec<_> = clip
                        .captions
                        .iter()
                        .flat_map(|caption| caption.words.iter().cloned())
                        .collect();
                    clip.captions = clipfarm_core::captions::pop_lines(&words, 4);
                }
            }
            self.save();
        }
        if let Some(word_index) = caption_word_hide {
            self.push_undo("hide caption word");
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    let mut words: Vec<_> = clip
                        .captions
                        .iter()
                        .flat_map(|caption| caption.words.iter().cloned())
                        .collect();
                    if word_index < words.len() {
                        words.remove(word_index);
                    }
                    clip.captions = clipfarm_core::captions::pop_lines(&words, 4);
                }
            }
            self.save();
        }
        if let Some(aspect) = aspect_pick {
            self.push_undo("aspect");
            if let Some(project) = self.project.as_mut() {
                if let Some(clip) = project.clips.get_mut(self.selected) {
                    clip.settings.aspect = Some(aspect);
                    clip.settings.vertical = aspect == clipfarm_core::model::Aspect::Portrait916;
                }
            }
            self.save();
        }
        if let Some(name) = brand_pick {
            self.push_undo("brand preset");
            if let Some(preset) = clipfarm_core::brands::load_brand(&name) {
                if let Some(project) = self.project.as_mut() {
                    if let Some(clip) = project.clips.get_mut(self.selected) {
                        preset.apply(&mut clip.settings);
                    }
                    project.settings.brand = Some(name);
                }
            }
            self.save();
        }
        if let Some(enabled) = publish_toggle {
            self.push_undo("publish");
            if let Some(project) = self.project.as_mut() {
                project.settings.publish_enabled = enabled;
            }
            self.save();
        }
        if dirty {
            self.save();
        }
        if let Some(text) = copy_post {
            ui.ctx().copy_text(text);
            self.copied_at = Some(Instant::now());
            self.toast("Copied the post copy.", true);
            self.record_event(observe::Event {
                kind: observe::EventKind::ShareCopied,
                screen: Some(observe::Screen::Clips),
                source_kind: None,
                clip_count_bucket: None,
                whisper_used: None,
                llm_enabled: None,
                failure_category: None,
                refine_shape: None,
                export_kind: None,
                caption_on: None,
                vertical: None,
                encoder_bucket: None,
            });
        }
        if do_refine {
            self.apply_refine();
        }
        if do_preview {
            self.start_preview();
        }
        if do_frame {
            self.start_frame_preview(true);
        }
        if do_strip {
            self.start_frame_strip();
        }
        if let Some(frame) = do_inpoint {
            self.move_in_point(frame);
        }
        if do_render_all {
            self.start_export_all(ExportKind::Rendered);
        }
        if filter_changed {
            self.save_filter();
        }
        if do_clear_filter {
            self.clip_filter = ClipFilter::default();
            self.save_filter();
        }
        if do_keep {
            self.apply_bulk(ClipStatus::Kept);
        }
        if do_reject {
            self.apply_bulk(ClipStatus::Rejected);
        }
        if do_style {
            self.style_filtered();
        }
        if do_render_matches {
            self.start_export_filtered();
        }
        if let Some(kind) = do_export {
            self.start_export(kind);
        }
        if let Some(offset) = do_move {
            self.move_selected(offset);
        }
        if let Some((clip_id, target)) = do_reorder {
            self.move_clip_to(clip_id, target);
        }
        if do_reanalyze {
            self.start_reanalyze();
        }
    }

    fn screen_trends(&mut self, ui: &mut Ui, p: &Palette) {
        let (niche, platform) = self
            .project
            .as_ref()
            .map(|project| (project.niche, project.platform))
            .unwrap_or((self.niche, self.platform));
        ui.label(
            RichText::new("Pacing is a language.")
                .size(26.0)
                .strong()
                .color(p.ink),
        );
        ui.label(
            RichText::new(
                "Offline by default. Refresh from a trusted HTTPS JSON feed with `clipfarm trends --refresh <URL>`.",
            )
            .size(12.5)
            .color(p.muted),
        );
        ui.add_space(16.0);
        // Read the override once, not once per frame: this screen redraws on
        // every scroll and keystroke, and the file only changes when a refresh
        // finishes or the desk is reopened.
        if self.trend_override.is_none() {
            let loaded = trends::load_override_result().map_err(|error| format!("{error:#}"));
            self.trend_override = Some(loaded);
        }
        let (override_profiles, override_error) = match self.trend_override.as_ref() {
            Some(Ok(profiles)) => (profiles.clone(), None),
            Some(Err(error)) => (None, Some(error.clone())),
            None => (None, None),
        };
        if let Some(error) = &override_error {
            ui.colored_label(
                p.amber,
                format!(
                    "Could not load saved trend profiles; using bundled defaults. Check {}: {error}",
                    project::data_dir().join("trends.json").display()
                ),
            );
            ui.add_space(8.0);
        }
        let current = trends::resolve_with_override(niche, platform, override_profiles.as_deref());
        theme::card_frame(p).show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.0));
            ui.horizontal(|ui| {
                theme::chip(ui, p.accent, p.accent_ink, niche.label());
                theme::chip(ui, p.card_alt, p.muted, platform.label());
                theme::chip(
                    ui,
                    p.card_alt,
                    p.mint,
                    &format!("cut every {:.1}s", current.cut_every),
                );
            });
            ui.add_space(8.0);
            ui.label(
                RichText::new(format!(
                    "{:.0}–{:.0}s clips · {} captions",
                    current.min_seconds,
                    current.max_seconds,
                    current.caption_style.label().to_lowercase()
                ))
                .size(14.0)
                .strong()
                .color(p.ink),
            );
            ui.label(RichText::new(&current.notes).size(12.5).color(p.muted));
            let provenance = match current.refreshed_at.as_ref() {
                Some(refreshed_at) => format!(
                    "Source: {} · refreshed {} ({})",
                    current.source,
                    ago_text(*refreshed_at),
                    refreshed_at.format("%Y-%m-%d %H:%M UTC")
                ),
                None => format!("Source: {}", current.source),
            };
            ui.label(RichText::new(provenance).size(11.0).color(p.faint));
            // A failed refresh keeps the saved profiles, so say when the feed went
            // stale instead of letting the desk look freshly fetched.
            if let Some(failure) = trends::last_failure() {
                ui.label(
                    RichText::new(format!(
                        "! last refresh failed {}: {}",
                        ago_text(failure.at),
                        compact(&failure.message, 140)
                    ))
                    .size(11.0)
                    .color(p.amber),
                );
            }
            ui.add_space(8.0);
            ui.label(
                RichText::new(
                    current
                        .hashtags
                        .iter()
                        .map(|tag| format!("#{tag}"))
                        .collect::<Vec<_>>()
                        .join("  "),
                )
                .size(11.5)
                .color(p.amber),
            );
            ui.add_space(10.0);
            if self.project.is_some()
                && theme::secondary(ui, p, "Apply this caption style to every clip").clicked()
            {
                self.push_undo("caption style across the harvest");
                if let Some(project) = self.project.as_mut() {
                    for clip in &mut project.clips {
                        clip.settings.caption_style = current.caption_style;
                    }
                    if let Err(error) = project::save_project(project) {
                        self.toast(format!("Could not save: {error}"), false);
                    } else {
                        self.toast("Caption style updated across the harvest.", true);
                    }
                }
            }
        });
        ui.add_space(18.0);
        theme::kicker(ui, p, "Same niche, other feeds");
        for other in Platform::ALL {
            if other == platform {
                continue;
            }
            let profile = trends::resolve_with_override(niche, other, override_profiles.as_deref());
            theme::flat_frame(p).show(ui, |ui| {
                ui.set_width(ui.available_width().min(880.0));
                ui.horizontal(|ui| {
                    ui.label(
                        RichText::new(profile.platform.label())
                            .size(12.5)
                            .strong()
                            .color(p.ink),
                    );
                    ui.label(
                        RichText::new(format!(
                            "{:.0}–{:.0}s · {}",
                            profile.min_seconds, profile.max_seconds, profile.notes
                        ))
                        .size(11.0)
                        .color(p.muted),
                    );
                });
            });
        }
        ui.add_space(10.0);
        theme::kicker(ui, p, "Refresh from your own feed");
        let running = self.job.is_some();
        ui.horizontal(|ui| {
            ui.add_enabled(
                !running,
                egui::TextEdit::singleline(&mut self.trend_url)
                    .hint_text("https://example.com/trends.json")
                    .desired_width(380.0),
            );
            if ui
                .add_enabled(!running, egui::Button::new("Refresh"))
                .on_hover_text("Fetch an HTTPS JSON feed and replace the saved profiles")
                .clicked()
            {
                self.start_trend_refresh();
            }
            if running {
                theme::spinner(ui, p, self.config.reduced_motion);
            }
        });
        ui.label(
            RichText::new(format!(
                "Saved trend profiles: {}",
                project::data_dir().join("trends.json").display()
            ))
            .size(10.5)
            .color(p.faint),
        );
        ui.add_space(12.0);
        // Preview a local draft feed with the same validation a refresh applies,
        // without saving it. The desk is where a feed is argued with.
        theme::kicker(ui, p, "Preview a local feed file (nothing is saved)");
        ui.horizontal(|ui| {
            ui.add(
                egui::TextEdit::singleline(&mut self.trend_preview_path)
                    .hint_text("~/trends-draft.json")
                    .desired_width(380.0),
            );
            if ui.button("Preview").clicked() {
                let path = PathBuf::from(self.trend_preview_path.trim());
                if self.trend_preview_path.trim().is_empty() {
                    self.toast("Give a JSON file to preview.", false);
                } else {
                    self.trend_preview =
                        Some(trends::preview_file(&path).map_err(|error| format!("{error:#}")));
                }
            }
            if self.trend_preview.is_some() && theme::quiet(ui, p, "Clear preview").clicked() {
                self.trend_preview = None;
            }
        });
        if let Some(result) = &self.trend_preview {
            match result {
                Ok(profiles) => {
                    ui.label(
                        RichText::new(format!(
                            "{} valid profile(s). Saving would take a refresh from an HTTPS feed.",
                            profiles.len()
                        ))
                        .size(11.0)
                        .color(p.mint),
                    );
                    for profile in profiles {
                        theme::flat_frame(p).show(ui, |ui| {
                            ui.set_width(ui.available_width().min(880.0));
                            ui.horizontal(|ui| {
                                ui.label(
                                    RichText::new(&profile.id).size(11.5).strong().color(p.ink),
                                );
                                ui.label(
                                    RichText::new(format!(
                                        "{:.0}–{:.0}s · cut every {:.1}s · {}",
                                        profile.min_seconds,
                                        profile.max_seconds,
                                        profile.cut_every,
                                        profile.caption_style.label()
                                    ))
                                    .size(10.5)
                                    .color(p.muted),
                                );
                            });
                        });
                    }
                }
                Err(error) => {
                    ui.label(RichText::new(compact(error, 220)).size(11.0).color(p.amber));
                }
            }
        }
    }

    fn screen_tuning(&mut self, ui: &mut Ui, p: &Palette) {
        ui.label(
            RichText::new("The engine room.")
                .size(26.0)
                .strong()
                .color(p.ink),
        );
        ui.label(
            RichText::new("No API keys. No credits. No “free trial” countdown. Just binaries and a loopback cable.")
                .size(12.5)
                .color(p.muted),
        );
        ui.add_space(14.0);

        // Measured, not guessed: the last frame's time is what decides whether the
        // clip inspector needs a copy cache.
        let frame_ms = ui.ctx().input(|input| input.unstable_dt) * 1000.0;
        theme::flat_frame(p).show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.0));
            ui.horizontal(|ui| {
                theme::kicker(ui, p, "Frame");
                ui.label(
                    RichText::new(format!("{frame_ms:.1} ms last frame"))
                        .size(11.0)
                        .color(if frame_ms > 16.7 { p.amber } else { p.muted }),
                );
            });
        });
        ui.add_space(10.0);

        let mut recheck = false;
        let mut download_model = false;
        let mut adopt_tools = false;
        let mut update_ytdlp = false;
        if self.preflight.checking {
            ui.horizontal(|ui| {
                theme::spinner(ui, p, self.config.reduced_motion);
                ui.label(
                    RichText::new("Checking local tools…")
                        .size(12.0)
                        .color(p.muted),
                );
            });
        } else {
            for problem in &self.preflight.problems {
                ui.label(
                    RichText::new(format!("! {}", compact(problem, 300)))
                        .size(12.0)
                        .color(p.amber),
                );
            }
            if !self.preflight.problems.is_empty() {
                ui.add_space(6.0);
            }
        }
        for status in &self.preflight.tools {
            let good = status.path.is_some();
            let mark = if good { p.mint } else { p.amber };
            let mut content = if good {
                status
                    .version
                    .clone()
                    .unwrap_or_else(|| status.path.clone().unwrap_or_else(|| "found".into()))
            } else {
                status.path.clone().unwrap_or_else(|| "missing".into())
            };
            if let Some(source) = status.source {
                content = format!("{}  ({})", compact(&content, 96), source);
            }
            theme::flat_frame(p).show(ui, |ui| {
                ui.set_width(ui.available_width().min(880.0));
                ui.horizontal(|ui| {
                    ui.label(RichText::new("●").size(10.0).color(mark));
                    ui.label(RichText::new(status.name).size(12.5).strong().color(p.ink));
                    ui.label(RichText::new(content).size(11.0).color(p.muted));
                });
                if !good {
                    ui.label(
                        RichText::new(compact(&status.hint, 240))
                            .size(10.5)
                            .color(p.faint),
                    );
                }
            });
        }
        ui.horizontal(|ui| {
            if theme::secondary(ui, p, "Re-check tools").clicked() {
                recheck = true;
            }
            let capabilities = &self.preflight.capabilities;
            ui.label(
                RichText::new(format!(
                    "{} · {}",
                    if capabilities.libass {
                        "libass: captions burn in"
                    } else {
                        "no libass: SRT sidecar"
                    },
                    match &capabilities.hardware_encoder {
                        Some(label) => format!("encode: {label}"),
                        None => "encode: libx264 (software)".to_string(),
                    }
                ))
                .size(10.5)
                .color(p.faint),
            );
        });
        if recheck {
            self.recheck();
        }

        ui.add_space(16.0);
        theme::card_frame(p).show(ui, |ui| {
            ui.set_width(ui.available_width().min(880.0));
            let theme_changed = ui
                .checkbox(
                    &mut self.config.follow_system_theme,
                    RichText::new("Follow system appearance").size(12.0),
                )
                .changed();
            if theme_changed && !self.config.follow_system_theme {
                self.config.dark = Some(self.dark);
            }
            ui.checkbox(
                &mut self.config.reduced_motion,
                RichText::new("Reduce motion: no animated transitions or scroll glides")
                    .size(12.0),
            );
            theme::kicker(ui, p, "Binary paths (blank = look on PATH)");
            {
                let bundled = self
                    .preflight
                    .tools
                    .iter()
                    .any(|s| s.name == "FFmpeg" && s.source == Some("bundled"));
                let yt_bundled = self
                    .preflight
                    .tools
                    .iter()
                    .any(|s| s.name == "yt-dlp" && s.source == Some("bundled"));
                if bundled {
                    let both = yt_bundled;
                    ui.horizontal(|ui| {
                        ui.label(
                            RichText::new(if both { "Bundled: FFmpeg · ffprobe · yt-dlp" } else { "Bundled: FFmpeg · ffprobe" })
                                .size(11.0)
                                .color(p.faint),
                        );
                    });
                }
            }
            let field = |ui: &mut Ui, label: &str, value: &mut Option<PathBuf>| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new(label).size(12.0).color(p.muted));
                    let mut text = value
                        .as_ref()
                        .map(|path| path.display().to_string())
                        .unwrap_or_default();
                    if ui
                        .add(
                            egui::TextEdit::singleline(&mut text)
                                .desired_width(360.0)
                                .hint_text("auto"),
                        )
                        .changed()
                    {
                        *value = if text.trim().is_empty() {
                            None
                        } else {
                            Some(PathBuf::from(text.trim()))
                        };
                    }
                });
            };
            field(ui, "FFmpeg", &mut self.config.ffmpeg);
            field(ui, "ffprobe", &mut self.config.ffprobe);
            field(ui, "yt-dlp", &mut self.config.yt_dlp);
            field(ui, "whisper.cpp", &mut self.config.whisper_cli);
            field(ui, "whisper model", &mut self.config.whisper_model);
            ui.horizontal(|ui| {
                if theme::secondary(ui, p, "Download ggml-base.en.bin").clicked() {
                    download_model = true;
                }
                if theme::secondary(ui, p, "Update yt-dlp").clicked() {
                    update_ytdlp = true;
                }
                if theme::quiet(ui, p, "Copy the tools clipfarm found into <data>/bin").clicked() {
                    adopt_tools = true;
                }
            });
            ui.add_space(10.0);
            theme::kicker(ui, p, "Local model (optional)");
            ui.checkbox(
                &mut self.config.llm_enabled,
                RichText::new("Use Ollama for titles and fuzzy refine requests").size(12.0),
            );
            ui.horizontal(|ui| {
                ui.label(RichText::new("Endpoint").size(12.0).color(p.muted));
                ui.add(
                    egui::TextEdit::singleline(&mut self.config.llm_endpoint)
                        .desired_width(260.0),
                );
                ui.label(RichText::new("Model").size(12.0).color(p.muted));
                ui.add(
                    egui::TextEdit::singleline(&mut self.config.llm_model)
                        .desired_width(160.0),
                );
            });
            ui.label(
                RichText::new("Only loopback addresses are accepted; clipfarm refuses anything else at call time.")
                    .size(10.5)
                    .color(p.faint),
            );
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.checkbox(
                    &mut self.config.observe_enabled,
                    RichText::new("Help clipfarm learn what people actually do").size(12.0),
                );
                if self.config.observe_enabled {
                    let have_store =
                        self.observe.as_ref().map(|s| s.has_data()).unwrap_or(false);
                    if theme::quiet(ui, p, "Clear local usage data").clicked() {
                        if let Some(store) = self.observe.as_ref() {
                            let _ = store.clear();
                        }
                        self.toast("Local usage data cleared.", true);
                    }
                    ui.label(
                        RichText::new(format!(
                            "On · local data {}",
                            if have_store {
                                "saved".to_string()
                            } else {
                                "not yet created".to_string()
                            }
                        ))
                        .size(11.0)
                        .color(p.faint),
                    );
                } else {
                    ui.label(
                        RichText::new("Off · nothing is recorded").size(11.0).color(p.faint),
                    );
                }
            });
            ui.label(
                RichText::new(
                    "This stays on your machine in this version. It records coarse actions only, never the clips, captions, links, files or error text itself, and it starts off."
                )
                .size(10.5)
                .color(p.faint),
            );
            ui.add_space(10.0);
            if theme::primary(ui, p, "Save tuning").clicked() {
                match self.config.save() {
                    Ok(()) => {
                        self.recheck();
                        self.toast("Saved. The machines have been informed.", true);
                    }
                    Err(error) => self.toast(format!("Could not save: {error}"), false),
                }
            }
        });
        if download_model {
            self.start_model_download();
        }
        if update_ytdlp {
            self.start_ytdlp_update();
        }
        if adopt_tools {
            self.adopt_tools();
        }

        ui.add_space(14.0);
        theme::kicker(ui, p, "Where things live");
        ui.label(
            RichText::new(project::data_dir().display().to_string())
                .size(11.0)
                .monospace()
                .color(p.muted),
        );
        ui.add_space(12.0);
        theme::kicker(ui, p, "Shortcuts");
        for (keys, action) in crate::shortcuts::SHORTCUTS {
            ui.horizontal(|ui| {
                theme::chip(ui, p.card_alt, p.ink, keys);
                ui.label(RichText::new(action).size(11.0).color(p.muted));
            });
        }
    }

    /// Re-run the startup check: what the resolver can see, and what the bundled
    /// FFmpeg can do. Called from Tuning and from the missing-tools banner.
    fn recheck(&mut self) {
        self.preflight = tools::pending();
        let config = self.config.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        self.preflight_rx = Some(rx);
        std::thread::spawn(move || {
            let _ = tx.send(tools::check_runtime_dependencies(&config));
        });
    }

    /// Shown above every room while a required binary is missing, so the first
    /// harvest never fails with "FFmpeg not detected" half-way through.
    fn health_banner(&mut self, ui: &mut Ui, p: &Palette) {
        if self.preflight.ready {
            return;
        }
        let checking = self.preflight.checking;
        let mut recheck = false;
        let mut adopt = false;
        theme::card_frame(p).show(ui, |ui| {
            ui.set_width(ui.available_width().min(1020.0));
            ui.horizontal(|ui| {
                if checking {
                    theme::spinner(ui, p, self.config.reduced_motion);
                } else {
                    ui.label(RichText::new("●").size(10.0).color(p.amber));
                }
                ui.label(
                    RichText::new(if checking {
                        "Checking local tools…"
                    } else {
                        "The bundled FFmpeg is not where clipfarm expects it."
                    })
                    .size(13.0)
                    .strong()
                    .color(p.ink),
                );
            });
            if !checking {
                for problem in self.preflight.problems.iter().take(2) {
                    ui.label(
                        RichText::new(compact(problem, 260))
                            .size(11.0)
                            .color(p.muted),
                    );
                }
            }
            ui.horizontal(|ui| {
                if theme::secondary(ui, p, "Re-check tools").clicked() {
                    recheck = true;
                }
                if !checking && theme::quiet(ui, p, "Copy the tools that already work").clicked() {
                    adopt = true;
                }
                if !checking {
                    ui.label(
                        RichText::new(
                            "Reinstall clipfarm, or set CLIPFARM_FFMPEG=/path/to/ffmpeg.",
                        )
                        .size(10.5)
                        .color(p.faint),
                    );
                }
            });
        });
        ui.add_space(10.0);
        if recheck {
            self.recheck();
        }
        if adopt {
            self.adopt_tools();
        }
    }

    /// Copy the tools that were found into `<data>/bin`, so a moved or upgraded
    /// app keeps a setup that already worked.
    fn adopt_tools(&mut self) {
        let mut found = Vec::new();
        for lookup in [
            self.config.locate_ffmpeg(),
            self.config.locate_ffprobe(),
            self.config.locate_ytdlp(),
        ] {
            if let Some(hit) = lookup.found {
                found.push(hit);
            }
        }
        if found.is_empty() {
            self.toast(
                "Nothing to copy yet: install the tools or reinstall clipfarm.",
                false,
            );
            return;
        }
        match clipfarm_core::binaries::adopt_all(&found) {
            Ok(adopted) => {
                self.recheck();
                self.toast(
                    format!(
                        "{} tool(s) copied into the clipfarm data folder.",
                        adopted.len()
                    ),
                    true,
                );
            }
            Err(error) => self.toast(format!("Could not copy the tools: {error:#}"), false),
        }
    }

    /// Fetch `ggml-base.en.bin` into `<data>/models` on a worker thread, with the
    /// same progress channel a harvest uses.
    fn start_model_download(&mut self) {
        if self.job.is_some() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Model".into(),
            stage: "model".into(),
            message: "asking Hugging Face for ggml-base.en.bin".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = clipfarm_core::models::download(&mut |fraction, message| {
                let _ = tx.send(JobEvent::Progress {
                    stage: "model".into(),
                    fraction,
                    message: message.to_string(),
                });
            });
            let event = match result {
                Ok(path) => JobEvent::ModelReady(path),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    /// Everything the clipfarm can do, as palette rows. Rooms, the harvest list
    /// and the tool actions all live here, so a new action is one entry rather
    /// than a shortcut someone has to memorize.
    fn palette_entries(&self) -> Vec<PaletteEntry> {
        let mut entries = Vec::new();
        for screen in [Screen::Farm, Screen::Clips, Screen::Trends, Screen::Tuning] {
            entries.push(PaletteEntry {
                label: screen.label().to_string(),
                hint: "go to this room".into(),
                command: PaletteCommand::Screen(screen),
            });
        }
        entries.push(PaletteEntry {
            label: "Start a new harvest".into(),
            hint: "drop a file or paste a link".into(),
            command: PaletteCommand::NewHarvest,
        });
        if self.job.is_some() {
            entries.push(PaletteEntry {
                label: "Stop the running job".into(),
                hint: "Esc · kills the tool at its next step".into(),
                command: PaletteCommand::StopJob,
            });
        }
        entries.push(PaletteEntry {
            label: "Re-check tools".into(),
            hint: "resolver and FFmpeg capabilities".into(),
            command: PaletteCommand::RecheckTools,
        });
        entries.push(PaletteEntry {
            label: "Copy the found tools into <data>/bin".into(),
            hint: "survive a moved or upgraded app".into(),
            command: PaletteCommand::AdoptTools,
        });
        entries.push(PaletteEntry {
            label: "Download ggml-base.en.bin".into(),
            hint: "turn on word-level captions".into(),
            command: PaletteCommand::DownloadModel,
        });
        entries.push(PaletteEntry {
            label: "Update yt-dlp".into(),
            hint: "SHA-256 verified from GitHub".into(),
            command: PaletteCommand::UpdateYtdlp,
        });
        if self
            .project
            .as_ref()
            .map(|project| !project.clips.is_empty())
            .unwrap_or(false)
        {
            entries.push(PaletteEntry {
                label: "Render every clip".into(),
                hint: "the whole harvest, in order".into(),
                command: PaletteCommand::RenderAll,
            });
            entries.push(PaletteEntry {
                label: "Export the selected clip raw".into(),
                hint: "trim only, stream copy".into(),
                command: PaletteCommand::ExportSelected(ExportKind::Raw),
            });
            entries.push(PaletteEntry {
                label: "Render the selected clip 9:16".into(),
                hint: "captions and reframe".into(),
                command: PaletteCommand::ExportSelected(ExportKind::Rendered),
            });
            entries.push(PaletteEntry {
                label: "Copy the selected clip's post copy".into(),
                hint: "C · title, caption and hashtags".into(),
                command: PaletteCommand::CopyPost,
            });
            entries.push(PaletteEntry {
                label: "Write the cut list as an EDL".into(),
                hint: "CMX 3600, every clip, for an outside editor".into(),
                command: PaletteCommand::WriteEdl,
            });
            entries.push(PaletteEntry {
                label: "Write the post copy beside the last export".into(),
                hint: "a .txt sidecar, like share --write".into(),
                command: PaletteCommand::WriteSidecar,
            });
            entries.push(PaletteEntry {
                label: "Grab a frame strip at the playhead".into(),
                hint: "four frames, to pick an in-point".into(),
                command: PaletteCommand::FrameStrip,
            });
            if self.clip_filter.active() {
                let shown = self
                    .project
                    .as_ref()
                    .map(|project| self.clip_filter.order(&project.clips).len())
                    .unwrap_or(0);
                entries.push(PaletteEntry {
                    label: format!("Keep the {shown} filtered clip(s)"),
                    hint: "mark kept".into(),
                    command: PaletteCommand::KeepFiltered,
                });
                entries.push(PaletteEntry {
                    label: format!("Reject the {shown} filtered clip(s)"),
                    hint: "mark rejected".into(),
                    command: PaletteCommand::RejectFiltered,
                });
                entries.push(PaletteEntry {
                    label: format!("Style the {shown} filtered clip(s)"),
                    hint: "apply the niche caption style".into(),
                    command: PaletteCommand::StyleFiltered,
                });
                entries.push(PaletteEntry {
                    label: format!("Render the {shown} filtered clip(s)"),
                    hint: "every match, in order".into(),
                    command: PaletteCommand::RenderMatches,
                });
            }
            entries.push(PaletteEntry {
                label: "Reset the clips view".into(),
                hint: "clear search, filters and sort".into(),
                command: PaletteCommand::ResetView,
            });
            if let Some(label) = self.undo.undo_label() {
                entries.push(PaletteEntry {
                    label: format!("Undo: {label}"),
                    hint: "Cmd/Ctrl+Z".into(),
                    command: PaletteCommand::Undo,
                });
            }
            if let Some(label) = self.undo.redo_label() {
                entries.push(PaletteEntry {
                    label: format!("Redo: {label}"),
                    hint: "Shift+Cmd/Ctrl+Z".into(),
                    command: PaletteCommand::Redo,
                });
            }
        }
        if !self.palette_recent.is_empty() {
            entries.push(PaletteEntry {
                label: "Clear the recent commands".into(),
                hint: "forget what the palette remembers".into(),
                command: PaletteCommand::ClearRecents,
            });
        }
        // `/plugins <id>`: one row per desk plugin with its live state.
        for plugin in crate::plugins::PLUGINS.iter() {
            let state = if self.plugins.enabled(plugin.id) {
                "on"
            } else {
                "off"
            };
            entries.push(PaletteEntry {
                label: format!("/plugins {} · {}", plugin.id, state),
                hint: plugin.summary.into(),
                command: PaletteCommand::TogglePlugin(plugin.id),
            });
        }
        entries.push(PaletteEntry {
            label: "Prune previews".into(),
            hint: "reclaim space, keep projects".into(),
            command: PaletteCommand::PrunePreviews,
        });
        entries.push(PaletteEntry {
            label: "Refresh the harvest list".into(),
            hint: "re-read projects from disk".into(),
            command: PaletteCommand::RefreshProjects,
        });
        for summary in &self.projects {
            entries.push(PaletteEntry {
                label: format!("Open {}", summary.name),
                hint: format!("{} clips · {}", summary.clips, summary.platform.label()),
                command: PaletteCommand::OpenProject(summary.id),
            });
        }
        // Commands run recently come first, in the order they were run, so the
        // one someone repeats is the first row without typing.
        let mut ordered = Vec::with_capacity(entries.len());
        for label in self.palette_recent.iter().rev() {
            if let Some(position) = entries.iter().position(|entry| entry.label == *label) {
                ordered.push(entries.remove(position));
            }
        }
        ordered.extend(entries);
        ordered
    }

    fn run_palette(&mut self, ctx: &egui::Context, command: PaletteCommand) {
        match command {
            PaletteCommand::Screen(screen) => self.screen = screen,
            PaletteCommand::NewHarvest => {
                self.screen = Screen::Farm;
                self.project = None;
            }
            PaletteCommand::OpenProject(id) => self.load(id),
            PaletteCommand::RecheckTools => self.recheck(),
            PaletteCommand::StopJob => cancel::request(),
            PaletteCommand::AdoptTools => self.adopt_tools(),
            PaletteCommand::DownloadModel => self.start_model_download(),
            PaletteCommand::UpdateYtdlp => self.start_ytdlp_update(),
            PaletteCommand::RenderAll => self.start_export_all(ExportKind::Rendered),
            PaletteCommand::ExportSelected(kind) => self.start_export(kind),
            PaletteCommand::FrameStrip => self.start_frame_strip(),
            PaletteCommand::CopyPost => self.copy_selected_post(ctx),
            PaletteCommand::WriteSidecar => self.write_selected_sidecar(),
            PaletteCommand::WriteEdl => self.write_cutlist(),
            PaletteCommand::KeepFiltered => self.apply_bulk(ClipStatus::Kept),
            PaletteCommand::RejectFiltered => self.apply_bulk(ClipStatus::Rejected),
            PaletteCommand::StyleFiltered => self.style_filtered(),
            PaletteCommand::RenderMatches => self.start_export_filtered(),
            PaletteCommand::ResetView => self.reset_view(),
            PaletteCommand::Undo => self.undo(),
            PaletteCommand::Redo => self.redo(),
            PaletteCommand::PrunePreviews => self.prune_previews(),
            PaletteCommand::RefreshProjects => self.refresh_projects(),
            PaletteCommand::ClearRecents => {
                self.palette_recent.clear();
                self.config.palette_recent.clear();
                let _ = self.config.save();
                self.toast("Cleared the recent commands.", true);
            }
            PaletteCommand::TogglePlugin(id) => match self.plugins.toggle(id) {
                Ok(on) => self.toast(
                    format!(
                        "plugin {id} is {} · {}",
                        if on { "on" } else { "off" },
                        self.plugins.list().join(" · ")
                    ),
                    true,
                ),
                Err(error) => self.toast(error, false),
            },
        }
    }

    /// The `⌘/Ctrl+K` palette: type to filter, `↑↓` to choose, `Enter` to run,
    /// `Esc` to close. It draws above every room, including while a text field
    /// has focus.
    fn palette(&mut self, ctx: &Context, p: &Palette) {
        if !self.palette_open {
            return;
        }
        let entries = self.palette_entries();
        let matches: Vec<usize> = (0..entries.len())
            .filter(|index| {
                palette::matches(
                    &self.palette_query,
                    &entries[*index].label,
                    &entries[*index].hint,
                )
            })
            .collect();
        if self.palette_selected >= matches.len() {
            self.palette_selected = matches.len().saturating_sub(1);
        }

        let (up, down, enter, escape) = ctx.input(|input| {
            (
                input.key_pressed(egui::Key::ArrowUp),
                input.key_pressed(egui::Key::ArrowDown),
                input.key_pressed(egui::Key::Enter),
                input.key_pressed(egui::Key::Escape),
            )
        });
        let mut chosen: Option<usize> = None;
        let screen = ctx.screen_rect();
        egui::Area::new(egui::Id::new("command-palette"))
            .fixed_pos(egui::pos2(0.0, 0.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.set_width(screen.width());
                ui.add_space((screen.height() * 0.11).max(20.0));
                ui.horizontal(|ui| {
                    ui.add_space((screen.width() * 0.18).max(12.0));
                    theme::card_frame(p).show(ui, |ui| {
                        ui.set_width((screen.width() * 0.56).clamp(380.0, 720.0));
                        theme::kicker(ui, p, "Do anything");
                        let field = ui.add(
                            egui::TextEdit::singleline(&mut self.palette_query)
                                .hint_text("Type a command or a harvest…")
                                .desired_width(f32::INFINITY),
                        );
                        if self.palette_focus_requested || self.palette_query.is_empty() {
                            field.request_focus();
                            self.palette_focus_requested = false;
                        }
                        // Say how many commands match and which one Enter would
                        // run, so ⌘K works without seeing the list.
                        let announcement = match matches.get(self.palette_selected) {
                            Some(index) => {
                                format!("{} match(es) · {}", matches.len(), entries[*index].label)
                            }
                            None => format!("{} match(es) · nothing selected", matches.len()),
                        };
                        field.widget_info(|| {
                            egui::WidgetInfo::labeled(
                                egui::WidgetType::TextEdit,
                                true,
                                &announcement,
                            )
                        });
                        if field.changed() {
                            self.palette_selected = 0;
                        }
                        if !self.palette_query.is_empty() && theme::quiet(ui, p, "Clear").clicked()
                        {
                            self.palette_query.clear();
                            self.palette_selected = 0;
                        }
                        ui.add_space(6.0);
                        ScrollArea::vertical()
                            .id_salt("palette-list")
                            .max_height(360.0)
                            .show(ui, |ui| {
                                if matches.is_empty() {
                                    ui.label(
                                        RichText::new("Nothing matches that. Delete a word?")
                                            .size(12.0)
                                            .color(p.muted),
                                    );
                                }
                                for (row, index) in matches.iter().enumerate() {
                                    let entry = &entries[*index];
                                    let selected = row == self.palette_selected;
                                    let response = ui.selectable_label(
                                        selected,
                                        RichText::new(&entry.label).size(12.5),
                                    );
                                    ui.label(RichText::new(&entry.hint).size(10.5).color(p.faint));
                                    // One announcement per row: label and hint
                                    // together, so the row is read once.
                                    response.widget_info(|| {
                                        egui::WidgetInfo::labeled(
                                            egui::WidgetType::Button,
                                            true,
                                            format!("{} — {}", entry.label, entry.hint),
                                        )
                                    });
                                    if response.clicked() {
                                        chosen = Some(*index);
                                    }
                                }
                            });
                        ui.add_space(4.0);
                        ui.label(
                            RichText::new("↑↓ choose · Enter run · Esc close")
                                .size(10.0)
                                .color(p.faint),
                        );
                    });
                });
            });

        if escape {
            self.palette_open = false;
            self.restore_palette_focus(ctx);
            return;
        }

        if (up || down) && !matches.is_empty() {
            if up {
                self.palette_selected = self.palette_selected.saturating_sub(1);
            } else {
                self.palette_selected = (self.palette_selected + 1).min(matches.len() - 1);
            }
        }
        if enter {
            chosen = matches.get(self.palette_selected).copied();
        }
        if let Some(index) = chosen {
            let command = entries[index].command.clone();
            let label = entries[index].label.clone();
            // The clear command would otherwise be remembered as the newest one.
            let forget = matches!(&command, PaletteCommand::ClearRecents);
            self.palette_open = false;
            self.restore_palette_focus(ctx);
            self.run_palette(ctx, command);
            if !forget {
                self.palette_recent.retain(|recent| *recent != label);
                self.palette_recent.push(label);
                if self.palette_recent.len() > 5 {
                    self.palette_recent.remove(0);
                }
                // One small config write per palette command keeps the list across
                // restarts; it is not on the frame path.
                self.config.palette_recent = self.palette_recent.clone();
                let _ = self.config.save();
            }
        }
    }

    /// Render every clip in the project on a worker thread. Exports are recorded
    /// per clip as they finish, so a failure half-way keeps the earlier ones.
    fn start_export_all(&mut self, kind: ExportKind) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        if project.clips.is_empty() {
            self.toast("No clips to render yet.", false);
            return;
        }
        let mut snapshot = project.clone();
        let config = self.config.clone();
        let quality = self.quality;
        let total = snapshot.clips.len().max(1);
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Rendering all".into(),
            stage: "export".into(),
            message: "every clip, in order".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<clipfarm_core::BatchReport> {
                let tools = Tools::discover(&config)?;
                let indices: Vec<usize> = (0..snapshot.clips.len()).collect();
                let mut report_progress = |fraction: f32, message: &str| {
                    let step = (fraction * total as f32).ceil().clamp(1.0, total as f32) as usize;
                    let _ = tx.send(JobEvent::Progress {
                        stage: "export".into(),
                        fraction,
                        message: format!("clip {step}/{total} · {message}"),
                    });
                };
                clipfarm_core::export_batch(
                    &tools,
                    &mut snapshot,
                    &indices,
                    kind,
                    quality,
                    &mut report_progress,
                )
            })();
            let event = match result {
                Ok(report) => JobEvent::Batch {
                    clips: report.exported(),
                    failed: report.failed(),
                    cancelled: report.cancelled,
                    kind,
                },
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn start_due_frame_preview(&mut self, ctx: &Context) {
        if self.screen != Screen::Clips {
            self.frame_preview_due = None;
            self.frame_scrub_dragging = false;
            return;
        }
        let now = Instant::now();
        let Some((clip_id, due)) = self.frame_preview_due else {
            return;
        };
        let busy = self.job.is_some();
        if !frame_preview_ready(now, due, self.frame_scrub_dragging, busy) {
            let wait = if self.frame_scrub_dragging || busy {
                Duration::from_millis(90)
            } else {
                due.saturating_duration_since(now)
            };
            ctx.request_repaint_after(wait.max(Duration::from_millis(10)));
            return;
        }
        let selected_id = self
            .project
            .as_ref()
            .and_then(|project| project.clips.get(self.selected))
            .map(|clip| clip.id);
        if selected_id != Some(clip_id) {
            self.frame_preview_due = None;
            return;
        }
        self.frame_preview_due = None;
        self.start_frame_preview(false);
    }

    /// Grab the selected still, or quietly refresh it after timeline scrubbing.
    fn start_frame_preview(&mut self, notify: bool) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            self.toast("Pick a clip first.", false);
            return;
        };
        let clip_id = clip.id;
        let at = self.frame_at.get(&clip_id).copied().unwrap_or(0.0);
        let config = self.config.clone();
        let snapshot = project.clone();
        let output = project::data_dir()
            .join("previews")
            .join(format!("{}-frame.png", &clip_id.to_string()[..8]));
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.frame_preview_due = None;
        self.save_filter();
        self.job = Some(Job {
            label: if notify { "Frame" } else { "Scrub preview" }.into(),
            stage: "preview".into(),
            message: format!("updating the frame at {at:.1}s"),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<PathBuf> {
                let tools = Tools::discover(&config)?;
                clipfarm_core::preview_frame(&tools, &snapshot, &clip, at as f64, &output)
            })();
            let event = match result {
                Ok(path) => JobEvent::Frame(Box::new((clip_id, at, path, notify))),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    /// Replace the managed yt-dlp with the newest verified release.
    fn start_ytdlp_update(&mut self) {
        if self.job.is_some() {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "yt-dlp".into(),
            stage: "update".into(),
            message: "asking GitHub for the newest release".into(),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = clipfarm_core::updates::update_yt_dlp(&mut |fraction, message| {
                let _ = tx.send(JobEvent::Progress {
                    stage: "update".into(),
                    fraction,
                    message: message.to_string(),
                });
            });
            let event = match result {
                Ok(path) => JobEvent::Done(format!("yt-dlp updated · {}", path.display())),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn prune_previews(&mut self) {
        match project::prune_previews() {
            Ok((removed, bytes)) => {
                self.frame_previews.clear();
                self.toast(
                    format!(
                        "{removed} preview file(s) pruned · {} reclaimed.",
                        human_bytes(bytes)
                    ),
                    true,
                );
            }
            Err(error) => self.toast(format!("Could not prune: {error:#}"), false),
        }
    }

    /// Grab a strip of frames from the playhead, so a better in-point can be
    /// picked by eye instead of by guessing a number.
    fn start_frame_strip(&mut self) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            self.toast("Pick a clip first.", false);
            return;
        };
        let clip_id = clip.id;
        let at = self.frame_at.get(&clip_id).copied().unwrap_or(0.0);
        let config = self.config.clone();
        let snapshot = project.clone();
        let directory = project::data_dir().join("previews");
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.save_filter();
        self.job = Some(Job {
            label: "Strip".into(),
            stage: "preview".into(),
            message: format!("four frames from {at:.1}s"),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<Vec<PathBuf>> {
                let tools = Tools::discover(&config)?;
                clipfarm_core::preview_strip(&tools, &snapshot, &clip, at as f64, 4, &directory)
            })();
            let event = match result {
                Ok(paths) => JobEvent::Strip(Box::new((clip_id, paths))),
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    /// Mark every clip that passes the filter kept or rejected, in one save.
    fn apply_bulk(&mut self, status: ClipStatus) {
        let indices = self
            .project
            .as_ref()
            .map(|project| self.clip_filter.order(&project.clips))
            .unwrap_or_default();
        if indices.is_empty() {
            self.toast("Nothing matches the filter.", false);
            return;
        }
        self.push_undo(if status == ClipStatus::Rejected {
            "reject"
        } else {
            "keep"
        });
        let Some(project) = self.project.as_mut() else {
            return;
        };
        for index in &indices {
            if let Some(clip) = project.clips.get_mut(*index) {
                clip.status = status;
            }
        }
        let saved = project::save_project(project);
        let label = if status == ClipStatus::Rejected {
            "rejected"
        } else {
            "kept"
        };
        match saved {
            Ok(()) => self.toast(format!("{} clip(s) marked {label}.", indices.len()), true),
            Err(error) => self.toast(format!("Could not save: {error}"), false),
        }
    }

    /// Apply the niche's caption style to every filtered clip.
    fn style_filtered(&mut self) {
        let indices = self
            .project
            .as_ref()
            .map(|project| self.clip_filter.order(&project.clips))
            .unwrap_or_default();
        if indices.is_empty() {
            self.toast("Nothing matches the filter.", false);
            return;
        }
        let Some(style) = self
            .project
            .as_ref()
            .map(|project| trends::resolve(project.niche, project.platform).caption_style)
        else {
            return;
        };
        self.push_undo("caption style");
        let Some(project) = self.project.as_mut() else {
            return;
        };
        for index in &indices {
            if let Some(clip) = project.clips.get_mut(*index) {
                clip.settings.caption_style = style;
            }
        }
        let saved = project::save_project(project);
        match saved {
            Ok(()) => self.toast(
                format!(
                    "{} clip(s) now use the {} style.",
                    indices.len(),
                    style.label()
                ),
                true,
            ),
            Err(error) => self.toast(format!("Could not save: {error}"), false),
        }
    }

    /// Render only the clips the filter shows, in the filtered order.
    fn start_export_filtered(&mut self) {
        if self.job.is_some() {
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let indices = self.clip_filter.order(&project.clips);
        if indices.is_empty() {
            self.toast("Nothing matches the filter.", false);
            return;
        }
        let count = indices.len();
        let mut snapshot = project.clone();
        let config = self.config.clone();
        let quality = self.quality;
        let (tx, rx) = std::sync::mpsc::channel();
        cancel::reset();
        self.rx = Some(rx);
        self.job = Some(Job {
            label: "Rendering matches".into(),
            stage: "export".into(),
            message: format!("{count} clip(s), in order"),
            fraction: 0.0,
            started: Instant::now(),
            preview: false,
            model: None,
        });
        std::thread::spawn(move || {
            let result = (|| -> anyhow::Result<clipfarm_core::BatchReport> {
                let tools = Tools::discover(&config)?;
                let mut report_progress = |fraction: f32, message: &str| {
                    let step = (fraction * count as f32).ceil().clamp(1.0, count as f32) as usize;
                    let _ = tx.send(JobEvent::Progress {
                        stage: "export".into(),
                        fraction,
                        message: format!("clip {step}/{count} · {message}"),
                    });
                };
                clipfarm_core::export_batch(
                    &tools,
                    &mut snapshot,
                    &indices,
                    ExportKind::Rendered,
                    quality,
                    &mut report_progress,
                )
            })();
            let event = match result {
                Ok(report) => JobEvent::Batch {
                    clips: report.exported(),
                    failed: report.failed(),
                    cancelled: report.cancelled,
                    kind: ExportKind::Rendered,
                },
                Err(error) => JobEvent::Failed(format!("{error:#}")),
            };
            let _ = tx.send(event);
        });
    }

    fn reset_view(&mut self) {
        self.clip_filter = ClipFilter::default();
        self.frame_previews.clear();
        self.frame_strips.clear();
        self.save_filter();
        self.toast("View reset: every clip, plan order.", true);
    }

    /// Snapshot the project before a mutating edit, so Cmd/Ctrl+Z can put it
    /// back. `label` is what the palette and the toast say ("refine", "in-point",
    /// "keep 6").
    fn push_undo(&mut self, label: &str) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        self.undo.push(label, project.clone());
    }

    fn undo(&mut self) {
        let Some(current) = self.project.clone() else {
            self.toast("Nothing to undo yet.", false);
            return;
        };
        let Some((label, previous)) = self.undo.undo(current) else {
            self.toast("Nothing to undo yet.", false);
            return;
        };
        self.project = Some(previous);
        if let Some(project) = self.project.as_mut() {
            let _ = project::save_project(project);
        }
        self.toast(format!("Undone: {label}."), true);
    }

    fn redo(&mut self) {
        let Some(current) = self.project.clone() else {
            self.toast("Nothing to redo.", false);
            return;
        };
        let Some((label, next)) = self.undo.redo(current) else {
            self.toast("Nothing to redo.", false);
            return;
        };
        self.project = Some(next);
        if let Some(project) = self.project.as_mut() {
            let _ = project::save_project(project);
        }
        self.toast(format!("Redone: {label}."), true);
    }

    /// Clicking a strip frame moves the in-point by that frame's offset, so a cut
    /// is picked by eye instead of by typing a number.
    fn move_in_point(&mut self, frame: usize) {
        let shift = frame as f64 * clipfarm_core::export::STRIP_STEP_SECONDS;
        self.push_undo("in-point");
        let Some(project) = self.project.as_mut() else {
            return;
        };
        let source_duration = project
            .media
            .as_ref()
            .map(|media| media.duration)
            .unwrap_or(f64::MAX);
        let Some(clip) = project.clips.get_mut(self.selected) else {
            return;
        };
        match refine::shift_in_point(clip, shift, source_duration) {
            Some(note) => match project::save_project(project) {
                Ok(()) => self.toast(note, true),
                Err(error) => self.toast(format!("Moved, but could not save: {error}"), false),
            },
            None => {
                self.undo.discard_last();
                self.toast("That frame is already the in-point.", false);
            }
        }
    }

    /// Copy the selected clip's post copy — title, caption and hashtags trimmed to
    /// the harvest's platform — without leaving the keyboard or the room.
    fn copy_selected_post(&mut self, ctx: &egui::Context) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            return;
        };
        let platform = project.platform;
        let copy = Self::cached_post_copy(&mut self.copy_cache, &clip, platform);
        ctx.copy_text(copy.text());
        self.copied_at = Some(Instant::now());
        self.toast("Copied the post copy.", true);
        self.record_event(observe::Event {
            kind: observe::EventKind::ShareCopied,
            screen: Some(observe::Screen::Clips),
            source_kind: None,
            clip_count_bucket: None,
            whisper_used: None,
            llm_enabled: None,
            failure_category: None,
            refine_shape: None,
            export_kind: None,
            caption_on: None,
            vertical: None,
            encoder_bucket: None,
        });
    }

    /// The selected clip's post copy, kept per clip and platform so the
    /// inspector stops re-composing it every frame. The cache is keyed by the
    /// clip's own text, so an edit rebuilds it on the next frame and nothing
    /// stale survives a title change. The cache is passed separately so a
    /// borrowed clip can be read while the inspector edits the project.
    fn cached_post_copy(
        cache: &mut PostCopyCache,
        clip: &Clip,
        platform: Platform,
    ) -> clipfarm_core::share::PostCopy {
        let key = (clip.id, platform.slug());
        let inputs = (
            clip.title.clone(),
            clip.caption.clone(),
            clip.hashtags.clone(),
        );
        if let Some((cached_inputs, copy)) = cache.get(&key) {
            if *cached_inputs == inputs {
                return copy.clone();
            }
        }
        let copy =
            clipfarm_core::share::compose(platform, &clip.title, &clip.caption, &clip.hashtags);
        cache.insert(key, (inputs, copy.clone()));
        copy
    }

    /// Write the selected clip's post copy as a `.txt` beside its most recent
    /// export — the same file `clipfarm share --write` produces.
    /// Write the plan's cut list as a CMX 3600 EDL beside the project.
    ///
    /// Same file the CLI writes with `clipfarm edl`, from the same function, so
    /// the desk and the terminal cannot disagree about the cut. The desk uses
    /// the default deck (High-Retention Zoom); the CLI is where a different deck
    /// or a custom profile is chosen.
    fn write_cutlist(&mut self) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        if project.clips.is_empty() {
            self.toast("Nothing to cut yet: analyze a video first.", false);
            return;
        }
        let profile = clipfarm_core::style_profile::StyleProfile::default();
        let text = clipfarm_core::edl(&project.clips, &profile, &project.name, 30.0);
        let target = clipfarm_core::project::project_path(project.id)
            .with_file_name(format!("{}-cutlist.edl", project.name.replace(' ', "-")));
        match std::fs::write(&target, text) {
            Ok(()) => self.toast(
                format!(
                    "Cut list written: {} clip(s), {}. The deck is {}.",
                    project.clips.len(),
                    target.display(),
                    profile.name
                ),
                true,
            ),
            Err(error) => self.toast(format!("Could not write the cut list: {error}"), false),
        }
    }

    fn write_selected_sidecar(&mut self) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected).cloned() else {
            return;
        };
        let platform = project.platform;
        let Some(export) = clip.exports.last().cloned() else {
            self.toast(
                "Render or export the clip first; there is no file to write beside.",
                false,
            );
            return;
        };
        let copy = Self::cached_post_copy(&mut self.copy_cache, &clip, platform);
        let sidecar = export.path.with_extension("txt");
        // Same contract as `share --write`: a sidecar someone edited is reported,
        // never clobbered silently. Overwriting needs the CLI's --force.
        match std::fs::read_to_string(&sidecar) {
            Ok(existing) if existing == copy.text() => {
                self.toast(
                    format!("The sidecar beside {} already matches.", sidecar.display()),
                    true,
                );
                return;
            }
            Ok(_) => {
                self.toast(
                    format!(
                        "{} was edited by hand; `clipfarm share --write --force` overwrites it.",
                        sidecar.display()
                    ),
                    false,
                );
                return;
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                self.toast(format!("Could not read the sidecar: {error}"), false);
                return;
            }
            Err(_) => {}
        }
        match std::fs::write(&sidecar, copy.text()) {
            Ok(()) => {
                self.toast(
                    format!("Post copy written beside {}.", sidecar.display()),
                    true,
                );
                self.record_event(observe::Event {
                    kind: observe::EventKind::ShareSidecar,
                    screen: Some(observe::Screen::Clips),
                    source_kind: None,
                    clip_count_bucket: None,
                    whisper_used: None,
                    llm_enabled: None,
                    failure_category: None,
                    refine_shape: None,
                    export_kind: None,
                    caption_on: None,
                    vertical: None,
                    encoder_bucket: None,
                });
            }
            Err(error) => self.toast(format!("Could not write the sidecar: {error}"), false),
        }
    }

    /// Frame previews and strips are per-clip textures; keep only the selected
    /// clip's so a long review session cannot grow the GPU textures without
    /// bound.
    fn prune_preview_caches(&mut self, keep: Uuid) {
        self.frame_previews.retain(|id, _| *id == keep);
        self.frame_strips.retain(|id, _| *id == keep);
    }

    /// Mark the selected clip kept or rejected from the keyboard.
    fn mark_selected(&mut self, status: ClipStatus) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let Some(clip) = project.clips.get(self.selected) else {
            return;
        };
        if clip.status == status {
            return;
        }
        self.push_undo(if status == ClipStatus::Rejected {
            "reject"
        } else {
            "keep"
        });
        let Some(project) = self.project.as_mut() else {
            return;
        };
        if let Some(clip) = project.clips.get_mut(self.selected) {
            clip.status = status;
        }
        let saved = project::save_project(project);
        let label = if status == ClipStatus::Rejected {
            "rejected"
        } else {
            "kept"
        };
        match saved {
            Ok(()) => self.toast(format!("clip {} {label}.", self.selected + 1), true),
            Err(error) => self.toast(format!("Could not save: {error}"), false),
        }
    }

    /// View state lives beside the project, not inside it: reopening a harvest
    /// keeps last turn's search without changing the project schema. The file
    /// format is `clipfarm_core::view::View`, which falls back to the default
    /// view on a partial or unreadable file.
    fn save_filter(&self) {
        let Some(project) = self.project.as_ref() else {
            return;
        };
        let mut view = View::default();
        view.set_filter(&self.clip_filter);
        view.frames = self.frame_at.iter().map(|(id, at)| (*id, *at)).collect();
        let _ = view.save(project.id);
    }

    fn load_filter(&mut self, id: Uuid) {
        let view = View::load(id);
        self.clip_filter = view.filter();
        self.frame_at = view.frames.into_iter().collect();
    }

    /// `?` draws the shortcut list over the room; Esc closes it. The rows come
    /// from the same table Tuning shows, so the overlay cannot drift. The
    /// palette-only actions are listed too, so nothing hides behind ⌘K.
    fn help(&mut self, ctx: &Context, p: &Palette) {
        if !self.help_open {
            return;
        }
        let screen = ctx.screen_rect();
        egui::Area::new(egui::Id::new("shortcut-help"))
            .fixed_pos(egui::pos2(0.0, 0.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.set_width(screen.width());
                ui.add_space((screen.height() * 0.14).max(24.0));
                ui.horizontal(|ui| {
                    ui.add_space((screen.width() * 0.24).max(12.0));
                    theme::card_frame(p).show(ui, |ui| {
                        ui.set_width((screen.width() * 0.44).clamp(320.0, 620.0));
                        theme::kicker(ui, p, "Keyboard");
                        ui.add_space(6.0);
                        for (keys, action) in crate::shortcuts::SHORTCUTS {
                            ui.horizontal(|ui| {
                                theme::chip(ui, p.card_alt, p.ink, keys);
                                ui.label(RichText::new(action).size(11.0).color(p.muted));
                            });
                        }
                        ui.add_space(8.0);
                        theme::kicker(ui, p, "In the command palette");
                        for (label, hint) in [
                            ("Render every clip", "the whole harvest, in order"),
                            (
                                "Copy the selected clip's post copy",
                                "C does this without the palette",
                            ),
                            (
                                "Write the post copy beside the last export",
                                "a .txt sidecar, conflict-safe",
                            ),
                            (
                                "Keep / reject / render the filtered clips",
                                "when a filter is active",
                            ),
                            ("Prune previews", "reclaim space, keep projects"),
                        ] {
                            ui.horizontal(|ui| {
                                ui.label(RichText::new("·").size(11.0).color(p.faint));
                                ui.label(RichText::new(label).size(11.0).color(p.ink));
                                ui.label(RichText::new(hint).size(10.0).color(p.faint));
                            });
                        }
                        ui.add_space(4.0);
                        ui.label(RichText::new("Esc closes this").size(10.0).color(p.faint));
                    });
                });
            });
    }

    /// One dismissal order, in one place: help overlay → the running job →
    /// toasts. The palette handles its own Esc before this runs, so the palette
    /// never loses its stop shortcut.
    fn handle_escape(&mut self) {
        if self.help_open {
            self.help_open = false;
            return;
        }
        if self.job.is_some() {
            // A job in progress is the loudest thing on screen, so Esc stops it
            // before it bothers with a toast.
            cancel::request();
            return;
        }
        self.toasts.clear();
    }

    /// Give the keyboard focus back to whatever had it before the palette
    /// opened, so typing in a title survives a palette round-trip.
    fn restore_palette_focus(&mut self, ctx: &Context) {
        if let Some(id) = self.palette_return_focus.take() {
            ctx.memory_mut(|memory| memory.request_focus(id));
        }
    }

    /// The last few messages as cards pinned top-right, so a failure is
    /// unmissable; the bottom bar keeps showing the newest line.
    fn toasts_overlay(&mut self, ctx: &Context, p: &Palette) {
        if self.toasts.is_empty() {
            return;
        }
        egui::Area::new(egui::Id::new("toasts"))
            .anchor(egui::Align2::RIGHT_TOP, egui::vec2(-16.0, 14.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.set_width(320.0);
                let mut dismissed: Option<Instant> = None;
                for toast in self.toasts.iter().rev() {
                    let response = egui::Frame::default()
                        .fill(p.card)
                        .stroke(egui::Stroke::new(
                            1.0_f32,
                            if toast.good { p.mint } else { p.amber },
                        ))
                        .inner_margin(Margin::same(10))
                        .show(ui, |ui| {
                            ui.set_width(ui.available_width());
                            ui.label(RichText::new(&toast.text).size(11.5).color(p.ink));
                        })
                        .response;
                    // A card announces what happened and leaves on a click, so
                    // a screen reader hears the message and a mouse user can
                    // clear the stack without waiting.
                    let clicked = response.interact(Sense::click());
                    clicked.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::WidgetType::Button,
                            true,
                            format!(
                                "{}: {}",
                                if toast.good { "status" } else { "error" },
                                compact(&toast.text, 96)
                            ),
                        )
                    });
                    if clicked.clicked() {
                        dismissed = Some(toast.at);
                    }
                    ui.add_space(6.0);
                }
                if let Some(at) = dismissed {
                    self.toasts.retain(|toast| toast.at != at);
                }
            });
    }

    fn bottom_bar(&mut self, ui: &mut Ui, p: &Palette) {
        ui.horizontal(|ui| {
            let dot = if self.preflight.ready {
                p.mint
            } else {
                p.amber
            };
            ui.label(RichText::new("●").size(9.0).color(dot));
            ui.label(
                RichText::new(if self.job.is_some() {
                    "working locally"
                } else {
                    "idle · nothing uploading"
                })
                .size(10.5)
                .color(p.faint),
            );
            if let Some(job) = &self.job {
                ui.add_space(10.0);
                theme::chip(ui, p.card_alt, p.muted, &job.stage);
                ui.label(
                    RichText::new(format!("{}: {}", job.label, job.message))
                        .size(10.5)
                        .color(p.muted),
                );
                theme::progress_bar(ui, p, job.fraction, 140.0);
                ui.label(
                    RichText::new(format!("{}s", job.started.elapsed().as_secs()))
                        .size(10.0)
                        .monospace()
                        .color(p.faint),
                );
                // A measured estimate from the fraction so far, not a promise:
                // it appears once the job has made enough progress to have one.
                if job.fraction > 0.02 && job.fraction < 1.0 {
                    let elapsed = job.started.elapsed().as_secs_f32();
                    let seconds_left = elapsed / job.fraction * (1.0 - job.fraction);
                    ui.label(
                        RichText::new(format!("~{}s left", seconds_left as u64))
                            .size(10.0)
                            .color(p.faint),
                    );
                }
                ui.add_space(8.0);
                if cancel::is_cancelled() {
                    ui.label(RichText::new("stopping…").size(10.5).color(p.amber));
                } else if theme::quiet(ui, p, "Stop").clicked() {
                    cancel::request();
                }
            }
            ui.with_layout(Layout::right_to_left(egui::Align::Center), |ui| {
                if let Some(toast) = self.toasts.last() {
                    let color = if toast.good { p.mint } else { p.amber };
                    ui.label(RichText::new(&toast.text).size(11.0).color(color));
                    if self.toasts.len() > 1 {
                        ui.label(
                            RichText::new(format!("+{}", self.toasts.len() - 1))
                                .size(10.0)
                                .color(p.faint),
                        );
                    }
                } else {
                    ui.label(
                        RichText::new("clipfarm 0.2 · built in Rust")
                            .size(10.0)
                            .color(p.faint),
                    );
                }
            });
        });
    }
}

impl eframe::App for ClipfarmApp {
    fn update(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        self.poll_jobs(ctx);
        self.start_due_frame_preview(ctx);
        // Only the clips room shows thumbnails, so nothing else pays for the
        // window bookkeeping.
        if self.screen == Screen::Clips {
            self.ensure_thumbnails(ctx);
        }

        // Headless verification mode: let the layout settle, ask the backend for
        // a framebuffer capture, write it, then exit. Used by CI and by anyone
        // reviewing the UI without a desktop session.
        if self.screenshot_path.is_some() {
            self.screenshot_frames += 1;
            let mut captured = None;
            for event in ctx.input(|input| input.events.clone()) {
                if let egui::Event::Screenshot { image, .. } = event {
                    captured = Some(image);
                }
            }
            if let Some(image) = captured {
                if let Some(path) = &self.screenshot_path {
                    let width = image.width() as u32;
                    let height = image.height() as u32;
                    let mut bytes = Vec::with_capacity(image.pixels.len() * 4);
                    for pixel in &image.pixels {
                        bytes.extend_from_slice(&pixel.to_array());
                    }
                    match ::image::save_buffer(
                        path,
                        &bytes,
                        width,
                        height,
                        ::image::ColorType::Rgba8,
                    ) {
                        Ok(()) => eprintln!("screenshot written to {}", path.display()),
                        Err(error) => eprintln!("screenshot failed: {error}"),
                    }
                }
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            if !self.screenshot_requested && self.screenshot_frames > 8 {
                ctx.send_viewport_cmd(egui::ViewportCommand::Screenshot(egui::UserData::default()));
                self.screenshot_requested = true;
            }
            ctx.request_repaint();
        }
        if self.config.follow_system_theme {
            if let Some(system_theme) = ctx.system_theme() {
                self.dark = system_theme == egui::Theme::Dark;
            }
        }
        let p = theme::palette(self.dark);
        // Rebuilding egui's whole style every frame costs more than the check it
        // replaces; build it when the palette, reduced motion or zoom changed.
        let theme_key = (self.dark, self.config.reduced_motion, ctx.zoom_factor());
        if self.applied_theme != Some(theme_key) {
            theme::apply(ctx, &p, self.config.reduced_motion);
            self.applied_theme = Some(theme_key);
        }

        let dropped: Vec<PathBuf> = ctx.input(|input| {
            input
                .raw
                .dropped_files
                .iter()
                .filter_map(|file| file.path.clone())
                .collect()
        });
        if let Some(path) = dropped.first() {
            self.pick_input(path);
            self.screen = Screen::Farm;
        }

        // The palette opens from any state, including while a text field has
        // focus, so this check comes before the "is the user typing?" guard.
        if ctx.input(|input| input.modifiers.command && input.key_pressed(egui::Key::K)) {
            if !self.palette_open {
                self.palette_return_focus = ctx.memory(|memory| memory.focused());
                // Reopening keeps what was typed last time; the Clear button in
                // the palette empties it on purpose.
                self.palette_focus_requested = true;
            }
            self.palette_open = !self.palette_open;
            self.palette_selected = 0;
        }
        if ctx.input(|input| input.modifiers.command && input.key_pressed(egui::Key::R)) {
            self.recheck();
        }
        if ctx.input(|input| input.modifiers.command && input.key_pressed(egui::Key::F)) {
            self.screen = Screen::Clips;
            self.focus_search = true;
        }

        let wants_keyboard = ctx.wants_keyboard_input();
        if !wants_keyboard {
            if ctx.input(|input| input.modifiers.command && input.key_pressed(egui::Key::Z)) {
                if ctx.input(|input| input.modifiers.shift) {
                    self.redo();
                } else {
                    self.undo();
                }
            }
            let (new_harvest, export, nav) = ctx.input(|input| {
                (
                    input.modifiers.command && input.key_pressed(egui::Key::N),
                    input.modifiers.command && input.key_pressed(egui::Key::E),
                    [
                        input.modifiers.command && input.key_pressed(egui::Key::Num1),
                        input.modifiers.command && input.key_pressed(egui::Key::Num2),
                        input.modifiers.command && input.key_pressed(egui::Key::Num3),
                        input.modifiers.command && input.key_pressed(egui::Key::Num4),
                    ],
                )
            });
            if new_harvest {
                self.screen = Screen::Farm;
                self.project = None;
            }
            if nav[0] {
                self.screen = Screen::Farm;
            }
            if nav[1] {
                self.screen = Screen::Clips;
            }
            if nav[2] {
                self.screen = Screen::Trends;
            }
            if nav[3] {
                self.screen = Screen::Tuning;
            }
            // In the clips room, arrows walk the filtered list rather than the
            // plan order, so a search does not strand the selection.
            if self.screen == Screen::Clips && self.project.is_some() {
                let (left, right) = ctx.input(|input| {
                    (
                        input.key_pressed(egui::Key::ArrowLeft),
                        input.key_pressed(egui::Key::ArrowRight),
                    )
                });
                if left || right {
                    let visible = self
                        .project
                        .as_ref()
                        .map(|project| self.clip_filter.order(&project.clips))
                        .unwrap_or_default();
                    if let Some(position) = visible.iter().position(|index| *index == self.selected)
                    {
                        if left && position > 0 {
                            self.select_clip(visible[position - 1]);
                        }
                        if right && position + 1 < visible.len() {
                            self.select_clip(visible[position + 1]);
                        }
                    } else if let Some(first) = visible.first() {
                        self.select_clip(*first);
                    }
                }
                let (move_up, move_down) = ctx.input(|input| {
                    (
                        input.modifiers.alt && input.key_pressed(egui::Key::ArrowUp),
                        input.modifiers.alt && input.key_pressed(egui::Key::ArrowDown),
                    )
                });
                if move_up {
                    self.move_selected(-1);
                } else if move_down {
                    self.move_selected(1);
                }
            }
            // Plain K and R mark the selected clip kept or rejected, and C copies
            // its post copy; the command variants stay reserved for the palette.
            if self.screen == Screen::Clips && self.project.is_some() {
                let (kept, rejected, copy_post) = ctx.input(|input| {
                    (
                        input.key_pressed(egui::Key::K) && !input.modifiers.command,
                        input.key_pressed(egui::Key::R) && !input.modifiers.command,
                        input.key_pressed(egui::Key::C) && !input.modifiers.command,
                    )
                });
                if kept {
                    self.mark_selected(ClipStatus::Kept);
                }
                if rejected {
                    self.mark_selected(ClipStatus::Rejected);
                }
                if copy_post {
                    self.copy_selected_post(ctx);
                }
            }
            if ctx.input(|input| input.key_pressed(egui::Key::Slash) && !input.modifiers.shift) {
                self.screen = Screen::Clips;
                self.focus_search = true;
            }
            if ctx.input(|input| input.modifiers.shift && input.key_pressed(egui::Key::Slash)) {
                self.help_open = !self.help_open;
            }
            if export && self.project.is_some() {
                self.start_export(ExportKind::Rendered);
            }
            if ctx.input(|input| input.key_pressed(egui::Key::Escape)) && !self.palette_open {
                self.handle_escape();
            }
        }

        egui::TopBottomPanel::bottom("status")
            .frame(
                egui::Frame::default()
                    .fill(p.panel)
                    .inner_margin(Margin::symmetric(16, 6)),
            )
            .show(ctx, |ui| self.bottom_bar(ui, &p));

        egui::SidePanel::left("rail")
            .resizable(false)
            .exact_width(238.0)
            .frame(
                egui::Frame::default()
                    .fill(p.panel)
                    .inner_margin(Margin::symmetric(16, 18)),
            )
            .show(ctx, |ui| self.sidebar(ui, &p));

        egui::CentralPanel::default()
            .frame(
                egui::Frame::default()
                    .fill(p.bg)
                    .inner_margin(Margin::symmetric(22, 8)),
            )
            .show(ctx, |ui| {
                ui.add_space(8.0);
                self.topbar(ui, &p);
                self.health_banner(ui, &p);
                match self.screen {
                    Screen::Clips => self.screen_clips(ui, &p),
                    Screen::Farm => {
                        ScrollArea::vertical()
                            .id_salt("farm-scroll")
                            .auto_shrink([false; 2])
                            .show(ui, |ui| {
                                self.screen_farm(ui, &p);
                                ui.add_space(30.0);
                            });
                    }
                    Screen::Trends => {
                        ScrollArea::vertical()
                            .id_salt("trends-scroll")
                            .auto_shrink([false; 2])
                            .show(ui, |ui| {
                                self.screen_trends(ui, &p);
                                ui.add_space(30.0);
                            });
                    }
                    Screen::Tuning => {
                        ScrollArea::vertical()
                            .id_salt("tuning-scroll")
                            .auto_shrink([false; 2])
                            .show(ui, |ui| {
                                self.screen_tuning(ui, &p);
                                ui.add_space(30.0);
                            });
                    }
                }
            });

        // Drawn last, above every panel and room.
        self.palette(ctx, &p);
        self.help(ctx, &p);
        self.toasts_overlay(ctx, &p);

        if self.last_screen != self.screen {
            if self.last_screen == Screen::Clips {
                self.save_filter();
            }
            self.last_screen = self.screen;
            // Remember the room for the next launch; this is one small write per
            // room change, never on the frame path.
            self.config.screen = Some(self.screen.slug().to_string());
            let _ = self.config.save();
        }
    }
}

fn frame_preview_ready(now: Instant, due: Instant, dragging: bool, busy: bool) -> bool {
    !dragging && !busy && now >= due
}

/// How many clips on each side of the selection hold a live thumbnail texture.
const THUMBNAIL_HALF_WINDOW: usize = 64;

/// Full-size PNG decodes per worker batch; the rest follow in later batches.
const THUMBNAILS_PER_FRAME: usize = 8;

/// How many decode workers may run at once.
const THUMBNAIL_WORKERS: usize = 2;

/// How long a scrub must stay still before the still is refreshed.
const SCRUB_SETTLE_MS: u64 = 180;

/// How soon the next background batch repaints.
const REPAINT_SOON_MS: u64 = 120;

/// How long a toast lives.
const TOAST_LIFETIME_SECS: u64 = 9;

/// Decode order inside the thumbnail window: nearest the selection first.
fn thumbnail_priority(window_offset: usize, half_window: usize) -> usize {
    window_offset.abs_diff(half_window)
}

/// "5m ago" for a stored timestamp; a future or sub-minute age is "just now".
fn ago_text(when: chrono::DateTime<chrono::Utc>) -> String {
    let elapsed = chrono::Utc::now().signed_duration_since(when);
    let minutes = elapsed.num_minutes();
    if minutes < 1 {
        "just now".to_string()
    } else if minutes < 60 {
        format!("{minutes}m ago")
    } else if minutes < 60 * 24 {
        format!("{}h ago", elapsed.num_hours())
    } else {
        format!("{}d ago", elapsed.num_days())
    }
}

fn quality_from_preset(preset: &str) -> Quality {
    match preset {
        "high" => Quality::High,
        "small" => Quality::Small,
        _ => Quality::Balanced,
    }
}

fn compact(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut shortened: String = text.chars().take(max.saturating_sub(1)).collect();
    shortened.push('…');
    shortened
}

fn open_path(path: &Path) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(path).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("explorer").arg(path).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(path).spawn();
}

#[cfg(test)]
mod tests {
    use super::{
        ago_text, frame_preview_ready, quality_from_preset, thumbnail_priority,
        THUMBNAIL_HALF_WINDOW,
    };
    use chrono::Utc;
    use std::time::{Duration, Instant};

    #[test]
    fn scrub_preview_waits_for_an_idle_settled_slider() {
        let now = Instant::now();
        let due = now - Duration::from_millis(1);
        assert!(frame_preview_ready(now, due, false, false));
        assert!(!frame_preview_ready(now, due, true, false));
        assert!(!frame_preview_ready(now, due, false, true));
        let future = now + Duration::from_millis(1);
        assert!(!frame_preview_ready(now, future, false, false));
    }

    #[test]
    fn persisted_export_preset_has_a_safe_fallback() {
        assert_eq!(
            quality_from_preset("high"),
            clipfarm_core::export::Quality::High
        );
        assert_eq!(
            quality_from_preset("balanced"),
            clipfarm_core::export::Quality::Balanced
        );
        assert_eq!(
            quality_from_preset("small"),
            clipfarm_core::export::Quality::Small
        );
        assert_eq!(
            quality_from_preset("unknown"),
            clipfarm_core::export::Quality::Balanced
        );
    }

    #[test]
    fn thumbnails_decode_nearest_the_selection_first() {
        let half = THUMBNAIL_HALF_WINDOW;
        assert_eq!(thumbnail_priority(half, half), 0);
        assert!(thumbnail_priority(half + 3, half) < thumbnail_priority(0, half));
    }

    #[test]
    fn ages_are_humanized() {
        let now = Utc::now();
        assert_eq!(ago_text(now), "just now");
        assert_eq!(ago_text(now - chrono::Duration::seconds(301)), "5m ago");
        assert_eq!(ago_text(now - chrono::Duration::hours(3)), "3h ago");
        assert_eq!(ago_text(now - chrono::Duration::days(2)), "2d ago");
    }
}
