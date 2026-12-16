use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::binaries::{self, Lookup};
use crate::project::data_dir;
use crate::util::write_atomic;

/// Persistent, user-editable configuration. Every path is optional: unset means
/// "let the resolver look", which checks the copy bundled by the installer, then
/// `<data>/bin`, then `PATH`. Verified managed yt-dlp updates are the exception:
/// they take precedence over the bundled copy. Nothing here needs a cloud account.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default)]
    pub ffmpeg: Option<PathBuf>,
    #[serde(default)]
    pub ffprobe: Option<PathBuf>,
    #[serde(default)]
    pub yt_dlp: Option<PathBuf>,
    #[serde(default)]
    pub whisper_cli: Option<PathBuf>,
    #[serde(default)]
    pub whisper_model: Option<PathBuf>,
    /// Optional portable Ollama binary. Ollama is normally a machine-wide
    /// service on loopback; this only exists so a bundled copy can win.
    #[serde(default)]
    pub ollama: Option<PathBuf>,
    /// The palette clipfarm last used. `None` means the dark room, which is the
    /// default the screenshots and the product were designed in.
    #[serde(default)]
    pub dark: Option<bool>,
    /// Follow the operating system while retaining the last explicit light/dark choice.
    #[serde(default)]
    pub follow_system_theme: bool,
    /// The app's last export quality preset: high, balanced, or small.
    #[serde(default = "default_export_preset")]
    pub export_preset: String,
    /// Local-only assistant. Any non-loopback endpoint is rejected at call time.
    #[serde(default = "default_llm_endpoint")]
    pub llm_endpoint: String,
    #[serde(default = "default_llm_model")]
    pub llm_model: String,
    #[serde(default)]
    pub llm_enabled: bool,

    /// If true, the app may record coarse, local-only usage events described in
    /// the observation design doc. Off by default. No network, no content, no
    /// identity.
    #[serde(default)]
    pub observe_enabled: bool,
    /// Disable egui's animated transitions and programmatic scroll animation.
    #[serde(default)]
    pub reduced_motion: bool,
    /// The room opened last, so a relaunch lands where the work is. `--screen`
    /// still wins for a scripted launch; an unknown value opens the farm.
    #[serde(default)]
    pub screen: Option<String>,
    /// The palette commands run most recently, newest last, so the one someone
    /// repeats is a keystroke away after a restart too. Unknown labels are
    /// ignored by the palette, so a stale entry cannot break it.
    #[serde(default)]
    pub palette_recent: Vec<String>,
}

fn default_llm_endpoint() -> String {
    "http://127.0.0.1:11434".to_string()
}

fn default_llm_model() -> String {
    "llama3.2".to_string()
}

fn default_export_preset() -> String {
    "balanced".to_string()
}

/// A hand-edited or older config may name a preset this build does not know;
/// the quality selector falls back instead of exporting at a surprise setting.
fn sanitize_export_preset(preset: String) -> String {
    match preset.as_str() {
        "high" | "balanced" | "small" => preset,
        _ => default_export_preset(),
    }
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            ffmpeg: None,
            ffprobe: None,
            yt_dlp: None,
            whisper_cli: None,
            whisper_model: None,
            ollama: None,
            dark: None,
            follow_system_theme: false,
            export_preset: default_export_preset(),
            llm_endpoint: default_llm_endpoint(),
            llm_model: default_llm_model(),
            llm_enabled: false,
            observe_enabled: false,
            reduced_motion: false,
            screen: None,
            palette_recent: Vec::new(),
        }
    }
}

/// First environment variable in `names` that holds a path.
fn env_path(names: &[&str]) -> Option<PathBuf> {
    names
        .iter()
        .copied()
        .find_map(std::env::var_os)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

impl AppConfig {
    pub fn path() -> PathBuf {
        data_dir().join("config.json")
    }

    /// Load config, apply environment overrides, and never fail: a corrupt config
    /// should not stop someone from editing video.
    pub fn load() -> Self {
        let mut config: AppConfig = std::fs::read_to_string(Self::path())
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();

        // The bare name and the `_PATH` spelling both work, so a shell profile
        // that already exports either keeps working.
        if let Some(value) = env_path(&["CLIPFARM_FFMPEG", "CLIPFARM_FFMPEG_PATH"]) {
            config.ffmpeg = Some(value);
        }
        if let Some(value) = env_path(&["CLIPFARM_FFPROBE", "CLIPFARM_FFPROBE_PATH"]) {
            config.ffprobe = Some(value);
        }
        if let Some(value) = env_path(&["CLIPFARM_YTDLP", "CLIPFARM_YTDLP_PATH"]) {
            config.yt_dlp = Some(value);
        }
        if let Some(value) = env_path(&["CLIPFARM_WHISPER", "CLIPFARM_WHISPER_PATH"]) {
            config.whisper_cli = Some(value);
        }
        if let Some(value) = env_path(&["CLIPFARM_WHISPER_MODEL"]) {
            config.whisper_model = Some(value);
        }
        if let Some(value) = env_path(&["CLIPFARM_OLLAMA", "CLIPFARM_OLLAMA_PATH"]) {
            config.ollama = Some(value);
        }
        if let Ok(value) = std::env::var("OLLAMA_HOST") {
            if !value.trim().is_empty() {
                config.llm_endpoint = if value.starts_with("http") {
                    value
                } else {
                    format!("http://{value}")
                };
            }
        }
        if let Ok(value) = std::env::var("CLIPFARM_LLM_MODEL") {
            config.llm_model = value;
        }
        config.export_preset = sanitize_export_preset(config.export_preset);
        config
    }

    pub fn save(&self) -> anyhow::Result<()> {
        write_atomic(&Self::path(), &serde_json::to_string_pretty(self)?)
    }

    /// Resolve FFmpeg: explicit override, bundled copy, `<data>/bin`, then PATH.
    /// A configured path that no longer exists stays in the `Lookup`, so
    /// `clipfarm doctor` can say that the override is stale.
    pub fn locate_ffmpeg(&self) -> Lookup {
        binaries::locate("ffmpeg", self.ffmpeg.clone())
    }

    /// Resolve ffprobe. It ships beside FFmpeg, so the directory of the FFmpeg
    /// that was actually resolved is searched before the managed folder and
    /// PATH. That is what makes a bundled or portable pair work.
    pub fn locate_ffprobe(&self) -> Lookup {
        let mut extra: Vec<PathBuf> = Vec::new();
        if let Some(ffmpeg) = self.locate_ffmpeg().found {
            if let Some(dir) = ffmpeg.path.parent() {
                extra.push(dir.to_path_buf());
            }
        }
        binaries::locate_with_extra("ffprobe", self.ffprobe.clone(), &extra)
    }

    /// A verified managed update takes precedence over the installer-bundled copy.
    pub fn locate_ytdlp(&self) -> Lookup {
        binaries::locate_managed_first("yt-dlp", self.yt_dlp.clone())
    }

    /// whisper.cpp has shipped under several executable names; all of them count.
    pub fn locate_whisper(&self) -> Lookup {
        let lookup = binaries::locate("whisper-cli", self.whisper_cli.clone());
        if lookup.found.is_some() {
            return lookup;
        }
        for name in ["whisper-cpp", "whisper.cpp", "main"] {
            let candidate = binaries::locate(name, None);
            if candidate.found.is_some() {
                let mut tried = lookup.tried.clone();
                tried.extend(candidate.tried.iter().cloned());
                return Lookup {
                    found: candidate.found,
                    tried,
                };
            }
        }
        lookup
    }

    pub fn locate_ollama(&self) -> Lookup {
        binaries::locate("ollama", self.ollama.clone())
    }

    pub fn resolve_ffmpeg(&self) -> Option<PathBuf> {
        self.locate_ffmpeg().found.map(|hit| hit.path)
    }

    pub fn resolve_ffprobe(&self) -> Option<PathBuf> {
        self.locate_ffprobe().found.map(|hit| hit.path)
    }

    pub fn resolve_ytdlp(&self) -> Option<PathBuf> {
        self.locate_ytdlp().found.map(|hit| hit.path)
    }

    pub fn resolve_whisper(&self) -> Option<PathBuf> {
        self.locate_whisper().found.map(|hit| hit.path)
    }

    pub fn resolve_ollama(&self) -> Option<PathBuf> {
        self.locate_ollama().found.map(|hit| hit.path)
    }

    /// Whisper weights: an explicit path, then the first `ggml-*.bin` in
    /// `<data>/models`, preferring English-only and smaller models.
    pub fn resolve_whisper_model(&self) -> Option<PathBuf> {
        if let Some(path) = self.whisper_model.clone().filter(|path| path.is_file()) {
            return Some(path);
        }
        let mut candidates: Vec<PathBuf> = match std::fs::read_dir(binaries::managed_model_dir()) {
            Ok(entries) => entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    let is_model = path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .map(|name| name.starts_with("ggml") && name.ends_with(".bin"))
                        .unwrap_or(false);
                    path.is_file() && is_model
                })
                .collect(),
            Err(_) => Vec::new(),
        };
        candidates.sort();
        candidates.sort_by_key(|path| {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default();
            (!name.contains(".en."), name.len())
        });
        candidates.into_iter().next()
    }

    /// Only loopback endpoints are allowed. This is the zero-cost guarantee: no
    /// inference request can be pointed at a paid API by accident.
    pub fn llm_allowed(&self) -> bool {
        self.llm_enabled && is_loopback(&self.llm_endpoint)
    }
}

pub fn is_loopback(endpoint: &str) -> bool {
    let endpoint = endpoint.trim().to_ascii_lowercase();
    let Some(rest) = endpoint
        .strip_prefix("http://")
        .or_else(|| endpoint.strip_prefix("https://"))
    else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        match stripped.split(']').next() {
            Some(inner) => format!("[{inner}]"),
            None => return false,
        }
    } else {
        authority
            .rsplit_once(':')
            .map(|(host, _port)| host)
            .unwrap_or(authority)
            .to_string()
    };
    matches!(
        host.as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "0.0.0.0"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_guard_rejects_the_cloud() {
        assert!(is_loopback("http://127.0.0.1:11434"));
        assert!(is_loopback("http://localhost:1234"));
        assert!(!is_loopback("https://api.openai.com"));
        assert!(!is_loopback("http://127.0.0.1.evil.example"));
        assert!(!is_loopback("https://localhost.evil.example"));
        assert!(!is_loopback("ftp://127.0.0.1"));
    }

    #[test]
    fn llm_disabled_by_default() {
        let config = AppConfig::default();
        assert!(!config.llm_allowed());
        assert!(!config.follow_system_theme);
        assert_eq!(config.export_preset, "balanced");
    }

    #[test]
    fn unknown_export_presets_fall_back_to_balanced() {
        assert_eq!(sanitize_export_preset("high".into()), "high");
        assert_eq!(sanitize_export_preset("small".into()), "small");
        assert_eq!(sanitize_export_preset("ultra".into()), "balanced");
        assert_eq!(sanitize_export_preset(String::new()), "balanced");
    }

    #[test]
    fn staged_names_include_expected_triples() {
        let names = crate::binaries::staged_names("ffmpeg");
        assert!(names.contains(&"ffmpeg-x86_64-unknown-linux-gnu".to_string()));
        assert!(names.contains(&"ffmpeg-x86_64-apple-darwin".to_string()));
    }
}
