//! Deterministic lookup for the external tools clipfarm orchestrates.
//!
//! Every job spawns `ffmpeg`, `ffprobe`, `yt-dlp`, whisper.cpp or Ollama, so a
//! miss has to be explainable rather than fatal half-way through a clip. Most
//! tools resolve in this order:
//!
//! 1. an explicit override — `CLIPFARM_FFMPEG` (or `…_PATH`) and friends, or the
//!    matching field from `config.json`;
//! 2. a copy bundled inside the installed app;
//! 3. the app's managed sidecar directory, `<data>/bin`;
//! 4. the system `PATH`.
//!
//! `yt-dlp` is the deliberate exception: after an explicit override, its verified
//! managed update is checked before the bundled copy, so `update-ytdlp` works in
//! an installed app without modifying installer-owned files.
//!
//! Bundled files are staged as `<name>-<target-triple>[.exe]` next to the app
//! binary (macOS: `clipfarm.app/Contents/MacOS/`; Windows: the install root;
//! Linux: `/usr/bin`). The bundled directory is scanned instead of guessed: any
//! file called `ffmpeg` or starting with `ffmpeg-` counts, so a new target triple or a
//! portable drop-in needs no code change. Every candidate that was tried is
//! recorded, which is what `clipfarm doctor` and the Tuning screen print when a
//! tool is missing.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::project::data_dir;

/// Where a resolved binary came from. The variants are also the search order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum BinarySource {
    /// An explicit `CLIPFARM_*` override or a path typed into Tuning.
    Override,
    /// A copy shipped inside the installed app by the installer.
    Bundled,
    /// A copy in the app's managed sidecar directory, `<data>/bin`.
    Managed,
    /// A copy found on the system `PATH`.
    Path,
}

impl BinarySource {
    /// Short label shown next to a tool in Tuning and `clipfarm doctor`.
    pub fn label(self) -> &'static str {
        match self {
            BinarySource::Override => "override",
            BinarySource::Bundled => "bundled",
            BinarySource::Managed => "managed",
            BinarySource::Path => "PATH",
        }
    }
}

/// A binary that was found, and where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Located {
    pub path: PathBuf,
    pub source: BinarySource,
}

/// The result of one lookup: the hit (if any) and every path that was checked.
#[derive(Debug, Clone, Default)]
pub struct Lookup {
    pub found: Option<Located>,
    pub tried: Vec<PathBuf>,
}

impl Lookup {
    pub fn path(&self) -> Option<&Path> {
        self.found.as_ref().map(|hit| hit.path.as_path())
    }

    /// The directories that were searched, in order and without duplicates.
    pub fn directories(&self) -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = Vec::new();
        for candidate in &self.tried {
            let dir = candidate
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| candidate.clone());
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
        dirs
    }

    /// An actionable sentence for a missing tool: what was looked for, where,
    /// and how to fix it. Used by `clipfarm doctor`, the app's preflight banner
    /// and the errors `Tools::discover` returns.
    pub fn diagnostic(&self, program: &str) -> String {
        let dirs = self.directories();
        let shown = if dirs.is_empty() {
            "no locations".to_string()
        } else {
            dirs.iter()
                .take(5)
                .map(|dir| dir.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        };
        let fix = match env_var(program) {
            Some(name) => format!("reinstall clipfarm, or set {name}=/path/to/{program}"),
            None => "reinstall clipfarm, or put it on PATH".to_string(),
        };
        format!(
            "`{program}` was not found. Looked in {shown}{}. {fix} (run `clipfarm doctor` for the full list).",
            if dirs.len() > 5 {
                format!(" and {} more", dirs.len() - 5)
            } else {
                String::new()
            }
        )
    }
}

/// `<data>/bin`: the folder clipfarm manages itself (a portable drop-in, or a
/// binary the user staged by hand).
pub fn managed_bin_dir() -> PathBuf {
    data_dir().join("bin")
}

/// `<data>/models`: whisper.cpp weights and other local model files.
pub fn managed_model_dir() -> PathBuf {
    data_dir().join("models")
}

/// Directories that belong to the installed app, most specific first.
pub fn bundled_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut remember = |dir: PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    if let Some(exec) = current_exe() {
        if let Some(app) = app_bundle_dir(&exec) {
            remember(app.join("Contents/MacOS"));
            remember(app.join("Contents/Resources/bin"));
        }
        if let Some(dir) = exec.parent() {
            remember(dir.to_path_buf());
            remember(dir.join("binaries"));
            remember(dir.join("bin"));
        }
    }
    dirs
}

/// Resolve a tool with the default search path for this process.
pub fn locate(program: &str, override_path: Option<PathBuf>) -> Lookup {
    locate_with_extra(program, override_path, &[])
}

/// Resolve a tool with its managed copy ahead of the bundled copy. Used for
/// verified updates that must take effect without replacing installer files.
pub fn locate_managed_first(program: &str, override_path: Option<PathBuf>) -> Lookup {
    locate_managed_first_in(
        program,
        override_path,
        &bundled_dirs(),
        &[managed_bin_dir()],
        std::env::var_os("PATH"),
    )
}

/// Injectable form of `locate_managed_first` for resolver tests.
pub fn locate_managed_first_in(
    program: &str,
    override_path: Option<PathBuf>,
    bundled: &[PathBuf],
    managed: &[PathBuf],
    path_var: Option<OsString>,
) -> Lookup {
    let preferred = locate_in(program, override_path, &[], &[], managed, None);
    if preferred.found.is_some() {
        return preferred;
    }

    let fallback = locate_in(program, None, bundled, &[], &[], path_var);
    let mut tried = preferred.tried;
    tried.extend(fallback.tried);
    Lookup {
        found: fallback.found,
        tried,
    }
}

/// Resolve a tool, checking `extra` directories between the bundled copies and
/// the managed folder. `ffprobe` uses this to follow the `ffmpeg` it ships with.
pub fn locate_with_extra(
    program: &str,
    override_path: Option<PathBuf>,
    extra: &[PathBuf],
) -> Lookup {
    locate_in(
        program,
        override_path,
        &bundled_dirs(),
        extra,
        &[managed_bin_dir()],
        std::env::var_os("PATH"),
    )
}

/// The resolver with every directory passed in, so tests can pin the whole
/// search path without touching the machine it runs on.
pub fn locate_in(
    program: &str,
    override_path: Option<PathBuf>,
    bundled: &[PathBuf],
    extra: &[PathBuf],
    managed: &[PathBuf],
    path_var: Option<OsString>,
) -> Lookup {
    let mut lookup = Lookup::default();

    if let Some(path) = override_path {
        if path.is_file() {
            lookup.tried.push(path.clone());
            lookup.found = Some(Located {
                path,
                source: BinarySource::Override,
            });
            return lookup;
        }
        lookup.tried.push(path);
    }

    for dir in bundled {
        if let Some(path) = probe_dir(dir, program, &mut lookup.tried) {
            lookup.found = Some(Located {
                path,
                source: BinarySource::Bundled,
            });
            return lookup;
        }
    }

    for dir in extra {
        if let Some(path) = probe_dir(dir, program, &mut lookup.tried) {
            lookup.found = Some(Located {
                path,
                source: label_for(dir, bundled, managed),
            });
            return lookup;
        }
    }

    for dir in managed {
        if let Some(path) = probe_dir(dir, program, &mut lookup.tried) {
            lookup.found = Some(Located {
                path,
                source: BinarySource::Managed,
            });
            return lookup;
        }
    }

    if let Some(value) = path_var {
        for dir in std::env::split_paths(&value) {
            for name in plain_names(program) {
                let candidate = dir.join(&name);
                if candidate.is_file() {
                    lookup.tried.push(candidate.clone());
                    lookup.found = Some(Located {
                        path: candidate,
                        source: BinarySource::Path,
                    });
                    return lookup;
                }
            }
        }
    }

    lookup
}

/// Look for `program` inside one directory: the plain name first, then any
/// `<program>-…` sidecar the installer staged.
fn probe_dir(dir: &Path, program: &str, tried: &mut Vec<PathBuf>) -> Option<PathBuf> {
    for name in plain_names(program) {
        let candidate = dir.join(&name);
        tried.push(candidate.clone());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let mut staged: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !name.starts_with(program) {
                continue;
            }
            let suffix = &name[program.len()..];
            // `ffmpeg-x86_64-unknown-linux-gnu`, `yt-dlp_macos`, …
            if (suffix.starts_with('-') || suffix.starts_with('_')) && path.is_file() {
                staged.push(path);
            }
        }
    }
    staged.sort();
    let found = staged.into_iter().next();
    if let Some(path) = &found {
        tried.push(path.clone());
    }
    found
}

fn label_for(dir: &Path, bundled: &[PathBuf], managed: &[PathBuf]) -> BinarySource {
    if bundled.iter().any(|candidate| dir.starts_with(candidate)) {
        BinarySource::Bundled
    } else if managed.iter().any(|candidate| dir.starts_with(candidate)) {
        BinarySource::Managed
    } else {
        BinarySource::Path
    }
}

/// Names an executable can have on this platform.
pub fn plain_names(program: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![format!("{program}.exe"), program.to_string()]
    } else {
        vec![program.to_string()]
    }
}

/// The `<name>-<target-triple>[.exe]` names the staging script and
/// cargo-packager use for bundled sidecars. The resolver scans for these
/// instead of depending on this list, which keeps a new target triple working
/// without a code change — the list documents the contract and is asserted by
/// the tests.
pub fn staged_names(program: &str) -> Vec<String> {
    const TRIPLES: [&str; 7] = [
        "x86_64-unknown-linux-gnu",
        "aarch64-unknown-linux-gnu",
        "x86_64-pc-windows-msvc",
        "aarch64-pc-windows-msvc",
        "x86_64-apple-darwin",
        "aarch64-apple-darwin",
        "universal-apple-darwin",
    ];
    TRIPLES
        .iter()
        .map(|triple| {
            let exe = if triple.contains("windows") {
                ".exe"
            } else {
                ""
            };
            format!("{program}-{triple}{exe}")
        })
        .collect()
}

/// The environment variable that overrides a tool's path.
pub fn env_var(program: &str) -> Option<&'static str> {
    match program {
        "ffmpeg" => Some("CLIPFARM_FFMPEG"),
        "ffprobe" => Some("CLIPFARM_FFPROBE"),
        "yt-dlp" => Some("CLIPFARM_YTDLP"),
        "whisper-cli" | "whisper.cpp" | "main" => Some("CLIPFARM_WHISPER"),
        "ollama" => Some("CLIPFARM_OLLAMA"),
        _ => None,
    }
}

fn current_exe() -> Option<PathBuf> {
    std::env::current_exe().ok()
}

/// For a macOS app bundle, return the `<name>.app` directory given the running
/// executable path (which lives in `<name>.app/Contents/MacOS/`).
pub fn app_bundle_dir(exec: &Path) -> Option<PathBuf> {
    let macos = exec.parent()?;
    if macos.file_name()?.to_str() != Some("MacOS") {
        return None;
    }
    let contents = macos.parent()?;
    if contents.file_name()?.to_str() != Some("Contents") {
        return None;
    }
    contents.parent().map(Path::to_path_buf)
}

/// Copy a located tool into `<data>/bin`, so it survives the app being moved,
/// reinstalled or upgraded. A tool that is already managed is left alone, and the
/// copy keeps its file name, so the resolver finds it next time.
pub fn adopt(hit: &Located) -> anyhow::Result<Option<PathBuf>> {
    if hit.source == BinarySource::Managed {
        return Ok(Some(hit.path.clone()));
    }
    let Some(name) = hit.path.file_name() else {
        return Ok(None);
    };
    let directory = managed_bin_dir();
    std::fs::create_dir_all(&directory)?;
    let target = directory.join(name);
    if target != hit.path {
        std::fs::copy(&hit.path, &target)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&target)?.permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&target, permissions)?;
        }
    }
    Ok(Some(target))
}

/// Adopt every tool that was found, so a working setup stops depending on where
/// the app happens to live. `clipfarm repair` runs this.
pub fn adopt_all(hits: &[Located]) -> anyhow::Result<Vec<PathBuf>> {
    let mut adopted = Vec::new();
    for hit in hits {
        if let Some(path) = adopt(hit)? {
            adopted.push(path);
        }
    }
    Ok(adopted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_names_use_the_triple_convention() {
        let names = staged_names("ffmpeg");
        assert!(names.contains(&"ffmpeg-x86_64-unknown-linux-gnu".to_string()));
        assert!(names.contains(&"ffmpeg-aarch64-apple-darwin".to_string()));
        assert_eq!(env_var("ffmpeg"), Some("CLIPFARM_FFMPEG"));
        assert_eq!(env_var("ollama"), Some("CLIPFARM_OLLAMA"));
    }

    #[test]
    fn bundles_directory_walk_stops_at_the_app() {
        let exec = PathBuf::from("/Applications/clipfarm.app/Contents/MacOS/clipfarm-app");
        assert_eq!(
            app_bundle_dir(&exec).unwrap(),
            PathBuf::from("/Applications/clipfarm.app")
        );
        assert!(app_bundle_dir(Path::new("/usr/bin/clipfarm")).is_none());
    }
}
