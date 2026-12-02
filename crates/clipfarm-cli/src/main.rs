use anyhow::Result;
use chrono::Local;
use clap::{Parser, Subcommand, ValueEnum};
use clipfarm_core::analyze::AnalyzeOptions;
use clipfarm_core::export::ExportOptions;
use clipfarm_core::model::{Clip, ExportKind, Niche, Platform};
use clipfarm_core::pipeline;
use clipfarm_core::project::{self, data_dir};
use clipfarm_core::refine;
use clipfarm_core::tools::{self, Tools};
use clipfarm_core::util::{human_bytes, human_duration};
use clipfarm_core::{AppConfig, Project, MAX_CLIP_SECONDS};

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
        /// Rendered 9:16 short with captions (default).
        #[arg(long)]
        rendered: bool,
        #[arg(long, value_enum, default_value_t = QualityArg::Balanced)]
        quality: QualityArg,
        #[arg(long)]
        out: Option<String>,
    },
    /// Show the bundled trend profiles.
    Trends {
        #[arg(long)]
        niche: Option<String>,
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
    },
    /// Grab one exact frame from a clip, to check a cut without rendering it.
    Frame {
        project: String,
        clip: String,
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
    },
    /// Forget the saved clips view (search, filters, order, frame position).
    ViewReset,
    /// Open the desktop app on a project (prints the path in headless builds).
    Open { project: Option<String> },
    /// Where clipfarm keeps projects, exports and config.
    Paths,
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
    if let Err(error) = run() {
        eprintln!("\n  ✗ {error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    let config = AppConfig::load();
    match cli.command {
        Command::Doctor { json } => doctor(&config, json),
        Command::Paths => {
            println!("data      {}", data_dir().display());
            println!("projects  {}", project::projects_dir().display());
            println!("config    {}", AppConfig::path().display());
            Ok(())
        }
        Command::Projects { json } => list_projects(json),
        Command::Trends { niche } => trends(niche),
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
                    println!("\n  Next: clipfarm export {} 1 --raw\n", short_id(project.id));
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
        } => {
            let project = project::load_project(&project)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&project)?);
                return Ok(());
            }
            match search {
                Some(query) => print_matching_clips(&project, &query),
                None => {
                    print_clips(&project);
                    Ok(())
                }
            }
        }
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
            let options = ExportOptions {
                kind,
                output: output.clone(),
                quality: quality.into(),
            };
            let clip_snapshot = project.clips[index].clone();
            let outcome = clipfarm_core::export_clip(
                &tools,
                &project,
                &clip_snapshot,
                &options,
                &mut |fraction, message| progress("export", fraction, message),
            )?;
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
        Command::ExportAll {
            project,
            raw,
            quality,
            search,
            unexported,
        } => {
            let tools = Tools::discover(&config)?;
            let mut project = project::load_project(&project)?;
            let kind = if raw {
                ExportKind::Raw
            } else {
                ExportKind::Rendered
            };
            let indices: Vec<usize> = project
                .clips
                .iter()
                .enumerate()
                .filter(|(_, clip)| {
                    if unexported && !clip.exports.is_empty() {
                        return false;
                    }
                    match &search {
                        Some(query) => clipfarm_core::util::matches_words(
                            query,
                            &clip_text(clip),
                        ),
                        None => true,
                    }
                })
                .map(|(index, _)| index)
                .collect();
            if indices.is_empty() {
                println!(
                    "\n  No clip matches that. {} clips in the project.\n",
                    project.clips.len()
                );
                return Ok(());
            }
            let outcomes = clipfarm_core::export_indices(
                &tools,
                &mut project,
                &indices,
                kind,
                quality.into(),
                &mut |fraction, message| progress("export", fraction, message),
            )?;
            for outcome in &outcomes {
                println!("  ✓ {}", outcome.path.display());
            }
            println!(
                "\n  {} of {} clip(s) exported{}.\n",
                outcomes.len(),
                project.clips.len(),
                if raw { " as raw trims" } else { " as shorts" }
            );
            Ok(())
        }
        Command::Frame {
            project,
            clip,
            at,
            out,
        } => {
            let tools = Tools::discover(&config)?;
            let project = project::load_project(&project)?;
            let index = pipeline::find_clip_index(&project, &clip)?;
            let short_id = project.clips[index].id.to_string()[..8].to_string();
            let output = out.map(std::path::PathBuf::from).unwrap_or_else(|| {
                data_dir()
                    .join("previews")
                    .join(format!("{short_id}-frame.png"))
            });
            let path =
                clipfarm_core::preview_frame(&tools, &project, &project.clips[index], at, &output)?;
            println!("\n  ✓ frame at {at:.2}s · {}\n", path.display());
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
        Command::Prune { dry_run } => prune(dry_run),
        Command::ViewReset => view_reset(),
        Command::Open { project } => open_app(project),
    }
}

/// Launch the desktop app beside this CLI, rather than only printing a hint.
/// Falls back to the command line when no app binary is next to it.
fn open_app(project: Option<String>) -> Result<()> {
    let app = clipfarm_core::binaries::locate("clipfarm-app", None).found;
    if let Some(app) = app {
        let mut command = std::process::Command::new(&app.path);
        if let Some(selector) = project.as_deref() {
            command.arg("--project").arg(selector);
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
    let hint = project
        .as_deref()
        .map(|selector| format!(" --project {selector}"))
        .unwrap_or_default();
    println!("Run the desktop app with:\n\n  cargo run -p clipfarm-app --release --{hint}\n");
    println!("(The CLI is the engine; the app is the review room.)");
    Ok(())
}

/// Delete previews and temporary whisper work files. Projects, downloaded media
/// and exports are left alone; `--dry-run` only reports.
fn prune(dry_run: bool) -> Result<()> {
    if dry_run {
        let previews = data_dir().join("previews");
        let mut bytes = 0u64;
        if let Ok(entries) = std::fs::read_dir(&previews) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    bytes += std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                    println!("  · would remove {}", path.display());
                }
            }
        }
        for path in temp_work_dirs() {
            bytes += directory_bytes(&path);
            println!("  · would remove {}", path.display());
        }
        println!(
            "\n  {} to reclaim from previews and work files. Nothing was deleted.\n",
            human_bytes(bytes)
        );
        println!("  Run `clipfarm prune` to delete them.");
        return Ok(());
    }

    let (removed, mut freed) = project::prune_previews()?;
    let mut removed = removed;
    for path in temp_work_dirs() {
        freed += directory_bytes(&path);
        if std::fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    println!(
        "\n  {} file(s) pruned, {} reclaimed.\n",
        removed,
        human_bytes(freed)
    );
    Ok(())
}

/// Temporary whisper work folders are named `clipfarm-<uuid>`; nothing else in the
/// temp directory belongs to clipfarm.
fn temp_work_dirs() -> Vec<std::path::PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            if name.starts_with("clipfarm-") && path.is_dir() {
                dirs.push(path);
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
        if path.is_dir() {
            total += directory_bytes(&path);
        } else {
            total += std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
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

fn doctor(config: &AppConfig, json: bool) -> Result<()> {
    let report = tools::check_runtime_dependencies(config);

    if json {
        println!("{}", serde_json::to_string_pretty(&report)?);
        if report.ready {
            return Ok(());
        }
        return Err(anyhow::anyhow!(
            "{} required runtime dependenc{} missing.",
            report.problems.len(),
            if report.problems.len() == 1 { "y is" } else { "ies are" }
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
            if status.path.is_some() { "" } else { &status.hint }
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
        println!("\n  See docs/BINARIES.md, or reinstall clipfarm so the bundled copy is present.\n");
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

/// The text a search is matched against: the same four fields the clips room
/// searches, so the CLI and the app agree on what "matches".
fn clip_text(clip: &Clip) -> String {
    format!(
        "{} {} {} {}",
        clip.title,
        clip.caption,
        clip.hook,
        clip.hashtags.join(" ")
    )
}

/// Print only the clips a search picks, numbered by their plan position.
fn print_matching_clips(project: &Project, query: &str) -> Result<()> {
    let indices: Vec<usize> = project
        .clips
        .iter()
        .enumerate()
        .filter(|(_, clip)| clipfarm_core::util::matches_words(query, &clip_text(clip)))
        .map(|(index, _)| index)
        .collect();
    if indices.is_empty() {
        println!(
            "\n  No clip matches `{query}`. {} clips in the project.\n",
            project.clips.len()
        );
        return Ok(());
    }
    println!(
        "\n  {} of {} clips match `{query}`\n",
        indices.len(),
        project.clips.len()
    );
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
    println!();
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

fn list_projects(json: bool) -> Result<()> {
    let projects = project::list_projects()?;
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

fn trends(niche: Option<String>) -> Result<()> {
    let filter = niche.map(|value| Niche::parse(&value)).transpose()?;
    println!("\n  Bundled trend profiles (offline, editable)\n");
    for profile in clipfarm_core::trends::all() {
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
    }
    println!(
        "\n  Override them by writing an array of profiles to {}\n",
        data_dir().join("trends.json").display()
    );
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
