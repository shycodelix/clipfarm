use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{anyhow, Context, Result};
use serde::Serialize;

use crate::binaries::{self, BinarySource, Lookup};
use crate::config::AppConfig;
use crate::util::{run_with_timeout, which};

/// Where an external tool was found. Used by the UI to show whether clipfarm is
/// using a bundled copy, a managed sidecar, or a user/PATH install.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolSource {
    Bundled,
    Managed,
    Path,
    Config,
}

impl ToolSource {
    pub fn label(self) -> &'static str {
        match self {
            ToolSource::Bundled => "bundled",
            ToolSource::Managed => "managed",
            ToolSource::Path => "PATH",
            ToolSource::Config => "config",
        }
    }
}

impl From<BinarySource> for ToolSource {
    fn from(source: BinarySource) -> Self {
        match source {
            BinarySource::Override => ToolSource::Config,
            BinarySource::Bundled => ToolSource::Bundled,
            BinarySource::Managed => ToolSource::Managed,
            BinarySource::Path => ToolSource::Path,
        }
    }
}

/// Every binary the resolver looked for, with the origin. Lookups keep the paths
/// that were tried, so a missing tool explains itself instead of failing later.
#[derive(Debug, Clone, Default)]
pub struct Inventory {
    pub ffmpeg: Lookup,
    pub ffprobe: Lookup,
    pub yt_dlp: Lookup,
    pub whisper: Lookup,
    pub whisper_model: Option<PathBuf>,
    pub ollama: Lookup,
}

impl Inventory {
    pub fn locate(config: &AppConfig) -> Self {
        Self {
            ffmpeg: config.locate_ffmpeg(),
            ffprobe: config.locate_ffprobe(),
            yt_dlp: config.locate_ytdlp(),
            whisper: config.locate_whisper(),
            whisper_model: config.resolve_whisper_model(),
            ollama: config.locate_ollama(),
        }
    }

    /// Every candidate path that was checked, for `clipfarm doctor --json`.
    pub fn searched(&self) -> Vec<String> {
        let mut paths: Vec<String> = Vec::new();
        for lookup in [
            &self.ffmpeg,
            &self.ffprobe,
            &self.yt_dlp,
            &self.whisper,
            &self.ollama,
        ] {
            for candidate in &lookup.tried {
                let text = candidate.display().to_string();
                if !paths.contains(&text) {
                    paths.push(text);
                }
            }
        }
        paths
    }
}

/// Discovery result. FFmpeg and ffprobe are required; yt-dlp, whisper.cpp and
/// the local LLM are optional.
///
/// The app prefers its own bundled copy when present (shipped inside the
/// installer on Linux, Windows and macOS), then `<data>/bin`, then an explicit
/// config path, then PATH — all decided by `crate::binaries`.
#[derive(Debug, Clone)]
pub struct Tools {
    pub ffmpeg: PathBuf,
    pub ffmpeg_source: ToolSource,
    pub ffprobe: PathBuf,
    pub ffprobe_source: ToolSource,
    pub yt_dlp: Option<(PathBuf, ToolSource)>,
    pub whisper_cli: Option<PathBuf>,
    pub whisper_source: Option<ToolSource>,
    pub whisper_model: Option<PathBuf>,
    pub ollama: Option<(PathBuf, ToolSource)>,
    pub llm_endpoint: String,
    pub llm_model: String,
    pub llm_enabled: bool,
    /// What the resolver saw, kept so status and diagnostics need no re-scan.
    pub inventory: Inventory,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolStatus {
    pub name: &'static str,
    pub path: Option<String>,
    pub version: Option<String>,
    pub required: bool,
    pub hint: String,
    /// Where the tool was found: "bundled", "managed", "PATH", "config", or
    /// empty when it is missing. Shown in the Tuning screen next to the name.
    pub source: Option<&'static str>,
}

/// What the bundled FFmpeg was probed for. Surfaced before a render starts so a
/// caption-less or software-only build is visible, not a mid-export surprise.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Capabilities {
    /// First line of `ffmpeg -version`, when FFmpeg was found.
    pub ffmpeg_version: Option<String>,
    /// libass is compiled in, so captions can be burned in.
    pub libass: bool,
    /// Best hardware H.264 encoder this machine can actually open.
    pub hardware_encoder: Option<String>,
}

/// The machine the report came from, so a bug report or a CI log says where a
/// path was looked for without asking.
#[derive(Debug, Clone, Serialize)]
pub struct Environment {
    pub os: &'static str,
    pub arch: &'static str,
    pub data_dir: String,
    pub config_path: String,
}

impl Environment {
    /// The machine this process is on, without needing a config.
    pub fn here() -> Environment {
        Environment {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            data_dir: crate::project::data_dir().display().to_string(),
            config_path: AppConfig::path().display().to_string(),
        }
    }
}

/// A report that says the check is running. The startup check runs on a worker
/// thread, so the window opens at once; the UI shows this until the real report
/// arrives.
pub fn pending() -> Preflight {
    Preflight {
        ready: false,
        checking: true,
        tools: Vec::new(),
        capabilities: Capabilities::default(),
        problems: vec!["checking the bundled tools…".to_string()],
        searched: Vec::new(),
        environment: Environment::here(),
    }
}

/// The startup dependency check. It never fails: it always returns a report the
/// UI and `clipfarm doctor --json` can render, including the exact paths that
/// were tried when something is missing.
#[derive(Debug, Clone, Serialize)]
pub struct Preflight {
    pub ready: bool,
    /// True while the app checks runtime dependencies on a worker thread.
    pub checking: bool,
    pub tools: Vec<ToolStatus>,
    pub capabilities: Capabilities,
    /// Actionable sentences for anything *required* that is missing.
    pub problems: Vec<String>,
    /// Every candidate path the resolver checked.
    pub searched: Vec<String>,
    pub environment: Environment,
}

/// Run the startup check. `ffmpeg`/`ffprobe` missing is a problem; everything
/// else is a hint, because clipfarm degrades (VAD-only, no URL ingest) instead of
/// stopping.
pub fn check_runtime_dependencies(config: &AppConfig) -> Preflight {
    let inventory = Inventory::locate(config);
    let mut problems = Vec::new();
    for (name, lookup) in [
        ("ffmpeg", &inventory.ffmpeg),
        ("ffprobe", &inventory.ffprobe),
    ] {
        if lookup.found.is_none() {
            problems.push(lookup.diagnostic(name));
        }
    }
    Preflight {
        ready: problems.is_empty(),
        checking: false,
        tools: status_rows(
            &inventory,
            &config.llm_endpoint,
            &config.llm_model,
            config.llm_allowed(),
        ),
        capabilities: capabilities(&inventory),
        problems,
        searched: inventory.searched(),
        environment: Environment {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            data_dir: crate::project::data_dir().display().to_string(),
            config_path: AppConfig::path().display().to_string(),
        },
    }
}

impl Tools {
    pub fn discover(config: &AppConfig) -> Result<Self> {
        let inventory = Inventory::locate(config);
        let ffmpeg = inventory
            .ffmpeg
            .found
            .clone()
            .ok_or_else(|| anyhow!("{}", inventory.ffmpeg.diagnostic("ffmpeg")))?;
        let ffprobe = inventory
            .ffprobe
            .found
            .clone()
            .ok_or_else(|| anyhow!("{}", inventory.ffprobe.diagnostic("ffprobe")))?;

        Ok(Self {
            ffmpeg: ffmpeg.path,
            ffmpeg_source: ffmpeg.source.into(),
            ffprobe: ffprobe.path,
            ffprobe_source: ffprobe.source.into(),
            yt_dlp: inventory
                .yt_dlp
                .found
                .clone()
                .map(|hit| (hit.path, hit.source.into())),
            whisper_cli: inventory.whisper.found.as_ref().map(|hit| hit.path.clone()),
            whisper_source: inventory
                .whisper
                .found
                .as_ref()
                .map(|hit| hit.source.into()),
            whisper_model: inventory.whisper_model.clone(),
            ollama: inventory
                .ollama
                .found
                .clone()
                .map(|hit| (hit.path, hit.source.into())),
            llm_endpoint: config.llm_endpoint.clone(),
            llm_model: config.llm_model.clone(),
            llm_enabled: config.llm_allowed(),
            inventory,
        })
    }

    /// Status for `clipfarm doctor` and the app's tuning screen.
    pub fn status(&self) -> Vec<ToolStatus> {
        status_rows(
            &self.inventory,
            &self.llm_endpoint,
            &self.llm_model,
            self.llm_enabled,
        )
    }

    pub fn supports_subtitles(&self) -> bool {
        libass_support(&self.ffmpeg)
    }

    /// Pick the best available H.264 encoder. Returns a friendly, human-readable
    /// name plus the encoder ID.
    ///
    /// Some FFmpeg builds advertise hardware encoders they cannot actually open
    /// (common in CI/container runners). We probe the chosen encoder with a
    /// trivial encode and fall back to `libx264` when it is not usable.
    pub fn hardware_encoder(&self) -> Option<(&'static str, &'static str)> {
        hardware_encoder_of(&self.ffmpeg)
    }

    pub fn ffmpeg_version(&self) -> Option<String> {
        version_of(&self.ffmpeg, &["-version"])
    }

    pub fn whisper_ready(&self) -> bool {
        self.whisper_cli.is_some() && self.whisper_model.is_some()
    }

    /// Bundled copy of FFmpeg is present and usable. This is the signal the app
    /// uses to decide whether to show the "bundled" marker in Tuning and whether
    /// the first-run health check is satisfied for video.
    pub fn ffmpeg_is_bundled(&self) -> bool {
        matches!(self.ffmpeg_source, ToolSource::Bundled)
    }

    /// Bundled copy of yt-dlp is present. When `None`, the app can prompt the
    /// user to let it download the standalone yt-dlp for their platform.
    pub fn yt_dlp_is_bundled(&self) -> bool {
        matches!(
            self.yt_dlp.as_ref().map(|(_, src)| src),
            Some(ToolSource::Bundled)
        )
    }

    /// Run a quick, quiet command, returning trimmed stdout. Handy for probes.
    pub fn run(&self, program: &Path, args: &[&str]) -> Result<String> {
        let mut command = Command::new(program);
        command.args(args);
        let output = run_with_timeout(&mut command, 20_000)?;
        if !output.status.success() {
            return Err(anyhow!(
                "{} failed: {}",
                program.display(),
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }
}

/// Probe every tool's version command at once. Each of the five probes spawns a
/// process that can take seconds, and the startup report waits for all of them;
/// run in parallel they finish in the time of the slowest. The result is a
/// version per slot, in the fixed row order (FFmpeg, ffprobe, yt-dlp, whisper,
/// Ollama), so the report's ordering never depends on which probe finished
/// first. A slot with no tool resolved stays `None` and spawns nothing.
fn version_probes(inventory: &Inventory) -> Vec<Option<String>> {
    const VERSION_ARGS: &[&str] = &["-version"];
    const YTDLP_VERSION_ARGS: &[&str] = &["--version"];
    const WHISPER_PROBE_ARGS: &[&str] = &["--help"];
    type Probe = Option<(PathBuf, &'static [&'static str])>;
    let probes: [Probe; 5] = [
        inventory
            .ffmpeg
            .found
            .as_ref()
            .map(|hit| (hit.path.clone(), VERSION_ARGS)),
        inventory
            .ffprobe
            .found
            .as_ref()
            .map(|hit| (hit.path.clone(), VERSION_ARGS)),
        inventory
            .yt_dlp
            .found
            .as_ref()
            .map(|hit| (hit.path.clone(), YTDLP_VERSION_ARGS)),
        inventory
            .whisper
            .found
            .as_ref()
            .map(|hit| (hit.path.clone(), WHISPER_PROBE_ARGS)),
        inventory
            .ollama
            .found
            .as_ref()
            .map(|hit| (hit.path.clone(), YTDLP_VERSION_ARGS)),
    ];
    let handles: Vec<_> = probes
        .into_iter()
        .map(|probe| {
            std::thread::spawn(move || match probe {
                Some((path, args)) => version_of(&path, args),
                None => None,
            })
        })
        .collect();
    handles
        .into_iter()
        .map(|handle| handle.join().unwrap_or(None))
        .collect()
}

/// The one place tool rows are built, so the healthy and the broken paths can
/// never drift apart.
fn status_rows(
    inventory: &Inventory,
    llm_endpoint: &str,
    llm_model: &str,
    llm_enabled: bool,
) -> Vec<ToolStatus> {
    let ffmpeg = inventory.ffmpeg.found.as_ref();
    let ffprobe = inventory.ffprobe.found.as_ref();
    let yt_dlp = inventory.yt_dlp.found.as_ref();
    let whisper = inventory.whisper.found.as_ref();
    let ollama = inventory.ollama.found.as_ref();

    let ffmpeg_hint = format!(
        "Bundled by the installer. If it is missing, {}",
        inventory.ffmpeg.diagnostic("ffmpeg")
    );
    let ffprobe_hint = format!(
        "Ships with FFmpeg. If it is missing, {}",
        inventory.ffprobe.diagnostic("ffprobe")
    );

    // The five version probes ran in parallel; the rows below stay in the same
    // order as before and read the finished results by slot.
    let versions = version_probes(inventory);

    vec![
        ToolStatus {
            name: "FFmpeg",
            path: ffmpeg.map(|hit| hit.path.display().to_string()),
            version: versions.first().cloned().flatten(),
            required: true,
            hint: ffmpeg_hint,
            source: ffmpeg.map(|hit| hit.source.label()),
        },
        ToolStatus {
            name: "ffprobe",
            path: ffprobe.map(|hit| hit.path.display().to_string()),
            version: versions.get(1).cloned().flatten(),
            required: true,
            hint: ffprobe_hint,
            source: ffprobe.map(|hit| hit.source.label()),
        },
        ToolStatus {
            name: "yt-dlp",
            path: yt_dlp.map(|hit| hit.path.display().to_string()),
            version: versions.get(2).cloned().flatten(),
            required: false,
            hint: format!(
                "For URL ingest. Bundled by the installer; {}",
                inventory.yt_dlp.diagnostic("yt-dlp")
            ),
            source: yt_dlp.map(|hit| hit.source.label()),
        },
        ToolStatus {
            name: "whisper.cpp",
            path: whisper.map(|hit| hit.path.display().to_string()),
            version: versions
                .get(3)
                .cloned()
                .flatten()
                .map(|_| "found".to_string()),
            required: false,
            hint: format!(
                "Optional: word-level captions. Set CLIPFARM_WHISPER, or drop a build in {}. \
                 Without it clipfarm runs VAD-only.",
                binaries::managed_bin_dir().display()
            ),
            source: whisper.map(|hit| hit.source.label()),
        },
        ToolStatus {
            name: "whisper model",
            path: inventory
                .whisper_model
                .as_ref()
                .map(|path| path.display().to_string()),
            version: None,
            required: false,
            hint: format!(
                "Download ggml-base.en.bin from https://huggingface.co/ggerganov/whisper.cpp \
                 into {} (or set CLIPFARM_WHISPER_MODEL).",
                binaries::managed_model_dir().display()
            ),
            source: inventory.whisper_model.as_ref().map(|_| "managed"),
        },
        ToolStatus {
            name: "Ollama",
            path: ollama.map(|hit| hit.path.display().to_string()),
            version: versions.get(4).cloned().flatten(),
            required: false,
            hint: "Optional: local model server. Install from https://ollama.com/download, \
                   or set CLIPFARM_OLLAMA. clipfarm only talks to loopback."
                .to_string(),
            source: ollama.map(|hit| hit.source.label()),
        },
        ToolStatus {
            name: "local LLM",
            path: if llm_enabled {
                Some(llm_endpoint.to_string())
            } else {
                None
            },
            version: if llm_enabled {
                Some(format!("{llm_model} (local)"))
            } else {
                None
            },
            required: false,
            hint: "Optional. `ollama pull llama3.2`, then enable it in Tuning. Clipfarm only \
                   talks to loopback endpoints."
                .to_string(),
            source: if llm_enabled { Some("config") } else { None },
        },
    ]
}

/// Probe what the resolved FFmpeg can actually do.
pub fn capabilities(inventory: &Inventory) -> Capabilities {
    let Some(ffmpeg) = inventory.ffmpeg.found.as_ref() else {
        return Capabilities::default();
    };
    let hardware_encoder = hardware_encoder_of(&ffmpeg.path).map(|(_id, label)| label.to_string());
    Capabilities {
        ffmpeg_version: version_of(&ffmpeg.path, &["-version"]),
        libass: libass_support(&ffmpeg.path),
        hardware_encoder,
    }
}

/// libass is compiled in, so burned-in captions are possible.
pub fn libass_support(ffmpeg: &Path) -> bool {
    let output = Command::new(ffmpeg)
        .args(["-hide_banner", "-filters"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(output) => String::from_utf8_lossy(&output.stdout).contains(" subtitles "),
        Err(_) => false,
    }
}

/// Best hardware H.264 encoder this machine can open, with a friendly label.
pub fn hardware_encoder_of(ffmpeg: &Path) -> Option<(&'static str, &'static str)> {
    let output = Command::new(ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let list = String::from_utf8_lossy(&output.stdout);
    let candidates: [(&str, &str); 4] = [
        ("h264_videotoolbox", "VideoToolbox (macOS)"),
        ("h264_nvenc", "NVENC (NVIDIA)"),
        ("h264_qsv", "Quick Sync (Intel)"),
        ("h264_amf", "AMF (AMD)"),
    ];
    candidates
        .into_iter()
        .find(|(encoder, _)| list.contains(encoder))
        .and_then(|(encoder, label)| {
            if encoder_is_usable(ffmpeg, encoder) {
                Some((encoder, label))
            } else {
                None
            }
        })
}

fn encoder_is_usable(ffmpeg: &Path, encoder: &str) -> bool {
    // One frame, one pixel, one second, explicit parameters. Failures here (not
    // just missing encoder entries) mean this machine cannot use that encoder.
    let output = Command::new(ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=16x16:rate=1:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=1000:sample_rate=8000:duration=1",
            "-c:v",
            encoder,
            "-preset",
            "fast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
            "-t",
            "1",
            "pipe:1",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .output();
    match output {
        Ok(out) => out.status.success(),
        Err(_) => false,
    }
}

fn version_of(program: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new(program);
    command.args(args);
    let output = run_with_timeout(&mut command, 10_000).ok()?;
    let text = if output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stderr).to_string()
    } else {
        String::from_utf8_lossy(&output.stdout).to_string()
    };
    text.lines()
        .next()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
}

/// Resolve a tool by name and give a helpful error when it is missing.
pub fn require_tool(program: &str) -> Result<PathBuf> {
    which(program).ok_or_else(|| {
        anyhow!(
            "`{program}` is not installed or not on PATH. Run `clipfarm doctor` for install hints."
        )
    })
}

/// Capture-friendly wrapper for a binary's family (used in tests and diagnostics).
pub fn binary_family(path: &Path) -> String {
    path.file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown".into())
        .to_ascii_lowercase()
}

/// Convenience for building a command with a working directory.
pub fn command_in(dir: &Path, program: &Path) -> Command {
    let mut command = Command::new(program);
    command.current_dir(dir);
    command
}

#[allow(dead_code)]
fn _assert_context_is_used() -> Result<()> {
    std::fs::metadata(".").context("metadata")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_families_strip_the_triple_suffix() {
        assert_eq!(
            binary_family(Path::new("/usr/bin/ffmpeg")),
            "ffmpeg".to_string()
        );
        assert_eq!(
            binary_family(Path::new("/opt/clipfarm/yt-dlp_macos")),
            "yt-dlp_macos".to_string()
        );
    }

    #[test]
    fn sources_map_onto_ui_labels() {
        assert_eq!(ToolSource::from(BinarySource::Bundled).label(), "bundled");
        assert_eq!(ToolSource::from(BinarySource::Managed).label(), "managed");
        assert_eq!(ToolSource::from(BinarySource::Override).label(), "config");
        assert_eq!(ToolSource::from(BinarySource::Path).label(), "PATH");
    }

    #[test]
    fn a_missing_tool_explains_itself() {
        let lookup = Lookup::default();
        let message = lookup.diagnostic("ffmpeg");
        assert!(message.contains("ffmpeg"));
        assert!(message.contains("CLIPFARM_FFMPEG"));
    }
}
