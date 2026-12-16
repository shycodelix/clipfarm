use anyhow::Result;
use chrono::Local;
use clap::{CommandFactory, Parser, Subcommand, ValueEnum};
use clipfarm_core::analyze::AnalyzeOptions;
use clipfarm_core::export::ExportOptions;
use clipfarm_core::filter::{clip_text, ClipFilter, ClipSort};
use clipfarm_core::model::{Clip, ClipStatus, ExportKind, Niche, Platform};
use clipfarm_core::pipeline;
use clipfarm_core::project::{self, data_dir};
use clipfarm_core::refine;
use clipfarm_core::tools::{self, Tools};
use clipfarm_core::util::{human_bytes, human_duration};
use clipfarm_core::{AppConfig, Project, MAX_CLIP_SECONDS};
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

#[derive(Parser)]
#[command(
    name = "clipfarm",
    version,
    about = "Long video in. Shorts out. No cloud, no credits.",
    long_about = "clipfarm turns a VOD or local recording into review-ready vertical clips. \
Everything runs on your machine: FFmpeg, whisper.cpp and an optional local LLM."
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check which local tools clipfarm can use, and where each one was found.
    Doctor {
        /// Print the machine-readable preflight report (used by CI).
        #[arg(long)]
        json: bool,
        /// Copy the tools that were found into `<data>/bin` first.
        #[arg(long)]
        fix: bool,
    },
    /// Ingest one or more files or URLs, analyze them, and save a project each.
    Ingest {
        /// One or more local file paths or http(s) URLs.
        #[arg(required = true, num_args = 1..)]
        inputs: Vec<String>,
        #[arg(long)]
        name: Option<String>,
        #[arg(long, default_value = "generic")]
        niche: String,
        #[arg(long, default_value = "tiktok")]
        platform: String,
        #[arg(long, default_value_t = 6)]
        clips: usize,
        #[arg(long, default_value_t = MAX_CLIP_SECONDS)]
        max_seconds: f64,
        /// Skip the analysis pass and just register the media.
        #[arg(long)]
        no_analyze: bool,
        /// Print one JSON object per project instead of the clip tables.
        #[arg(long)]
        json: bool,
    },
    /// Re-run analysis for an existing project.
    Analyze {
        project: String,
        #[arg(long, default_value_t = 6)]
        clips: usize,
        #[arg(long, default_value_t = MAX_CLIP_SECONDS)]
        max_seconds: f64,
        /// Keep clips you already exported (they are skipped when replacing).
        #[arg(long)]
        keep_exports: bool,
    },
    /// List projects.
    Projects {
        /// Print the machine-readable list (used by CI and scripts).
        #[arg(long)]
        json: bool,
    },
    /// List the clips in a project.
    Clips {
        project: String,
        /// Print the whole project as JSON.
        #[arg(long)]
        json: bool,
        /// Only clips whose title, caption, hook or hashtags contain every word.
        #[arg(long)]
        search: Option<String>,
        /// Only clips that have no export yet.
        #[arg(long)]
        unexported: bool,
        /// Only clips with this status: planned, kept, rejected or exported.
        #[arg(long)]
        only: Option<String>,
        /// Order the list, default is the plan order.
        #[arg(long, value_enum, default_value_t = ClipSortArg::Plan)]
        sort: ClipSortArg,
    },
    /// Write a CMX 3600 edit list: the cut list an outside editor imports.
    Edl {
        project: String,
        /// Style deck to cut against: a built-in name or a saved profile file.
        #[arg(long, default_value = "High-Retention Zoom")]
        style: String,
        /// Where to write it. Default is `cutlist.edl` beside the project.
        #[arg(long)]
        out: Option<std::path::PathBuf>,
        /// Print the list instead of writing a file.
        #[arg(long)]
        print: bool,
        /// Frame rate the timecodes count in.
        #[arg(long, default_value_t = 30.0)]
        fps: f64,
    },
    /// Totals for a harvest: clips, statuses, exports and caption coverage.
    Stats {
        project: String,
        #[arg(long)]
        json: bool,
        /// Group exports by UTC day, oldest first.
        #[arg(long)]
        trend: bool,
    },
    /// Count the hashtags across a harvest, most used first.
    Tags {
        project: String,
        #[arg(long)]
        json: bool,
        /// Add this hashtag to every clip without duplicating existing tags.
        #[arg(long, value_name = "TAG")]
        apply: Option<String>,
    },
    /// Print the copy to paste with a clip, trimmed to one platform's limits.
    Share {
        project: String,
        /// Post to this platform instead of the project's own.
        #[arg(long, value_name = "PLATFORM")]
        platform: Option<String>,
        /// Only this clip: a number or an id prefix.
        #[arg(long)]
        clip: Option<String>,
        /// Print one JSON object per clip instead of the sheet.
        #[arg(long)]
        json: bool,
        /// Also write a `.txt` beside each export, so the copy travels with it.
        #[arg(long)]
        write: bool,
        /// Only clips that already have an export.
        #[arg(long)]
        only_exported: bool,
        /// Report what `--write` would do without writing anything.
        #[arg(long)]
        dry_run: bool,
        /// Overwrite sidecars whose saved text differs from the current copy.
        #[arg(long)]
        force: bool,
    },
    /// Print a paste-ready report for a bug report.
    Support,
    /// Summarize the opt-in, local-only usage events; nothing leaves the machine.
    Observe {
        /// Print counts as JSON instead of a table.
        #[arg(long)]
        json: bool,
        /// Delete the local usage file, the same "clear" Tuning offers.
        #[arg(long)]
        clear: bool,
    },
    /// Adjust a clip with a plain-English instruction.
    Refine {
        project: String,
        clip: String,
        /// For example: "make it 30 seconds, tighter, captions off".
        instruction: Vec<String>,
        /// Also ask the local LLM when the deterministic parser finds nothing.
        #[arg(long)]
        smart: bool,
    },
    /// Export one clip as a raw stream copy or a rendered vertical short.
    Export {
        project: String,
        clip: String,
        /// Bypass edits: trim only, stream copy, no captions or reframing.
        #[arg(long)]
        raw: bool,
        /// Rendered short with captions (default).
        #[arg(long)]
        rendered: bool,
        #[arg(long, value_enum, default_value_t = QualityArg::Balanced)]
        quality: QualityArg,
        /// Output aspect for a rendered export: 9:16, 16:9 or 1:1.
        #[arg(long, value_name = "ASPECT")]
        aspect: Option<String>,
        #[arg(long)]
        out: Option<String>,
    },
    /// Run one pipeline stage of a project alone (audio|transcribe|score|…).
    Stage {
        project: String,
        stage: String,
        #[arg(long)]
        json: bool,
    },
    /// Measure QA for an exported clip (loudness, peak, words, contrast).
    Qa {
        project: String,
        clip: String,
        #[arg(long)]
        json: bool,
    },
    /// Show or apply a brand preset (caption style, loudness, aspect).
    Brand {
        project: Option<String>,
        /// Preset name to apply; omit with --list to list presets.
        name: Option<String>,
        #[arg(long)]
        list: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show the exact post copy for approval. Publish stays off unless the
    /// project enabled it; this command never posts.
    Publish {
        project: String,
        clip: String,
        #[arg(long)]
        approve: bool,
        #[arg(long)]
        json: bool,
    },
    /// Run the long-video acceptance job: ingest → clips → QA report (JSON).
    Autoclip {
        input: String,
        #[arg(long, default_value = "generic")]
        niche: String,
        #[arg(long, default_value = "tiktok")]
        platform: String,
        #[arg(long, default_value_t = 6)]
        clips: usize,
        #[arg(long, value_name = "DIR")]
        out: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Show bundled trend profiles or refresh them from a user-selected HTTPS feed.
    Trends {
        #[arg(long)]
        niche: Option<String>,
        /// Fetch a JSON profile array over HTTPS and save it as the local override.
        #[arg(long, value_name = "HTTPS_URL")]
        refresh: Option<String>,
        /// Seconds the feed fetch may take before it gives up (5–120).
        #[arg(long, default_value_t = 30)]
        timeout: u64,
    },
    /// Measure ffprobe and evenly spaced FFmpeg frame-seek latency for a media file.
    ProfileMedia {
        input: PathBuf,
        /// Number of frame seeks to measure (1–20).
        #[arg(long, default_value_t = 5)]
        samples: usize,
        /// Print machine-readable measurements instead of the table.
        #[arg(long)]
        json: bool,
    },
    /// Export every clip in a project, in order.
    ExportAll {
        project: String,
        /// Raw stream copies instead of rendered shorts.
        #[arg(long)]
        raw: bool,
        #[arg(long, value_enum, default_value_t = QualityArg::Balanced)]
        quality: QualityArg,
        /// Only clips whose title, caption, hook or hashtags contain every word.
        #[arg(long)]
        search: Option<String>,
        /// Only clips that have no export yet.
        #[arg(long)]
        unexported: bool,
        /// Only clips with this status: planned, kept, rejected or exported.
        #[arg(long)]
        only: Option<String>,
        /// Write into this folder instead of the project's export folder.
        #[arg(long, value_name = "DIR")]
        out: Option<String>,
        /// Order the batch, default is the plan order.
        #[arg(long, value_enum, default_value_t = ClipSortArg::Plan)]
        sort: ClipSortArg,
        /// Print one JSON object instead of the per-clip lines.
        #[arg(long)]
        json: bool,
    },
    /// Grab one exact frame from a clip, to check a cut without rendering it.
    Frame {
        project: String,
        /// A clip number or id prefix; omit it with --search to take the top match.
        clip: Option<String>,
        /// Pick the first clip whose text contains every word.
        #[arg(long)]
        search: Option<String>,
        /// Seconds from the clip's in-point.
        #[arg(long, default_value_t = 0.0)]
        at: f64,
        /// Where to write the PNG (default: `<data>/previews/`).
        #[arg(long)]
        out: Option<String>,
    },
    /// Show the whisper model, or download it into `<data>/models`.
    Models {
        #[arg(long)]
        download: bool,
    },
    /// Copy the tools clipfarm found into `<data>/bin`, so they survive an upgrade.
    Repair,
    /// Replace the managed yt-dlp with the newest release, SHA-256 verified.
    UpdateYtdlp,
    /// Delete previews and temporary work files; projects and exports stay.
    Prune {
        /// Only report what would go; delete nothing.
        #[arg(long)]
        dry_run: bool,
        /// Keep newer preview and work files; omit to prune all eligible files.
        #[arg(long, value_name = "DAYS")]
        older_than_days: Option<u64>,
    },
    /// Forget the saved clips view (search, filters, order, frame position).
    ViewReset,
    /// Open the desktop app on a project (prints the path in headless builds).
    Open {
        project: Option<String>,
        /// The room the app opens first.
        #[arg(long)]
        screen: Option<RoomArg>,
    },
    /// Where clipfarm keeps projects, exports and config.
    Paths,
    /// List every command, generated from the parser itself so it cannot drift.
    Commands {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Copy, Clone, PartialEq, Eq, ValueEnum)]
enum ClipSortArg {
    /// The order the planner produced.
    Plan,
    /// Highest hook score first.
    Hook,
    /// Longest clip first.
    Length,
}

impl ClipSortArg {
    /// The engine's sort, so the CLI order is the clips room order.
    fn into_sort(self) -> ClipSort {
        match self {
            ClipSortArg::Plan => ClipSort::Plan,
            ClipSortArg::Hook => ClipSort::Hook,
            ClipSortArg::Length => ClipSort::Length,
        }
    }
}

/// The filter a CLI listing prints: the search, the unexported switch, an
/// optional status switch and the order. The app's saved view is not read here,
/// on purpose — a script should print exactly what it asked for.
fn listing_filter(
    search: Option<&str>,
    unexported: bool,
    only_status: Option<ClipStatus>,
    sort: ClipSortArg,
) -> ClipFilter {
    ClipFilter {
        query: search.unwrap_or_default().to_string(),
        only_unexported: unexported,
        only_captions_off: false,
        only_status,
        sort: sort.into_sort(),
    }
}

/// Parse `--only planned|kept|rejected|exported`, with a message that lists the
/// choices rather than silently ignoring a typo.
fn status_arg(only: Option<&str>) -> Result<Option<ClipStatus>> {
    match only {
        Some(value) => ClipStatus::parse(value).map(Some).ok_or_else(|| {
            anyhow::anyhow!("Unknown status `{value}`. Use planned, kept, rejected or exported.")
        }),
        None => Ok(None),
    }
}

#[derive(Copy, Clone, ValueEnum)]
enum RoomArg {
    Farm,
    Clips,
    Trends,
    Tuning,
}

impl RoomArg {
    fn slug(self) -> &'static str {
        match self {
            RoomArg::Farm => "farm",
            RoomArg::Clips => "clips",
            RoomArg::Trends => "trends",
            RoomArg::Tuning => "tuning",
        }
    }
}

#[derive(Copy, Clone, ValueEnum)]
enum QualityArg {
    High,
    Balanced,
    Small,
}

impl From<QualityArg> for clipfarm_core::export::Quality {
    fn from(value: QualityArg) -> Self {
        match value {
            QualityArg::High => Self::High,
            QualityArg::Balanced => Self::Balanced,
            QualityArg::Small => Self::Small,
        }
    }
}

fn main() {
    // Windows gives the main thread a 1 MB stack; the CLI's `run` match over
    // ~25 subcommands, plus the recursive directory walks in `prune`, overflow
    // it there (observed on the Windows runner: "thread 'main' has overflowed
    // its stack" from `observe`/`share`). Run on a worker thread with a deep
    // stack instead, and propagate its exit code.
    let worker = std::thread::Builder::new()
        .name("clipfarm-main".into())
        .stack_size(64 * 1024 * 1024)
        .spawn(run);
    match worker {
        Ok(handle) => match handle.join() {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                eprintln!("\n  ✗ {error:#}");
                std::process::exit(1);
            }
            Err(_) => {
                eprintln!("\n  ✗ clipfarm panicked");
                std::process::exit(1);
            }
        },
        Err(error) => {
            eprintln!("\n  ✗ could not start the main thread: {error}");
            std::process::exit(1);
        }
    }
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    let config = AppConfig::load();
    match cli.command {
        Command::Doctor { json, fix } => doctor(&config, json, fix),
        Command::Paths => {
            println!("data      {}", data_dir().display());
            println!("projects  {}", project::projects_dir().display());
            println!("config    {}", AppConfig::path().display());
            Ok(())
        }
        Command::Projects { json } => list_projects(json),
        Command::Trends {
            niche,
            refresh,
            timeout,
        } => trends(niche, refresh, timeout),
        Command::ProfileMedia {
            input,
            samples,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            profile_media(&tools, &input, samples, json)
        }
        Command::Ingest {
            inputs,
            name,
            niche,
            platform,
            clips,
            max_seconds,
            no_analyze,
            json,
        } => {
            let niche = Niche::parse(&niche)?;
            let platform = Platform::parse(&platform)?;
            if !json {
                banner();
            }
            let mut harvested = Vec::new();
            for input in &inputs {
                let tools = Tools::discover(&config)?;
                let mut project = pipeline::create_project(
                    &tools,
                    input,
                    name.clone(),
                    niche,
                    platform,
                    &mut |fraction, message| progress("ingest", fraction, message),
                )?;
                if !no_analyze {
                    analyze_project(&tools, &mut project, clips, max_seconds, false)?;
                }
                harvested.push(project);
            }
            if json {
                let summaries: Vec<serde_json::Value> = harvested
                    .iter()
                    .map(|project| {
                        serde_json::json!({
                            "id": project.id,
                            "name": project.name,
                            "clips": project.clips.len(),
                            "duration": project
                                .media
                                .as_ref()
                                .map(|media| media.duration)
                                .unwrap_or(0.0),
                        })
                    })
                    .collect();
                println!("{}", serde_json::to_string_pretty(&summaries)?);
                return Ok(());
            }
            for project in &harvested {
                if no_analyze {
                    println!(
                        "\n  saved project {} ({})",
                        short_id(project.id),
                        project.name
                    );
                } else {
                    print_clips(project);
                    println!(
                        "\n  Next: clipfarm export {} 1 --raw\n",
                        short_id(project.id)
                    );
                }
            }
            Ok(())
        }
        Command::Analyze {
            project: selector,
            clips,
            max_seconds,
            keep_exports,
        } => {
            let tools = Tools::discover(&config)?;
            let mut project = project::load_project(&selector)?;
            analyze_project(&tools, &mut project, clips, max_seconds, keep_exports)?;
            print_clips(&project);
            Ok(())
        }
        Command::Clips {
            project,
            json,
            search,
            unexported,
            only,
            sort,
        } => {
            let project = project::load_project(&project)?;
            let only_status = status_arg(only.as_deref())?;
            let filter = listing_filter(search.as_deref(), unexported, only_status, sort);
            if json {
                // `--json` has to honour the same switches as the table, or a
                // script asks for two clips and gets the whole harvest.
                if filter.active() || sort != ClipSortArg::Plan {
                    let matching: Vec<&Clip> = filter
                        .order(&project.clips)
                        .into_iter()
                        .filter_map(|index| project.clips.get(index))
                        .collect();
                    println!("{}", serde_json::to_string_pretty(&matching)?);
                } else {
                    println!("{}", serde_json::to_string_pretty(&project)?);
                }
                return Ok(());
            }
            print_clips_filtered(&project, search.as_deref(), unexported, only_status, sort);
            Ok(())
        }
        Command::Edl {
            project,
            style,
            out,
            print,
            fps,
        } => write_edl(&project, &style, out, print, fps),
        Command::Stats {
            project,
            json,
            trend,
        } => stats(&project, json, trend),
        Command::Tags {
            project,
            json,
            apply,
        } => tags(&project, json, apply),
        Command::Share {
            project,
            platform,
            clip,
            json,
            write,
            only_exported,
            dry_run,
            force,
        } => share(
            &project,
            ShareOptions {
                platform,
                clip,
                json,
                write,
                only_exported,
                dry_run,
                force,
            },
        ),
        Command::Support => support(&config),
        Command::Observe { json, clear } => observe(json, clear),
        Command::Refine {
            project,
            clip,
            instruction,
            smart,
        } => {
            let mut project = project::load_project(&project)?;
            let index = pipeline::find_clip_index(&project, &clip)?;
            let text = instruction.join(" ");
            let llm = if smart && config.llm_allowed() {
                Some((config.llm_endpoint.as_str(), config.llm_model.as_str()))
            } else {
                None
            };
            let snapshot = project.clone();
            let changes = {
                let clip = &mut project.clips[index];
                refine::refine(&snapshot, clip, &text, llm)
            }
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "I could not map that to an edit. Try: \"make it 30 seconds\", \"start 2 seconds later\", \"captions off\", \"title: ...\"."
                )
            })?;
            project::save_project(&mut project)?;
            println!("\n  clip {} · {}", index + 1, project.clips[index].title);
            for change in changes {
                println!("    · {change}");
            }
            println!(
                "    now {:.1}s ({:.1}s → {:.1}s)\n",
                project.clips[index].duration(),
                project.clips[index].start,
                project.clips[index].end
            );
            Ok(())
        }
        Command::Export {
            project,
            clip,
            raw,
            rendered: _,
            quality,
            aspect,
            out,
        } => {
            let tools = Tools::discover(&config)?;
            let mut project = project::load_project(&project)?;
            let index = pipeline::find_clip_index(&project, &clip)?;
            let kind = if raw {
                ExportKind::Raw
            } else {
                ExportKind::Rendered
            };
            let output = out.map(std::path::PathBuf::from).unwrap_or_else(|| {
                pipeline::export_path(&project, &project.clips[index], index, kind)
            });
            let aspect = aspect
                .as_deref()
                .map(clipfarm_core::model::Aspect::parse)
                .transpose()?;
            let options = ExportOptions {
                kind,
                output: output.clone(),
                quality: quality.into(),
                aspect,
                qa_gate: kind == ExportKind::Rendered,
            };
            let clip_snapshot = project.clips[index].clone();
            let outcome = clipfarm_core::export_clip(
                &tools,
                &project,
                &clip_snapshot,
                &options,
                &mut |fraction, message| progress("export", fraction, message),
            )?;
            if kind == ExportKind::Rendered {
                let (loudness, peak) = clipfarm_core::qa::measure_loudness(&tools, &output)
                    .map(|(lufs, tp)| (Some(lufs), Some(tp)))
                    .unwrap_or((None, None));
                let frame = project.source.as_ref().and_then(|source| {
                    let at = clip_snapshot.start + (clip_snapshot.duration() * 0.25).min(2.5);
                    clipfarm_core::qa::measure_frame_mean(&tools, &source.path, at)
                });
                let attempts = clip_snapshot
                    .qa
                    .as_ref()
                    .map(|qa| qa.qa_attempts)
                    .unwrap_or(0)
                    + 1;
                let report = clipfarm_core::qa::check_clip(
                    &project,
                    &clip_snapshot,
                    loudness,
                    peak,
                    frame,
                    attempts,
                );
                let passed = report.passed;
                let failures = report.failures.clone();
                project.clips[index].qa = Some(report);
                let qa = project.clips[index].qa.as_ref().expect("just set");
                println!(
                    "  QA {} · {} LUFS · peak {:.1} dBFS · contrast {:.1}:1 · words {}/{}",
                    if passed { "PASS" } else { "FAIL" },
                    loudness
                        .map(|v| format!("{v:.1}"))
                        .unwrap_or_else(|| "?".into()),
                    peak.unwrap_or(f64::NAN),
                    qa.caption_contrast.unwrap_or(f64::NAN),
                    qa.words_kept,
                    qa.words_expected,
                );
                for failure in &failures {
                    println!("    ✗ {failure}");
                }
            }
            if let Some(srt) = clipfarm_core::sidecar_subtitles(&clip_snapshot, &output)? {
                println!("  subtitles {}", srt.display());
            }
            clipfarm_core::export::record_export(&mut project.clips[index], &outcome);
            project::save_project(&mut project)?;
            let label = match outcome.kind {
                ExportKind::Raw => "raw",
                ExportKind::Rendered => "short",
            };
            println!(
                "\n  ✓ {label} · {} · {} · {}\n    {}\n",
                outcome.preset,
                human_bytes(outcome.bytes),
                outcome.encoder,
                outcome.path.display()
            );
            println!("    {}\n", outcome.note);
            Ok(())
        }
        Command::Stage {
            project: selector,
            stage,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            let mut project = project::load_project(&selector)?;
            let note =
                pipeline::run_stage(&tools, &mut project, &stage, &mut |fraction, message| {
                    progress("stage", fraction, message)
                })?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "project": project.id,
                        "stage": stage,
                        "note": note,
                        "stages": project.stages,
                        "next": project.next_stage(),
                    }))?
                );
            } else {
                println!("\n  stage {stage} · {note}\n");
            }
            Ok(())
        }
        Command::Qa {
            project: selector,
            clip,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            let project = project::load_project(&selector)?;
            let index = pipeline::find_clip_index(&project, &clip)?;
            let clip = &project.clips[index];
            let latest = clip.exports.last().ok_or_else(|| {
                anyhow::anyhow!("Clip {} has no export to measure yet.", index + 1)
            })?;
            let (loudness, peak) = clipfarm_core::qa::measure_loudness(&tools, &latest.path)
                .map(|(lufs, tp)| (Some(lufs), Some(tp)))
                .unwrap_or((None, None));
            let frame = project.source.as_ref().and_then(|source| {
                let at = clip.start + (clip.duration() * 0.25).min(2.5);
                clipfarm_core::qa::measure_frame_mean(&tools, &source.path, at)
            });
            let attempts = clip.qa.as_ref().map(|qa| qa.qa_attempts).unwrap_or(0) + 1;
            let report =
                clipfarm_core::qa::check_clip(&project, clip, loudness, peak, frame, attempts);
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "clip": index + 1,
                        "path": latest.path,
                        "qa": report,
                    }))?
                );
            } else {
                println!(
                    "\n  QA {} · {} LUFS · peak {:.1} dBFS · contrast {:.1}:1 · words {}/{}\n",
                    if report.passed { "PASS" } else { "FAIL" },
                    loudness
                        .map(|v| format!("{v:.1}"))
                        .unwrap_or_else(|| "?".into()),
                    peak.unwrap_or(f64::NAN),
                    report.caption_contrast.unwrap_or(f64::NAN),
                    report.words_kept,
                    report.words_expected,
                );
                for failure in &report.failures {
                    println!("    ✗ {failure}");
                }
            }
            Ok(())
        }
        Command::Brand {
            project,
            name,
            list,
            json,
        } => {
            let brands = clipfarm_core::brands::list_brands();
            if list || name.is_none() && project.is_none() {
                if json {
                    println!("{}", serde_json::to_string_pretty(&brands)?);
                } else if brands.is_empty() {
                    println!("\n  No brand presets yet. Save one as <data>/brands/<name>.json.\n");
                } else {
                    for brand in &brands {
                        println!("  {} · {}", brand.name, brand.caption_style.label());
                    }
                }
                return Ok(());
            }
            let Some(name) = name else {
                return Err(anyhow::anyhow!(
                    "`clipfarm brand <project> <name>` applies a preset."
                ));
            };
            let Some(preset) = clipfarm_core::brands::load_brand(&name) else {
                return Err(anyhow::anyhow!(
                    "No brand preset `{name}`. Run `clipfarm brand --list`."
                ));
            };
            let Some(selector) = project else {
                return Err(anyhow::anyhow!("Give a project to apply the preset to."));
            };
            let mut project = project::load_project(&selector)?;
            for clip in &mut project.clips {
                preset.apply(&mut clip.settings);
            }
            project.settings.brand = Some(preset.name.clone());
            project::save_project(&mut project)?;
            println!(
                "\n  brand {} applied to {} clips.\n",
                preset.name,
                project.clips.len()
            );
            Ok(())
        }
        Command::Publish {
            project: selector,
            clip,
            approve,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            let project = project::load_project(&selector)?;
            let index = pipeline::find_clip_index(&project, &clip)?;
            let target = project.platform;
            let copy = {
                let clip = &project.clips[index];
                clipfarm_core::share::compose(target, &clip.title, &clip.caption, &clip.hashtags)
            };
            let enabled = project.settings.publish_enabled;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "platform": target.slug(),
                        "enabled": enabled,
                        "approved": approve,
                        "title": copy.title,
                        "caption": copy.caption,
                        "hashtags": copy.hashtags,
                        "copy": copy.text(),
                    }))?
                );
                return Ok(());
            }
            println!(
                "\n  {} · publish {}",
                target.label(),
                if enabled { "enabled" } else { "OFF by default" }
            );
            println!("  title:       {}", copy.title);
            println!("  caption:     {}", copy.caption);
            println!("  hashtags:    {}", copy.hashtag_line());
            if !enabled {
                println!("\n  Publishing is off for this project. Nothing was posted.\n  Enable it, review this exact copy, then re-run with --approve.\n");
                return Ok(());
            }
            if !approve {
                println!("\n  Review the copy above, then re-run with --approve to post.\n");
                return Ok(());
            }
            let _ = &tools;
            println!("\n  Approved copy accepted. No platform uploader is bundled in this build, so nothing left the machine.\n");
            Ok(())
        }
        Command::Autoclip {
            input,
            niche,
            platform,
            clips,
            out,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            let niche = Niche::parse(&niche)?;
            let platform = Platform::parse(&platform)?;
            let mut project = pipeline::create_project(
                &tools,
                &input,
                None,
                niche,
                platform,
                &mut |fraction, message| {
                    if !json {
                        progress("ingest", fraction, message)
                    }
                },
            )?;
            let options = clipfarm_core::analyze::AnalyzeOptions {
                target_clips: clips,
                ..Default::default()
            };
            let report =
                pipeline::analyze(&tools, &mut project, &options, &mut |fraction, message| {
                    if !json {
                        progress("analyze", fraction, message)
                    }
                })?;
            let default_out_dir = project::export_dir(&project);
            let out_dir = out
                .as_deref()
                .map(std::path::Path::new)
                .unwrap_or(&default_out_dir);
            let indices: Vec<usize> = (0..project.clips.len()).collect();
            let batch = if indices.is_empty() {
                clipfarm_core::export::BatchReport::default()
            } else {
                clipfarm_core::export_batch_in(
                    &tools,
                    &mut project,
                    &indices,
                    ExportKind::Rendered,
                    QualityArg::Balanced.into(),
                    Some(out_dir),
                    &mut |fraction, message| {
                        if !json {
                            progress("export", fraction, message)
                        }
                    },
                )?
            };
            let mut clip_reports: Vec<serde_json::Value> = Vec::new();
            for (index, outcome) in batch.outcomes.iter().enumerate() {
                let clip = &project.clips[indices[index]];
                let (loudness, peak) = clipfarm_core::qa::measure_loudness(&tools, &outcome.path)
                    .map(|(lufs, tp)| (Some(lufs), Some(tp)))
                    .unwrap_or((None, None));
                let frame = project.source.as_ref().and_then(|source| {
                    let at = clip.start + (clip.duration() * 0.25).min(2.5);
                    clipfarm_core::qa::measure_frame_mean(&tools, &source.path, at)
                });
                let qa = clipfarm_core::qa::check_clip(&project, clip, loudness, peak, frame, 1);
                clip_reports.push(serde_json::json!({
                    "index": indices[index] + 1,
                    "file": outcome.path,
                    "preset": outcome.preset,
                    "bytes": outcome.bytes,
                    "duration": outcome.duration,
                    "qa": qa,
                }));
            }
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "project": project.id,
                        "name": project.name,
                        "source_duration": project.media.as_ref().map(|m| m.duration),
                        "clips_planned": report.clips,
                        "transcribed": report.transcribed,
                        "stage_durations_ms": report.stage_durations_ms,
                        "model": project.model_record,
                        "exported": batch.exported(),
                        "failed": batch.failed(),
                        "cancelled": batch.cancelled,
                        "clips": clip_reports,
                    }))?
                );
            } else {
                println!(
                    "\n  autoclip · {} clips planned · {} exported · {} failed\n",
                    report.clips,
                    batch.exported(),
                    batch.failed()
                );
                for entry in &clip_reports {
                    println!("  {entry}");
                }
            }
            Ok(())
        }
        Command::ExportAll {
            project,
            raw,
            quality,
            search,
            unexported,
            only,
            out,
            sort,
            json,
        } => {
            let tools = Tools::discover(&config)?;
            let mut project = project::load_project(&project)?;
            let only_status = status_arg(only.as_deref())?;
            let kind = if raw {
                ExportKind::Raw
            } else {
                ExportKind::Rendered
            };
            let filter = listing_filter(search.as_deref(), unexported, only_status, sort);
            let indices = filter.order(&project.clips);
            if indices.is_empty() {
                println!(
                    "\n  No clip matches that. {} clips in the project.\n",
                    project.clips.len()
                );
                return Ok(());
            }
            let out_dir: Option<&std::path::Path> = out.as_deref().map(std::path::Path::new);
            let report = clipfarm_core::export_batch_in(
                &tools,
                &mut project,
                &indices,
                kind,
                quality.into(),
                out_dir,
                &mut |fraction, message| {
                    if !json {
                        progress("export", fraction, message)
                    }
                },
            )?;
            if json {
                let outcomes: Vec<serde_json::Value> = report
                    .outcomes
                    .iter()
                    .map(|outcome| {
                        serde_json::json!({
                            "path": outcome.path,
                            "bytes": outcome.bytes,
                            "preset": outcome.preset,
                            "encoder": outcome.encoder,
                        })
                    })
                    .collect();
                let failures: Vec<serde_json::Value> = report
                    .failures
                    .iter()
                    .map(|(index, reason)| {
                        serde_json::json!({ "clip": index + 1, "reason": reason })
                    })
                    .collect();
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "clips": project.clips.len(),
                        "exported": report.exported(),
                        "failed": report.failed(),
                        "cancelled": report.cancelled,
                        "kind": if raw { "raw" } else { "rendered" },
                        "outcomes": outcomes,
                        "failures": failures,
                    }))?
                );
                return Ok(());
            }
            if report.cancelled {
                println!("\n  Stopped. Completed exports are kept.\n");
                return Ok(());
            }
            for outcome in &report.outcomes {
                println!("  ✓ {}", outcome.path.display());
            }
            for (index, reason) in &report.failures {
                println!("  ✗ clip {}: {reason}", index + 1);
            }
            println!(
                "\n  {} of {} clip(s) exported{}{}.\n",
                report.exported(),
                project.clips.len(),
                if raw { " as raw trims" } else { " as shorts" },
                if report.failed() > 0 {
                    format!(", {} failed", report.failed())
                } else {
                    String::new()
                }
            );
            Ok(())
        }
        Command::Frame {
            project,
            clip,
            search,
            at,
            out,
        } => {
            let tools = Tools::discover(&config)?;
            let project = project::load_project(&project)?;
            let index = match (clip.as_deref(), search.as_deref()) {
                (Some(selector), _) => pipeline::find_clip_index(&project, selector)?,
                (None, Some(query)) => project
                    .clips
                    .iter()
                    .position(|clip| clipfarm_core::util::matches_words(query, &clip_text(clip)))
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "No clip matches `{query}`. Run `clipfarm clips {} --search`.",
                            short_id(project.id)
                        )
                    })?,
                (None, None) => {
                    return Err(anyhow::anyhow!(
                        "Give me a clip number or `--search <words>`."
                    ))
                }
            };
            let short_id = project.clips[index].id.to_string()[..8].to_string();
            let output = out.map(std::path::PathBuf::from).unwrap_or_else(|| {
                data_dir()
                    .join("previews")
                    .join(format!("{short_id}-frame.png"))
            });
            let path =
                clipfarm_core::preview_frame(&tools, &project, &project.clips[index], at, &output)?;
            println!(
                "\n  ✓ frame at {at:.2}s · {} · {}\n",
                short_id,
                path.display()
            );
            Ok(())
        }
        Command::Models { download } => models_command(download),
        Command::Repair => repair(&config),
        Command::UpdateYtdlp => {
            let path = clipfarm_core::updates::update_yt_dlp(&mut |fraction, message| {
                progress("yt-dlp", fraction, message)
            })?;
            println!("\n  ✓ yt-dlp updated · {}\n", path.display());
            println!("  Run `clipfarm doctor` to confirm the resolver sees it.");
            Ok(())
        }
        Command::Prune {
            dry_run,
            older_than_days,
        } => prune(dry_run, older_than_days),
        Command::ViewReset => view_reset(),
        Command::Commands { json } => commands(json),
        Command::Open { project, screen } => open_app(project, screen.map(RoomArg::slug)),
    }
}

/// Launch the desktop app beside this CLI, rather than only printing a hint.
/// Falls back to the command line when no app binary is next to it.
fn open_app(project: Option<String>, screen: Option<&'static str>) -> Result<()> {
    let app = clipfarm_core::binaries::locate("clipfarm-app", None).found;
    if let Some(app) = app {
        let mut command = std::process::Command::new(&app.path);
        if let Some(selector) = project.as_deref() {
            command.arg("--project").arg(selector);
        }
        if let Some(screen) = screen {
            command.arg("--screen").arg(screen);
        }
        match command.spawn() {
            Ok(_) => {
                println!("\n  ● opened {}\n", app.path.display());
                return Ok(());
            }
            Err(error) => {
                println!("\n  ! could not open {}: {error}", app.path.display());
            }
        }
    }
    let mut hint = project
        .as_deref()
        .map(|selector| format!(" --project {selector}"))
        .unwrap_or_default();
    if let Some(screen) = screen {
        hint.push_str(&format!(" --screen {screen}"));
    }
    println!("Run the desktop app with:\n\n  cargo run -p clipfarm-app --release --{hint}\n");
    println!("(The CLI is the engine; the app is the review room.)");
    Ok(())
}

/// Delete generated previews and UUID-named work files. Projects, downloaded media
/// and exports are left alone; `--dry-run` reports without deleting anything.
fn prune(dry_run: bool, older_than_days: Option<u64>) -> Result<()> {
    let cutoff = older_than_days.map(cutoff_from_days);
    let previews = project::preview_files_before(cutoff);
    let work_dirs = temp_work_dirs_before(cutoff);
    if dry_run {
        let mut bytes = previews.iter().map(|(_, size)| *size).sum::<u64>();
        for path in &work_dirs {
            bytes += directory_bytes(path);
        }
        for (path, _) in &previews {
            println!("  · would remove {}", path.display());
        }
        for path in &work_dirs {
            println!("  · would remove {}", path.display());
        }
        let age = older_than_days
            .map(|days| format!("older than {days} day(s)"))
            .unwrap_or_else(|| "all eligible".into());
        println!(
            "\n  {} to reclaim from {age} previews and work files. Nothing was deleted.\n",
            human_bytes(bytes)
        );
        let command = older_than_days
            .map(|days| format!("clipfarm prune --older-than-days {days}"))
            .unwrap_or_else(|| "clipfarm prune".into());
        println!("  Run `{command}` to delete them.");
        return Ok(());
    }

    let (mut removed, mut freed) = project::prune_previews_before(cutoff)?;
    for path in work_dirs {
        let size = directory_bytes(&path);
        if std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
            freed += size;
        }
    }
    println!(
        "\n  {} generated item(s) pruned, {} reclaimed.\n",
        removed,
        human_bytes(freed)
    );
    Ok(())
}

fn cutoff_from_days(days: u64) -> SystemTime {
    SystemTime::now()
        .checked_sub(Duration::from_secs(days.saturating_mul(86_400)))
        .unwrap_or(SystemTime::UNIX_EPOCH)
}

fn is_temp_work_dir_name(name: &str) -> bool {
    name.strip_prefix("clipfarm-")
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

fn temp_work_dirs_before(cutoff: Option<SystemTime>) -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if is_temp_work_dir_name(name) && metadata.is_dir() {
                let old_enough = match cutoff {
                    Some(cutoff) => metadata.modified().is_ok_and(|modified| modified <= cutoff),
                    None => true,
                };
                if old_enough {
                    dirs.push(path);
                }
            }
        }
    }
    dirs
}

fn directory_bytes(path: &std::path::Path) -> u64 {
    let mut total = 0;
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_dir() {
            total += directory_bytes(&path);
        } else {
            total += metadata.len();
        }
    }
    total
}

fn analyze_project(
    tools: &Tools,
    project: &mut Project,
    clips: usize,
    max_seconds: f64,
    keep_exports: bool,
) -> Result<()> {
    let exported = if keep_exports {
        project
            .clips
            .iter()
            .filter(|clip| !clip.exports.is_empty())
            .cloned()
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    println!("\n  project   {} ({})", project.name, short_id(project.id));
    let options = AnalyzeOptions {
        target_clips: clips.clamp(1, 40),
        max_seconds: max_seconds.clamp(4.0, MAX_CLIP_SECONDS),
        min_seconds: 10.0,
        clips_per_hour: 5,
    };
    let report = pipeline::analyze(tools, project, &options, &mut |fraction, message| {
        progress("analyze", fraction, message)
    })?;
    for warning in &report.warnings {
        println!("  ! {warning}");
    }
    for clip in exported {
        project.clips.push(clip);
    }
    project::save_project(project)?;
    println!(
        "\n  {} clips from {} speech segments{}",
        report.clips,
        report.speech_segments,
        if report.transcribed {
            ", word-level captions on"
        } else {
            ", VAD-only"
        }
    );
    Ok(())
}

fn doctor(config: &AppConfig, json: bool, fix: bool) -> Result<()> {
    if fix {
        let mut found = Vec::new();
        for lookup in [
            config.locate_ffmpeg(),
            config.locate_ffprobe(),
            config.locate_ytdlp(),
        ] {
            if let Some(hit) = lookup.found {
                found.push(hit);
            }
        }
        let adopted = clipfarm_core::binaries::adopt_all(&found)?;
        if !json {
            println!(
                "  ✓ {} tool(s) copied into {}",
                adopted.len(),
                data_dir().join("bin").display()
            );
        }
    }
    let report = tools::check_runtime_dependencies(config);

    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
        if report.ready {
            return Ok(());
        }
        return Err(anyhow::anyhow!(
            "{} required runtime dependenc{} missing.",
            report.problems.len(),
            if report.problems.len() == 1 {
                "y is"
            } else {
                "ies are"
            }
        ));
    }

    banner();
    println!("\n  Tool check\n");
    for status in &report.tools {
        let mark = if status.path.is_some() {
            "●"
        } else if status.required {
            "✗"
        } else {
            "○"
        };
        let detail = match (&status.version, &status.path) {
            (Some(version), Some(source)) => format!("{version}  ({source})"),
            (Some(version), None) => version.clone(),
            (None, Some(source)) => source.clone(),
            (None, None) => "not found".into(),
        };
        println!(
            "  {mark} {:<15} {:<42} {}",
            status.name,
            detail,
            if status.path.is_some() {
                ""
            } else {
                &status.hint
            }
        );
    }

    if report.capabilities.libass {
        println!("\n  ● libass present — captions can be burned in.");
    } else {
        println!("\n  ○ This FFmpeg has no libass; rendered clips ship with an SRT sidecar.");
    }
    match &report.capabilities.hardware_encoder {
        Some(label) => println!("  ● hardware H.264: {label}"),
        None => println!("  ○ no hardware H.264 here; libx264 does the encoding."),
    }

    if !report.ready {
        println!();
        for problem in &report.problems {
            println!("  ✗ {problem}");
        }
        if !report.searched.is_empty() {
            println!("\n  Searched:");
            for path in report.searched.iter().take(10) {
                println!("    {path}");
            }
            if report.searched.len() > 10 {
                println!("    … and {} more", report.searched.len() - 10);
            }
        }
        println!(
            "\n  See docs/BINARIES.md, or reinstall clipfarm so the bundled copy is present.\n"
        );
        return Err(anyhow::anyhow!(
            "FFmpeg and ffprobe are required before clipfarm can cut a clip."
        ));
    }

    println!(
        "\n  Local AI: {}",
        if config.llm_allowed() {
            "enabled (loopback only)"
        } else {
            "off — heuristics are in charge"
        }
    );
    println!("  Data:     {}\n", data_dir().display());
    Ok(())
}

fn models_command(download: bool) -> Result<()> {
    if !download {
        match clipfarm_core::models::locate() {
            Some(path) => println!("\n  ● whisper model {}\n", path.display()),
            None => println!(
                "\n  ○ No whisper model yet. Run `clipfarm models --download` for {} into {}.\n",
                clipfarm_core::models::DEFAULT_MODEL,
                data_dir().join("models").display()
            ),
        }
        return Ok(());
    }
    let path = clipfarm_core::models::download(&mut |fraction, message| {
        progress("model", fraction, message)
    })?;
    println!("\n  ✓ whisper model ready · {}\n", path.display());
    Ok(())
}

/// Copy the tools that were found into `<data>/bin`, so a working setup stops
/// depending on where the app happens to live.
fn repair(config: &AppConfig) -> Result<()> {
    let mut found = Vec::new();
    for lookup in [
        config.locate_ffmpeg(),
        config.locate_ffprobe(),
        config.locate_ytdlp(),
    ] {
        if let Some(hit) = lookup.found {
            found.push(hit);
        }
    }
    // A damaged project file is reported on every start; repair is where it gets
    // moved aside, so the shelf stops warning about it without losing the file.
    match project::quarantine_unreadable() {
        Ok(0) => {}
        Ok(moved) => println!(
            "\n  Moved {moved} unreadable project file(s) into {}.\n",
            data_dir().join("quarantine").display()
        ),
        Err(error) => println!("\n  Could not quarantine damaged projects: {error:#}\n"),
    }
    if found.is_empty() {
        println!(
            "\n  Nothing to copy yet. Install the tools (or reinstall clipfarm), \
             then run `clipfarm repair`.\n"
        );
        return Ok(());
    }
    let adopted = clipfarm_core::binaries::adopt_all(&found)?;
    for path in &adopted {
        println!("  ✓ {}", path.display());
    }
    println!(
        "\n  {} tool(s) copied into {}. Run `clipfarm doctor`.\n",
        adopted.len(),
        data_dir().join("bin").display()
    );
    Ok(())
}

/// Print the clips a search, the unexported switch and the order select,
/// numbered by plan position. The filter and its matcher live in the engine, so
/// this is the same list the clips room draws.
fn print_clips_filtered(
    project: &Project,
    query: Option<&str>,
    unexported: bool,
    only_status: Option<ClipStatus>,
    sort: ClipSortArg,
) {
    let filter = listing_filter(query, unexported, only_status, sort);
    let indices = filter.order(&project.clips);
    if indices.is_empty() {
        println!(
            "\n  Nothing matches. {} clips in the project.\n",
            project.clips.len()
        );
        return;
    }
    if filter.active() || sort != ClipSortArg::Plan {
        println!("\n  {} of {} clips\n", indices.len(), project.clips.len());
    } else {
        println!(
            "\n  {} · {} · {}",
            project.name,
            project.niche.label(),
            project.platform.label()
        );
    }
    println!(
        "  {:<4} {:<44} {:>6} {:>6} {:<8}",
        "#", "TITLE", "LENGTH", "SCORE", "HOOK"
    );
    for index in indices {
        let Some(clip) = project.clips.get(index) else {
            continue;
        };
        println!(
            "  {:<4} {:<44} {:>6} {:>5.0}  {}",
            index + 1,
            truncate(&clip.title, 44),
            format!("{:.1}s", clip.duration()),
            clip.score,
            truncate(&clip.hook, 38)
        );
    }
    println!(
        "\n  {} clips · {:.1}s total · ceiling {}s\n",
        project.clips.len(),
        project.total_clip_seconds(),
        MAX_CLIP_SECONDS as i64
    );
}

/// Totals for a harvest: statuses, exports, caption coverage and bytes.
/// `clipfarm edl` — the cut list, as a file a person can hand to an editor.
///
/// The style deck is read from the four built-ins by name, or from a JSON file
/// saved as a custom profile. Nothing is guessed: an unknown name prints the
/// four names it knows and stops.
fn write_edl(
    selector: &str,
    style: &str,
    out: Option<PathBuf>,
    print: bool,
    fps: f64,
) -> Result<()> {
    use clipfarm_core::style_profile::{builtin_profile_named, builtin_profiles, StyleProfile};
    let project = project::load_project(selector)?;
    let profile = if let Some(profile) = builtin_profile_named(style) {
        profile
    } else {
        let path = PathBuf::from(style);
        if path.is_file() {
            let text = std::fs::read_to_string(&path)?;
            serde_json::from_str::<StyleProfile>(&text)?
        } else {
            let names: Vec<String> = builtin_profiles()
                .into_iter()
                .map(|deck| deck.name)
                .collect();
            anyhow::bail!(
                "No style deck called `{style}`. Built in: {}. Or give a path to a profile JSON.",
                names.join(", ")
            );
        }
    };

    let text = clipfarm_core::edl(&project.clips, &profile, &project.name, fps);
    if print {
        print!("{text}");
        return Ok(());
    }
    let target = match out {
        Some(path) => path,
        None => project::project_path(project.id)
            .parent()
            .map(|dir| dir.join(format!("{}-cutlist.edl", project.name.replace(' ', "-"))))
            .unwrap_or_else(|| PathBuf::from("cutlist.edl")),
    };
    std::fs::write(&target, &text)?;
    println!(
        "Edit list: {} clip(s), deck `{}`, {}",
        project.clips.len(),
        profile.name,
        target.display()
    );
    Ok(())
}

fn stats(selector: &str, json: bool, trend: bool) -> Result<()> {
    let project = project::load_project(selector)?;
    let clips = project.clips.len();
    let kept = project
        .clips
        .iter()
        .filter(|clip| clip.status == ClipStatus::Kept)
        .count();
    let rejected = project
        .clips
        .iter()
        .filter(|clip| clip.status == ClipStatus::Rejected)
        .count();
    let exported = project
        .clips
        .iter()
        .filter(|clip| !clip.exports.is_empty())
        .count();
    let captioned = project
        .clips
        .iter()
        .filter(|clip| clip.settings.captions_enabled)
        .count();
    let bytes: u64 = project
        .clips
        .iter()
        .flat_map(|clip| clip.exports.iter())
        .map(|record| record.bytes)
        .sum();
    let seconds = project.total_clip_seconds();
    let daily = if trend {
        daily_export_trend(&project)
    } else {
        Vec::new()
    };

    if json {
        let mut payload = serde_json::json!({
            "project": project.name,
            "id": project.id,
            "clips": clips,
            "kept": kept,
            "rejected": rejected,
            "exported": exported,
            "captioned": captioned,
            "seconds": seconds,
            "exported_bytes": bytes,
        });
        if trend {
            payload["trend"] = serde_json::Value::Array(
                daily
                    .iter()
                    .map(|(date, exports, bytes)| {
                        serde_json::json!({ "date": date, "exports": exports, "bytes": bytes })
                    })
                    .collect(),
            );
        }
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }
    println!(
        "\n  {} · {} · {}\n",
        project.name,
        project.niche.label(),
        project.platform.label()
    );
    println!("  clips      {clips} ({kept} kept, {rejected} rejected)");
    println!(
        "  exported   {exported} of {clips} · {}",
        human_bytes(bytes)
    );
    println!("  captions   {captioned} of {clips} on");
    println!(
        "  length     {} across {clips} clips\n",
        human_duration(seconds)
    );
    if trend {
        println!("  export trend (UTC)");
        if daily.is_empty() {
            println!("    no exports yet");
        }
        for (date, exports, bytes) in daily {
            println!("    {date}  {exports:>3} export(s)  {}", human_bytes(bytes));
        }
        println!();
    }
    Ok(())
}

fn daily_export_trend(project: &Project) -> Vec<(String, usize, u64)> {
    aggregate_export_days(
        project
            .clips
            .iter()
            .flat_map(|clip| &clip.exports)
            .map(|record| {
                (
                    record
                        .created_at
                        .date_naive()
                        .format("%Y-%m-%d")
                        .to_string(),
                    record.bytes,
                )
            }),
    )
}

fn aggregate_export_days(
    exports: impl IntoIterator<Item = (String, u64)>,
) -> Vec<(String, usize, u64)> {
    let mut days = std::collections::BTreeMap::new();
    for (date, bytes) in exports {
        let totals = days.entry(date).or_insert((0usize, 0u64));
        totals.0 += 1;
        totals.1 += bytes;
    }
    days.into_iter()
        .map(|(date, (count, bytes))| (date, count, bytes))
        .collect()
}

fn normalize_tag(value: &str) -> Result<String> {
    let tag = value.trim().trim_start_matches('#').trim();
    if tag.is_empty() || tag.chars().any(char::is_whitespace) || tag.chars().count() > 30 {
        anyhow::bail!("A tag must be 1–30 characters with no spaces.");
    }
    Ok(tag.to_string())
}

fn add_tag(hashtags: &mut Vec<String>, tag: &str) -> bool {
    if hashtags
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(tag))
    {
        return false;
    }
    hashtags.push(tag.to_string());
    true
}

/// Count hashtags, or add one to every clip without duplicating existing tags.
fn tags(selector: &str, json: bool, apply: Option<String>) -> Result<()> {
    let mut project = project::load_project(selector)?;
    let applied = if let Some(tag) = apply {
        let tag = normalize_tag(&tag)?;
        let mut changed = 0;
        for clip in &mut project.clips {
            if add_tag(&mut clip.hashtags, &tag) {
                changed += 1;
            }
        }
        if changed > 0 {
            project::save_project(&mut project)?;
        }
        Some((tag, changed))
    } else {
        None
    };

    let mut counts: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    for clip in &project.clips {
        for tag in &clip.hashtags {
            *counts.entry(tag.as_str()).or_insert(0) += 1;
        }
    }
    let mut rows: Vec<(&str, usize)> = counts.into_iter().collect();
    rows.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));

    if json {
        let tags: Vec<serde_json::Value> = rows
            .iter()
            .map(|(tag, count)| serde_json::json!({ "tag": tag, "clips": count }))
            .collect();
        let payload = if let Some((tag, changed)) = &applied {
            serde_json::json!({
                "tags": tags,
                "applied": { "tag": tag, "clips_changed": changed },
            })
        } else {
            serde_json::Value::Array(tags)
        };
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }
    if let Some((tag, changed)) = applied {
        println!("\n  Added #{tag} to {changed} clip(s).\n");
    }
    if rows.is_empty() {
        println!("\n  No hashtags yet. Titles and captions will grow some.\n");
        return Ok(());
    }
    println!(
        "\n  {} hashtag(s) across {} clips\n",
        rows.len(),
        project.clips.len()
    );
    for (tag, count) in rows {
        println!("  {count:>3}  #{tag}");
    }
    println!();
    Ok(())
}

/// The copy travels beside the export: `clip-01.mp4` gains `clip-01.txt`.
fn sidecar_path(export: &std::path::Path) -> std::path::PathBuf {
    export.with_extension("txt")
}

/// Everything `share` needs beyond the project selector, as one struct so the
/// function keeps a normal signature.
struct ShareOptions {
    platform: Option<String>,
    clip: Option<String>,
    json: bool,
    write: bool,
    only_exported: bool,
    dry_run: bool,
    force: bool,
}

/// The copy to paste with a clip: title, caption and hashtags, trimmed to one
/// platform's limits. Nothing is uploaded; this is a sheet to review and copy.
fn share(selector: &str, options: ShareOptions) -> Result<()> {
    let ShareOptions {
        platform,
        clip: only,
        json,
        write,
        only_exported,
        dry_run,
        force,
    } = options;
    let project = project::load_project(selector)?;
    let platform = match platform {
        Some(value) => Platform::parse(&value)?,
        None => project.platform,
    };
    let indices: Vec<usize> = match only {
        Some(value) => vec![pipeline::find_clip_index(&project, &value)?],
        None => (0..project.clips.len()).collect(),
    };
    let indices: Vec<usize> = if only_exported {
        indices
            .into_iter()
            .filter(|index| !project.clips[*index].exports.is_empty())
            .collect()
    } else {
        indices
    };
    if indices.is_empty() {
        println!("\n  This harvest has no clips yet. Run `clipfarm analyze` first.\n");
        return Ok(());
    }
    let copies: Vec<(usize, clipfarm_core::share::PostCopy)> = indices
        .iter()
        .map(|index| {
            let clip = &project.clips[*index];
            let copy =
                clipfarm_core::share::compose(platform, &clip.title, &clip.caption, &clip.hashtags);
            (*index, copy)
        })
        .collect();

    // Sidecar status per export, also printed as JSON when requested. A sidecar
    // whose saved text already matches is left alone; one that differs is a
    // conflict and needs --force, so a hand-edited sidecar cannot be clobbered
    // by accident.
    let mut statuses: Vec<(usize, String, &'static str)> = Vec::new();
    if write {
        for (index, copy) in &copies {
            let text = copy.text();
            for export in &project.clips[*index].exports {
                let sidecar = sidecar_path(&export.path);
                let existing = std::fs::read_to_string(&sidecar).ok();
                let status = if dry_run {
                    match existing {
                        Some(saved) if saved == text => "would-skip",
                        Some(_) if !force => "would-conflict",
                        _ => "would-write",
                    }
                } else {
                    match existing {
                        Some(saved) if saved == text => "current",
                        Some(_) if !force => "conflict",
                        _ => match std::fs::write(&sidecar, &text) {
                            Ok(()) => "written",
                            Err(_) => "failed",
                        },
                    }
                };
                statuses.push((*index, sidecar.display().to_string(), status));
            }
        }
    }

    if write && !json {
        if dry_run {
            for (_, path, status) in &statuses {
                println!("  · {status} {path}");
            }
            println!(
                "  {} sidecar .txt file(s) checked. Nothing was written.\n",
                statuses.len()
            );
        } else {
            let written = statuses
                .iter()
                .filter(|(_, _, status)| *status == "written")
                .count();
            let current = statuses
                .iter()
                .filter(|(_, _, status)| *status == "current")
                .count();
            let conflicts = statuses
                .iter()
                .filter(|(_, _, status)| *status == "conflict")
                .count();
            let failed = statuses
                .iter()
                .filter(|(_, _, status)| *status == "failed")
                .count();
            if statuses.is_empty() {
                println!("  No export to write beside yet — render or copy one first.\n");
            } else if written > 0 {
                println!("  Wrote {written} sidecar .txt file(s) beside the exports.");
                if current > 0 || conflicts > 0 || failed > 0 {
                    println!(
                        "  {current} already current · {conflicts} conflict(s) left untouched (--force overwrites) · {failed} failed."
                    );
                }
                println!();
            } else if current > 0 {
                println!("  {current} sidecar(s) already match the current copy; nothing changed.");
                if conflicts > 0 || failed > 0 {
                    println!(
                        "  {conflicts} conflict(s) left untouched (--force overwrites) · {failed} failed."
                    );
                }
                println!();
            } else {
                println!(
                    "  No sidecar written: {conflicts} conflict(s) left untouched (--force overwrites) · {failed} failed.\n"
                );
            }
        }
    }

    if json {
        let rows: Vec<serde_json::Value> = copies
            .iter()
            .map(|(index, copy)| {
                let clip = &project.clips[*index];
                let mut row = serde_json::json!({
                    "clip": index + 1,
                    "id": clip.id.to_string(),
                    "seconds": clip.duration(),
                    "platform": copy.platform.slug(),
                    "title": copy.title,
                    "caption": copy.caption,
                    "hashtags": copy.hashtags,
                    "text": copy.text(),
                });
                if write {
                    let sidecars: Vec<serde_json::Value> = statuses
                        .iter()
                        .filter(|(clip_index, _, _)| clip_index == index)
                        .map(|(_, path, status)| {
                            serde_json::json!({ "path": path, "status": status })
                        })
                        .collect();
                    row["sidecars"] = serde_json::Value::Array(sidecars);
                }
                row
            })
            .collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::Value::Array(rows))?
        );
        return Ok(());
    }

    println!(
        "\n  {} · post copy for {}\n",
        project.name,
        platform.label()
    );
    for (index, copy) in &copies {
        let clip = &project.clips[*index];
        println!(
            "  clip {} · {:.1}s · {}",
            index + 1,
            clip.duration(),
            clip.status.label()
        );
        println!("    title    {}", copy.title);
        println!("    caption  {}", copy.caption);
        println!("    tags     {}", copy.hashtag_line());
        println!();
    }
    println!("  Review, then paste. Nothing was uploaded.\n");
    Ok(())
}

/// The opt-in usage events this machine recorded, summarized by kind. Reading
/// them is local: nothing is uploaded, and the file only exists when the Tuning
/// switch was on.
fn observe(json: bool, clear: bool) -> Result<()> {
    let store = clipfarm_core::observe::Store::new(true)?;
    if clear {
        store.clear()?;
        if json {
            let payload = serde_json::json!({
                "cleared": true,
                "path": store.path().display().to_string(),
            });
            println!("{}", serde_json::to_string_pretty(&payload)?);
            return Ok(());
        }
        println!(
            "\n  Local usage data deleted from {}.\n  Observation stays opt-in and off by default.\n",
            store.path().display()
        );
        return Ok(());
    }
    let (events, dropped) = store.summarize()?;
    let mut counts: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    for event in &events {
        *counts.entry(event.kind.label()).or_default() += 1;
    }
    if json {
        let kinds: Vec<serde_json::Value> = counts
            .iter()
            .map(|(kind, count)| serde_json::json!({ "kind": kind, "events": count }))
            .collect();
        let payload = serde_json::json!({
            "total": events.len(),
            "dropped_lines": dropped,
            "kinds": kinds,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }
    if events.is_empty() && dropped == 0 {
        println!(
            "\n  No local usage data has been recorded. It only exists while\n  the Tuning switch is on, and it never leaves this machine.\n"
        );
        return Ok(());
    }
    println!(
        "\n  Local usage events · {} recorded · opt-in, never uploaded\n",
        events.len()
    );
    for (kind, count) in &counts {
        println!("  {:<26} {}", kind, count);
    }
    if dropped > 0 {
        println!(
            "\n  {} line(s) in the local file could not be read; they were\n  counted and left alone.\n",
            dropped
        );
    } else {
        println!();
    }
    Ok(())
}

/// One paste-ready report: version, platform, data paths, the preflight table and
/// its JSON, with no project content in it.
fn support(config: &AppConfig) -> Result<()> {
    let report = tools::check_runtime_dependencies(config);
    println!("\n  clipfarm support bundle\n");
    println!("  schema     1");
    println!("  version    {}", env!("CARGO_PKG_VERSION"));
    println!(
        "  os/arch    {} {}",
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    println!("  data       {}", data_dir().display());
    println!("  config     {}", AppConfig::path().display());
    println!("  ready      {}", report.ready);
    for status in &report.tools {
        let mark = if status.path.is_some() {
            "●"
        } else if status.required {
            "✗"
        } else {
            "○"
        };
        let detail = status
            .version
            .clone()
            .or_else(|| status.path.clone())
            .unwrap_or_else(|| "not found".into());
        println!(
            "  {mark} {:<15} {:<42} {}",
            status.name,
            truncate(&detail, 42),
            status.source.unwrap_or("")
        );
    }
    println!("\n  --- doctor --json ---");
    println!("{}", serde_json::to_string_pretty(&report)?);
    println!("  Paste this with a bug report. It names paths, not clips or captions.\n");
    Ok(())
}

fn view_reset() -> Result<()> {
    let directory = project::view_dir();
    match std::fs::remove_dir_all(&directory) {
        Ok(()) => println!("\n  ✓ view state cleared ({})\n", directory.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            println!("\n  Nothing saved yet.\n")
        }
        Err(error) => {
            return Err(anyhow::anyhow!(
                "Could not clear {}: {error}",
                directory.display()
            ))
        }
    }
    Ok(())
}

/// List every command from the parser itself, so a new command appears here with
/// no second list to maintain.
fn commands(json: bool) -> Result<()> {
    let command = Cli::command();
    let rows: Vec<serde_json::Value> = command
        .get_subcommands()
        .map(|sub| {
            let options: Vec<String> = sub
                .get_arguments()
                .filter_map(|argument| argument.get_long().map(String::from))
                .filter(|name| name != "help" && name != "version")
                .collect();
            serde_json::json!({
                "command": sub.get_name(),
                "about": sub
                    .get_about()
                    .map(|about| about.to_string())
                    .unwrap_or_default(),
                "options": options,
            })
        })
        .collect();
    if json {
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    println!();
    for row in &rows {
        println!(
            "  {:<14} {}",
            row.get("command")
                .and_then(|name| name.as_str())
                .unwrap_or_default(),
            row.get("about")
                .and_then(|about| about.as_str())
                .unwrap_or_default()
        );
    }
    println!();
    Ok(())
}

fn list_projects(json: bool) -> Result<()> {
    let projects = project::list_projects()?;
    note_unreadable(&project::unreadable_projects());
    if json {
        println!("{}", serde_json::to_string_pretty(&projects)?);
        return Ok(());
    }
    if projects.is_empty() {
        println!(
            "\n  No harvests yet. Try:\n\n    clipfarm ingest ~/Videos/interview.mp4 --niche podcast\n"
        );
        return Ok(());
    }
    println!(
        "\n  {:<10} {:<28} {:>6} {:>8} {:<8}",
        "ID", "NAME", "CLIPS", "LENGTH", "UPDATED"
    );
    for summary in projects {
        println!(
            "  {:<10} {:<28} {:>6} {:>8}  {}",
            short_id(summary.id),
            truncate(&summary.name, 28),
            summary.clips,
            human_duration(summary.duration),
            summary
                .updated_at
                .with_timezone(&Local)
                .format("%b %d %H:%M")
        );
    }
    println!();
    Ok(())
}

/// A damaged project file must not disappear silently: `list_projects` skips it
/// so the rest of the shelf still lists, and this says which file was skipped.
fn note_unreadable(paths: &[(std::path::PathBuf, String)]) {
    if paths.is_empty() {
        return;
    }
    eprintln!(
        "\n  ⚠ {} project file(s) could not be read and were skipped:",
        paths.len()
    );
    for (path, reason) in paths {
        eprintln!("    {} — {reason}", path.display());
    }
    eprintln!("  clipfarm never deletes a project; move the file aside to clear this.\n");
}

fn print_clips(project: &Project) {
    println!(
        "\n  {} · {} · {}",
        project.name,
        project.niche.label(),
        project.platform.label()
    );
    if project.clips.is_empty() {
        println!(
            "\n  No clips yet. Run `clipfarm analyze {}`.\n",
            short_id(project.id)
        );
        return;
    }
    println!(
        "\n  {:<4} {:<44} {:>6} {:>6} {:<8}",
        "#", "TITLE", "LENGTH", "SCORE", "HOOK"
    );
    for (index, clip) in project.clips.iter().enumerate() {
        println!(
            "  {:<4} {:<44} {:>6} {:>5.0}  {}",
            index + 1,
            truncate(&clip.title, 44),
            format!("{:.1}s", clip.duration()),
            clip.score,
            truncate(&clip.hook, 38)
        );
    }
    println!(
        "\n  {} clips · {:.1}s total · ceiling {}s\n",
        project.clips.len(),
        project.total_clip_seconds(),
        MAX_CLIP_SECONDS as i64
    );
}

fn trends(niche: Option<String>, refresh: Option<String>, timeout: u64) -> Result<()> {
    if let Some(url) = refresh {
        let count = clipfarm_core::trends::refresh_from_url_with_timeout(&url, timeout)?;
        println!(
            "Saved {count} validated trend profiles to {}",
            data_dir().join("trends.json").display()
        );
        return Ok(());
    }

    let filter = niche.map(|value| Niche::parse(&value)).transpose()?;
    let overrides = match clipfarm_core::trends::load_override_result() {
        Ok(profiles) => profiles,
        Err(error) => {
            eprintln!("Warning: {error:#}; using bundled trend defaults.");
            None
        }
    };
    println!("\n  Trend profiles (offline defaults; local override first)\n");
    for profile in clipfarm_core::trends::all_with_override(overrides.as_deref()) {
        if let Some(filter) = filter {
            if profile.niche != filter {
                continue;
            }
        }
        println!(
            "  {:<36} {:>4.0}–{:<4.0}s  cut every {:.1}s  {}",
            profile.id,
            profile.min_seconds,
            profile.max_seconds,
            profile.cut_every,
            profile
                .hashtags
                .iter()
                .map(|tag| format!("#{tag}"))
                .collect::<Vec<_>>()
                .join(" ")
        );
        println!("    {}", profile.notes);
        if let Some(refreshed_at) = profile.refreshed_at.as_ref() {
            println!(
                "    Source: {} · refreshed {} UTC",
                profile.source,
                refreshed_at.format("%Y-%m-%d %H:%M")
            );
        } else {
            println!("    Source: {}", profile.source);
        }
    }
    // A failed refresh keeps the previous profiles, so say when the feed last
    // failed instead of letting the list look freshly fetched.
    if let Some(failure) = clipfarm_core::trends::last_failure() {
        println!(
            "\n  Last refresh failed {} UTC: {}",
            failure.at.format("%Y-%m-%d %H:%M"),
            failure.message
        );
    }
    println!(
        "\n  Refresh from your own HTTPS JSON feed with `clipfarm trends --refresh <URL>`\n  Feed contract: docs/trends-v1.schema.json\n  Local override: {}\n",
        data_dir().join("trends.json").display()
    );
    Ok(())
}

fn sample_times(duration: f64, samples: usize) -> Result<Vec<f64>> {
    if !duration.is_finite() || duration <= 0.0 {
        anyhow::bail!("Media duration must be positive and finite");
    }
    if !(1..=20).contains(&samples) {
        anyhow::bail!("Choose between 1 and 20 profile samples");
    }
    let end = (duration - 0.25).max(duration * 0.5);
    if samples == 1 {
        return Ok(vec![end * 0.5]);
    }
    Ok((0..samples)
        .map(|index| end * index as f64 / (samples - 1) as f64)
        .collect())
}

/// The value at `fraction` of a sorted sample, nearest-rank: one sample reports
/// itself rather than an interpolation of one point.
fn percentile(sorted: &[f64], fraction: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let rank = (fraction.clamp(0.0, 1.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

fn profile_media(tools: &Tools, input: &std::path::Path, samples: usize, json: bool) -> Result<()> {
    let probe_started = Instant::now();
    let media = clipfarm_core::media::probe(tools, input)?;
    let probe_seconds = probe_started.elapsed().as_secs_f64();
    let positions = sample_times(media.duration, samples)?;
    let scratch = std::env::temp_dir().join(format!("clipfarm-profile-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&scratch)?;

    let result = (|| -> Result<Vec<f64>> {
        let mut elapsed = Vec::with_capacity(positions.len());
        for (index, at) in positions.iter().copied().enumerate() {
            let output = scratch.join(format!("sample-{index}.jpg"));
            let started = Instant::now();
            clipfarm_core::media::thumbnail(tools, input, at, &output)?;
            elapsed.push(started.elapsed().as_secs_f64());
        }
        Ok(elapsed)
    })();
    let cleanup = std::fs::remove_dir_all(&scratch);
    let elapsed = result?;
    cleanup?;

    if json {
        let mut sorted = elapsed.clone();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let payload = serde_json::json!({
            "input": input.display().to_string(),
            "duration": media.duration,
            "width": media.width,
            "height": media.height,
            "fps": media.fps,
            "probe_seconds": probe_seconds,
            "seek_p50_seconds": percentile(&sorted, 0.5),
            "seek_p95_seconds": percentile(&sorted, 0.95),
            "samples": positions
                .iter()
                .zip(elapsed.iter())
                .map(|(at, seconds)| serde_json::json!({ "at": at, "seconds": seconds }))
                .collect::<Vec<_>>(),
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!("\n  Media profile: {}", input.display());
    println!(
        "  {} · {}×{} · {:.3} fps · probe {:.2}s",
        human_duration(media.duration),
        media.width,
        media.height,
        media.fps,
        probe_seconds
    );
    for (at, seconds) in positions.iter().zip(elapsed) {
        println!("  seek {at:>9.2}s  {seconds:>7.2}s");
    }
    Ok(())
}

fn banner() {
    println!(
        r#"
   ██████╗██╗     ██╗██████╗ ███████╗ █████╗ ██████╗ ███╗   ███╗
  ██╔════╝██║     ██║██╔══██╗██╔════╝██╔══██╗██╔══██╗████╗ ████║
  ██║     ██║     ██║██████╔╝█████╗  ███████║██████╔╝██╔████╔██║
  ██║     ██║     ██║██╔═══╝ ██╔══╝  ██╔══██║██╔══██╗██║╚██╔╝██║
  ╚██████╗███████╗██║██║     ██║     ██║  ██║██║  ██║██║ ╚═╝ ██║
   ╚═════╝╚══════╝╚═╝╚═╝     ╚═╝     ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝
   long video in · shorts out · nothing leaves your machine
"#
    );
}

fn progress(stage: &str, fraction: f32, message: &str) {
    // Progress is narration for a human at a terminal. When stdout is piped —
    // a script reading `--json`, the acceptance job teeing the report — a
    // `\r` bar pollutes the JSON and the reader fails to parse it. Keep
    // stdout clean for machine output; the bar only shows interactively.
    if !std::io::IsTerminal::is_terminal(&std::io::stdout()) {
        return;
    }
    let width = 24;
    let filled = ((fraction.clamp(0.0, 1.0) * width as f32).round() as usize).min(width);
    let bar = format!("{}{}", "█".repeat(filled), "░".repeat(width - filled));
    print!(
        "\r  {bar} {:>3.0}%  {:<10} {:<46}",
        fraction * 100.0,
        stage,
        truncate(message, 46)
    );
    use std::io::Write;
    let _ = std::io::stdout().flush();
    if fraction >= 1.0 {
        println!();
    }
}

fn short_id(id: uuid::Uuid) -> String {
    id.to_string()[..8].to_string()
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(width.saturating_sub(1)).collect();
    truncated.push('…');
    truncated
}

#[cfg(test)]
mod tests {
    use super::{
        add_tag, aggregate_export_days, is_temp_work_dir_name, normalize_tag, percentile,
        sample_times, sidecar_path,
    };

    #[test]
    fn percentiles_use_nearest_rank() {
        assert_eq!(percentile(&[], 0.5), 0.0);
        assert_eq!(percentile(&[5.0], 0.95), 5.0);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 0.5), 2.0);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 0.95), 4.0);
        assert_eq!(percentile(&[1.0, 2.0, 3.0, 4.0], 0.0), 1.0);
    }

    #[test]
    fn sidecars_sit_beside_their_export() {
        use std::path::{Path, PathBuf};
        assert_eq!(
            sidecar_path(Path::new("/out/clip-01.mp4")),
            PathBuf::from("/out/clip-01.txt")
        );
        assert_eq!(
            sidecar_path(Path::new("/out/raw/clip-07.mkv")),
            PathBuf::from("/out/raw/clip-07.txt")
        );
    }

    #[test]
    fn tag_application_is_idempotent_and_case_insensitive() {
        let mut hashtags = vec!["shorts".to_string()];
        assert!(!add_tag(&mut hashtags, "SHORTS"));
        assert!(add_tag(&mut hashtags, "podcast"));
        assert_eq!(hashtags, ["shorts", "podcast"]);
    }

    #[test]
    fn tag_input_is_normalized_and_rejects_spaces() {
        assert_eq!(normalize_tag("  ##clipfarm ").unwrap(), "clipfarm");
        assert!(normalize_tag("two words").is_err());
        assert!(normalize_tag("").is_err());
    }

    #[test]
    fn media_profile_samples_cover_the_timeline_and_validate_limits() {
        assert_eq!(sample_times(60.0, 3).unwrap(), [0.0, 29.875, 59.75]);
        assert_eq!(sample_times(60.0, 1).unwrap(), [29.875]);
        assert!(sample_times(0.0, 3).is_err());
        assert!(sample_times(60.0, 21).is_err());
    }

    #[test]
    fn prune_only_matches_owned_uuid_work_folders() {
        let id = uuid::Uuid::new_v4();
        assert!(is_temp_work_dir_name(&format!("clipfarm-{id}")));
        assert!(!is_temp_work_dir_name("clipfarm-it-1234"));
        assert!(!is_temp_work_dir_name("clipfarm-profile-1234"));
        assert!(!is_temp_work_dir_name("other-tool-1234"));
    }

    #[test]
    fn export_trend_groups_and_sorts_by_day() {
        assert_eq!(
            aggregate_export_days([
                ("2025-04-02".to_string(), 30),
                ("2025-04-01".to_string(), 10),
                ("2025-04-02".to_string(), 20),
            ]),
            [
                ("2025-04-01".to_string(), 1, 10),
                ("2025-04-02".to_string(), 2, 50),
            ]
        );
    }
}
