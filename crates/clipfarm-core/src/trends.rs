use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::time::Duration;

use crate::model::{CaptionStyle, Niche, Platform};
use crate::project::data_dir;

const MAX_PROFILE_BYTES: usize = 2 * 1024 * 1024;

/// A trend profile is the editing brief clipfarm follows: how fast to cut, how
/// long a clip should be, which hooks are native to the feed, and what hashtags
/// travel with it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrendProfile {
    pub id: String,
    pub niche: Niche,
    pub platform: Platform,
    pub min_seconds: f64,
    pub max_seconds: f64,
    pub cut_every: f64,
    pub caption_style: CaptionStyle,
    pub hook_patterns: Vec<String>,
    pub hashtags: Vec<String>,
    pub notes: String,
    /// Where this profile came from ("bundled" or a user-selected HTTPS feed).
    #[serde(default = "user_feed_source")]
    pub source: String,
    /// Time of the last successful feed refresh, if one exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refreshed_at: Option<DateTime<Utc>>,
}

fn user_feed_source() -> String {
    "user feed".into()
}

/// Bundled profiles are opinionated starting points, not scraped trend data.
/// They encode pacing that works for a niche without pretending to know today's
/// meme. A local feed can override them (see `load_override`).
pub fn profile(niche: Niche, platform: Platform) -> TrendProfile {
    let (cut_every, min_seconds, max_seconds, style, niche_tags, notes): (
        f64,
        f64,
        f64,
        CaptionStyle,
        Vec<&str>,
        &str,
    ) = match niche {
        Niche::Podcast => (
            6.0,
            22.0,
            55.0,
            CaptionStyle::Clean,
            vec!["podcast", "interview", "storytime"],
            "Let the answer land. Cut on breaths, not beats. Hook with the claim, not the intro.",
        ),
        Niche::Gaming => (
            2.2,
            18.0,
            42.0,
            CaptionStyle::Bold,
            vec!["gaming", "gameplay", "clutch"],
            "Open on the action frame. Punch-ins every two seconds; captions shout the callout.",
        ),
        Niche::Fitness => (
            3.4,
            18.0,
            45.0,
            CaptionStyle::Bold,
            vec!["fitness", "gymtok", "formcheck"],
            "Lead with the mistake or the result. One cue per cut, no circuit-style montage.",
        ),
        Niche::Tech => (
            4.8,
            22.0,
            58.0,
            CaptionStyle::Clean,
            vec!["tech", "coding", "buildinpublic"],
            "Show the artifact, then the tradeoff. Keep screen text readable at phone size.",
        ),
        Niche::Comedy => (
            3.6,
            12.0,
            40.0,
            CaptionStyle::Karaoke,
            vec!["comedy", "funny", "standup"],
            "Do not step on the laugh. Cut after the reaction, never before the punchline.",
        ),
        Niche::Education => (
            5.5,
            20.0,
            55.0,
            CaptionStyle::Clean,
            vec!["learnontiktok", "explained", "howto"],
            "One idea per clip. Put the payoff in the first three seconds, then earn it.",
        ),
        Niche::Generic => (
            4.0,
            18.0,
            50.0,
            CaptionStyle::Bold,
            vec!["clips", "highlights", "creator"],
            "Start on the most specific sentence in the clip.",
        ),
    };

    let (min_seconds, max_seconds, platform_tags) = match platform {
        Platform::YoutubeShorts => (
            min_seconds.max(20.0),
            max_seconds.min(58.0),
            vec!["shorts", "youtubeshorts"],
        ),
        Platform::TikTok => (
            min_seconds.max(15.0),
            max_seconds.min(45.0),
            vec!["tiktok", "fyp"],
        ),
        Platform::InstagramReels => (
            min_seconds.max(18.0),
            max_seconds.min(50.0),
            vec!["reels", "instareels"],
        ),
    };

    let mut hashtags: Vec<String> = platform_tags.into_iter().map(String::from).collect();
    hashtags.extend(niche_tags.into_iter().map(String::from));

    TrendProfile {
        id: format!("{}-{}", niche.slug(), platform.slug()),
        niche,
        platform,
        min_seconds,
        max_seconds,
        cut_every,
        caption_style: style,
        hook_patterns: hook_patterns(niche).into_iter().map(String::from).collect(),
        hashtags,
        notes: notes.to_string(),
        source: "bundled".into(),
        refreshed_at: None,
    }
}

fn hook_patterns(niche: Niche) -> [&'static str; 3] {
    match niche {
        Niche::Podcast => [
            "the part where {topic}",
            "nobody warns you about {topic}",
            "{topic}, and it changed everything",
        ],
        Niche::Gaming => [
            "this {topic} play should not work",
            "the {topic} that broke the lobby",
            "{topic} but make it unhinged",
        ],
        Niche::Fitness => [
            "your {topic} is lying to you",
            "fix {topic} in one set",
            "the {topic} mistake everyone makes",
        ],
        Niche::Tech => [
            "{topic}, but measure it first",
            "the {topic} tradeoff nobody benchmarks",
            "i shipped {topic} so you don't have to",
        ],
        Niche::Comedy => [
            "{topic} but it escalates",
            "the {topic} bit that broke me",
            "explaining {topic} with a straight face",
        ],
        Niche::Education => [
            "{topic}, explained in one breath",
            "the {topic} trick you missed",
            "stop memorizing {topic}",
        ],
        Niche::Generic => [
            "the {topic} moment",
            "{topic}, no context",
            "this is your sign to watch {topic}",
        ],
    }
}

pub fn all() -> Vec<TrendProfile> {
    let overrides = load_override();
    all_with_override(overrides.as_deref())
}

/// Return the complete niche/platform matrix using a preloaded override set.
pub fn all_with_override(overrides: Option<&[TrendProfile]>) -> Vec<TrendProfile> {
    let mut profiles = Vec::with_capacity(Niche::ALL.len() * Platform::ALL.len());
    for niche in Niche::ALL {
        for platform in Platform::ALL {
            profiles.push(resolve_with_override(niche, platform, overrides));
        }
    }
    profiles
}

/// Validate a user-provided profile set before it can affect clip planning.
pub fn validate_profiles(profiles: &[TrendProfile]) -> Result<()> {
    if profiles.is_empty() {
        return Err(anyhow!("A trend feed must contain at least one profile"));
    }

    let mut ids = BTreeSet::new();
    let mut combinations = BTreeSet::new();
    for profile in profiles {
        if profile.id.trim().is_empty() || profile.notes.trim().is_empty() {
            return Err(anyhow!("Trend profile ids and notes cannot be empty"));
        }
        if !profile.min_seconds.is_finite()
            || !profile.max_seconds.is_finite()
            || profile.min_seconds < 2.0
            || profile.min_seconds >= profile.max_seconds
            || profile.max_seconds > 60.0
        {
            return Err(anyhow!(
                "Trend profile `{}` must have a minimum below its maximum, between 2 and 60 seconds",
                profile.id
            ));
        }
        if !profile.cut_every.is_finite() || profile.cut_every <= 0.0 {
            return Err(anyhow!(
                "Trend profile `{}` must have a positive cut interval",
                profile.id
            ));
        }
        if profile.hook_patterns.is_empty()
            || profile
                .hook_patterns
                .iter()
                .any(|pattern| pattern.trim().is_empty())
        {
            return Err(anyhow!(
                "Trend profile `{}` must include non-empty hook patterns",
                profile.id
            ));
        }
        if profile.hashtags.is_empty() || profile.hashtags.iter().any(|tag| tag.trim().is_empty()) {
            return Err(anyhow!(
                "Trend profile `{}` must include non-empty hashtags",
                profile.id
            ));
        }
        if !ids.insert(profile.id.trim().to_ascii_lowercase()) {
            return Err(anyhow!("Duplicate trend profile id `{}`", profile.id));
        }
        let combination = format!("{}:{}", profile.niche.slug(), profile.platform.slug());
        if !combinations.insert(combination) {
            return Err(anyhow!(
                "Trend feed has more than one profile for {} on {}",
                profile.niche.label(),
                profile.platform.label()
            ));
        }
    }
    Ok(())
}

fn parse_profiles(text: &str) -> Result<Vec<TrendProfile>> {
    let profiles: Vec<TrendProfile> =
        serde_json::from_str(text).context("Invalid trend feed JSON")?;
    validate_profiles(&profiles)?;
    Ok(profiles)
}

/// Users can provide a JSON array at `<data>/trends.json`; matching profiles
/// override the bundled defaults. Invalid files are reported to callers that can
/// surface the problem, while `load_override` keeps a safe fallback for batch work.
pub fn load_override_result() -> Result<Option<Vec<TrendProfile>>> {
    let path = data_dir().join("trends.json");
    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("Could not read {}", path.display()))
        }
    };
    let mut bytes = Vec::new();
    file.by_ref()
        .take((MAX_PROFILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .with_context(|| format!("Could not read {}", path.display()))?;
    if bytes.len() > MAX_PROFILE_BYTES {
        return Err(anyhow!("Trend profile file exceeds the 2 MiB size limit"))
            .with_context(|| format!("Invalid trend profiles in {}", path.display()));
    }
    let text = std::str::from_utf8(&bytes)
        .with_context(|| format!("Trend profiles in {} must be UTF-8", path.display()))?;
    parse_profiles(text)
        .map(Some)
        .with_context(|| format!("Invalid trend profiles in {}", path.display()))
}

/// Load valid local profiles, falling back silently when an override is invalid.
pub fn load_override() -> Option<Vec<TrendProfile>> {
    load_override_result().ok().flatten()
}

/// Parse and validate a local feed file for previewing on the desk. Nothing is
/// saved: this is the same validation and the same 2 MiB cap the saved override
/// has, without touching `<data>/trends.json`.
pub fn preview_file(path: &std::path::Path) -> Result<Vec<TrendProfile>> {
    let metadata =
        std::fs::metadata(path).with_context(|| format!("Could not read {}", path.display()))?;
    if metadata.len() > MAX_PROFILE_BYTES as u64 {
        return Err(anyhow!("Trend profile file exceeds the 2 MiB size limit"));
    }
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("Could not read {}", path.display()))?;
    parse_profiles(&text)
}

fn feed_identity(url: &str) -> Result<String> {
    let authority = url
        .split_once("://")
        .map(|(_, remainder)| remainder)
        .unwrap_or_default()
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host = authority.rsplit('@').next().unwrap_or_default();
    let identity = host
        .chars()
        .filter(|character| !character.is_control())
        .take(255)
        .collect::<String>();
    if identity.is_empty() {
        return Err(anyhow!("Trend feed URL must include a host"));
    }
    Ok(identity)
}

/// The last failed feed refresh. A failed refresh leaves the previous override in
/// place, so this records when and why the feed went stale instead of the desk
/// only ever showing the last success.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FeedFailure {
    pub at: DateTime<Utc>,
    pub message: String,
}

fn failure_path(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join("trends.last-error.json")
}

fn read_failure(dir: &std::path::Path) -> Option<FeedFailure> {
    let text = std::fs::read_to_string(failure_path(dir)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_failure(dir: &std::path::Path, failure: &FeedFailure) -> Result<()> {
    let json = serde_json::to_string_pretty(failure)?;
    crate::util::write_atomic(&failure_path(dir), &json)
}

/// The last failed refresh from this machine, if one happened.
pub fn last_failure() -> Option<FeedFailure> {
    read_failure(&data_dir())
}

/// The default feed response timeout, in seconds.
pub const DEFAULT_FEED_TIMEOUT_SECS: u64 = 30;

/// A caller-chosen timeout, clamped so a typo cannot pin a runner for an hour
/// or time out a healthy feed mid-read.
fn bounded_timeout(secs: u64) -> u64 {
    secs.clamp(5, 120)
}

/// Fetch a user-selected HTTPS feed and atomically replace the local override.
///
/// A stop the user asked for returns `cancel::Cancelled` before any request is
/// made, is not recorded as a feed failure, and leaves the saved profiles — the
/// last good feed — exactly as they were. A real failure also leaves the saved
/// profiles untouched; it is recorded beside them so the desk can say the feed
/// went stale instead of looking freshly fetched.
pub fn refresh_from_url(url: &str) -> Result<usize> {
    refresh_from_url_with_timeout(url, DEFAULT_FEED_TIMEOUT_SECS)
}

/// [`refresh_from_url`] with a caller-chosen response timeout, for a scheduled
/// job on a slow host. The connect timeout is a quarter of it, capped at 8s.
pub fn refresh_from_url_with_timeout(url: &str, timeout_secs: u64) -> Result<usize> {
    let timeout_secs = bounded_timeout(timeout_secs);
    let url = url.trim();
    if !url.to_ascii_lowercase().starts_with("https://") {
        return Err(anyhow!("Trend feeds must use HTTPS"));
    }
    crate::cancel::check()?;
    let result = fetch_and_store(url, timeout_secs);
    let cancelled = matches!(&result, Err(error) if crate::cancel::is_cancel(error));
    match &result {
        Ok(_) => {
            let _ = std::fs::remove_file(failure_path(&data_dir()));
        }
        Err(error) if !cancelled => {
            let failure = FeedFailure {
                at: Utc::now(),
                message: format!("{error:#}"),
            };
            let _ = write_failure(&data_dir(), &failure);
        }
        _ => {}
    }
    result
}

fn fetch_and_store(url: &str, timeout_secs: u64) -> Result<usize> {
    let identity = feed_identity(url)?;

    let agent = ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .https_only(true)
            .timeout_global(Some(Duration::from_secs(timeout_secs)))
            .timeout_connect(Some(Duration::from_secs((timeout_secs / 4).clamp(2, 8))))
            .build(),
    );
    let mut response = agent
        .get(url)
        .call()
        .context("Could not fetch the trend feed")?;
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take((MAX_PROFILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .context("Could not read the trend feed")?;
    if bytes.len() > MAX_PROFILE_BYTES {
        return Err(anyhow!("Trend feed exceeds the 2 MiB size limit"));
    }

    let text = std::str::from_utf8(&bytes).context("Trend feed must be UTF-8 JSON")?;
    let mut profiles = parse_profiles(text)?;
    let refreshed_at = Utc::now();
    for profile in &mut profiles {
        profile.source = format!("HTTPS feed ({identity})");
        profile.refreshed_at = Some(refreshed_at);
    }
    save_override(&profiles)?;
    Ok(profiles.len())
}

pub fn resolve(niche: Niche, platform: Platform) -> TrendProfile {
    let overrides = load_override();
    resolve_with_override(niche, platform, overrides.as_deref())
}

/// Resolve a profile from a preloaded override set, falling back to bundled data.
pub fn resolve_with_override(
    niche: Niche,
    platform: Platform,
    overrides: Option<&[TrendProfile]>,
) -> TrendProfile {
    overrides
        .and_then(|profiles| {
            profiles
                .iter()
                .find(|candidate| candidate.niche == niche && candidate.platform == platform)
        })
        .cloned()
        .unwrap_or_else(|| profile(niche, platform))
}

pub fn save_override(profiles: &[TrendProfile]) -> Result<()> {
    validate_profiles(profiles)?;
    let path = data_dir().join("trends.json");
    let json = serde_json::to_string_pretty(profiles)?;
    crate::util::write_atomic(&path, &json)
        .with_context(|| format!("Could not write {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_combo_fits_the_ceiling() {
        for profile in all() {
            assert!(profile.max_seconds <= 60.0);
            assert!(profile.min_seconds < profile.max_seconds);
            assert!(!profile.hook_patterns.is_empty());
            assert!(profile.hashtags.len() >= 3);
        }
    }

    #[test]
    fn rejects_invalid_and_duplicate_trend_profiles() {
        let mut invalid = profile(Niche::Podcast, Platform::TikTok);
        invalid.max_seconds = 61.0;
        assert!(validate_profiles(&[invalid]).is_err());

        let first = profile(Niche::Podcast, Platform::TikTok);
        let duplicate = profile(Niche::Podcast, Platform::TikTok);
        assert!(validate_profiles(&[first, duplicate]).is_err());
        assert!(validate_profiles(&[]).is_err());
    }

    #[test]
    fn accepts_a_partial_set_of_unique_profiles() {
        let profiles = [
            profile(Niche::Podcast, Platform::TikTok),
            profile(Niche::Gaming, Platform::YoutubeShorts),
        ];
        assert!(validate_profiles(&profiles).is_ok());
    }

    #[test]
    fn feed_profiles_without_a_source_are_marked_as_user_feed() {
        let mut value = serde_json::to_value(profile(Niche::Podcast, Platform::TikTok))
            .expect("serialize profile");
        value
            .as_object_mut()
            .expect("profile object")
            .remove("source");

        let parsed: TrendProfile = serde_json::from_value(value).expect("parse feed profile");
        assert_eq!(parsed.source, "user feed");
    }

    #[test]
    fn partial_overrides_fall_back_to_the_bundled_profile() {
        let custom = profile(Niche::Podcast, Platform::TikTok);
        let custom_id = custom.id.clone();
        let profiles = [custom];

        let selected = resolve_with_override(Niche::Podcast, Platform::TikTok, Some(&profiles));
        let fallback =
            resolve_with_override(Niche::Podcast, Platform::InstagramReels, Some(&profiles));

        assert_eq!(selected.id, custom_id);
        assert_eq!(fallback, profile(Niche::Podcast, Platform::InstagramReels));
    }

    #[test]
    fn remote_refresh_rejects_http_before_making_a_request() {
        let error = refresh_from_url("http://example.invalid/trends.json")
            .expect_err("plain HTTP must be rejected");
        assert!(error.to_string().contains("HTTPS"));
    }

    #[test]
    fn a_cancelled_refresh_stops_before_the_network_and_is_not_a_failure() {
        crate::cancel::reset();
        crate::cancel::request();
        let error = refresh_from_url("https://example.invalid/trends.json")
            .expect_err("a cancelled refresh must stop");
        assert!(crate::cancel::is_cancel(&error));
        crate::cancel::reset();
    }

    #[test]
    fn preview_file_validates_without_saving_anything() {
        let temp = tempfile::tempdir().expect("temp dir");
        let path = temp.path().join("draft.json");

        std::fs::write(&path, "[]").expect("empty feed");
        assert!(preview_file(&path).is_err(), "an empty feed is invalid");

        let good = serde_json::to_string(&[profile(Niche::Podcast, Platform::TikTok)])
            .expect("serialize profile");
        std::fs::write(&path, good).expect("valid feed");
        assert_eq!(preview_file(&path).expect("valid").len(), 1);
    }

    #[test]
    fn preview_file_rejects_binary_garbage() {
        let temp = tempfile::tempdir().expect("temp dir");
        let path = temp.path().join("feed.json");
        std::fs::write(&path, [0xFF, 0xFE, 0x00, 0x01]).expect("binary bytes");
        assert!(preview_file(&path).is_err(), "non-UTF-8 feed is refused");
    }

    #[test]
    fn feed_identity_keeps_the_host_and_drops_credentials_and_path() {
        assert_eq!(
            feed_identity("https://creator:secret@example.com:8443/profiles?token=private")
                .unwrap(),
            "example.com:8443"
        );
        assert_eq!(
            feed_identity("HTTPS://example.com/trends.json").unwrap(),
            "example.com"
        );
    }

    #[test]
    fn the_feed_timeout_has_bounds() {
        assert_eq!(bounded_timeout(30), 30);
        assert_eq!(bounded_timeout(1), 5);
        assert_eq!(bounded_timeout(3_600), 120);
    }

    #[test]
    fn a_failed_refresh_is_recorded_beside_the_profile_file() {
        let temp = tempfile::tempdir().expect("temp dir");
        assert!(read_failure(temp.path()).is_none());

        let failure = FeedFailure {
            at: Utc::now(),
            message: "Trend feed exceeds the 2 MiB size limit".into(),
        };
        write_failure(temp.path(), &failure).expect("write failure");
        assert_eq!(read_failure(temp.path()), Some(failure));
    }

    #[test]
    fn tiktok_is_shorter_than_shorts() {
        let shorts = profile(Niche::Podcast, Platform::YoutubeShorts);
        let tiktok = profile(Niche::Podcast, Platform::TikTok);
        assert!(tiktok.max_seconds <= shorts.max_seconds);
    }
}
