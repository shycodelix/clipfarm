use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use uuid::Uuid;

use crate::model::{
    Clip, ClipStatus, MediaInfo, Niche, Platform, Project, ProjectSettings, Source, Transcript,
    MAX_CLIP_SECONDS,
};
use crate::util::{ensure_dir, write_atomic};

pub const PROJECT_SCHEMA_VERSION: u32 = 1;

/// Where clipfarm keeps projects and generated media.
pub fn data_dir() -> PathBuf {
    if let Some(value) = std::env::var_os("CLIPFARM_HOME") {
        return PathBuf::from(value);
    }
    dirs::data_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("clipfarm")
}

pub fn projects_dir() -> PathBuf {
    data_dir().join("projects")
}

pub fn project_media_dir(id: Uuid) -> PathBuf {
    data_dir().join("media").join(id.to_string())
}

pub fn new_project(
    name: impl Into<String>,
    niche: Niche,
    platform: Platform,
    source: Option<Source>,
    media: Option<MediaInfo>,
) -> Project {
    let now = Utc::now();
    Project {
        schema_version: PROJECT_SCHEMA_VERSION,
        id: Uuid::new_v4(),
        name: name.into(),
        created_at: now,
        updated_at: now,
        niche,
        platform,
        source,
        media,
        transcript: Transcript::default(),
        clips: Vec::new(),
        settings: ProjectSettings::default(),
        stages: Vec::new(),
        model_record: None,
    }
}

/// Fill in clip defaults so a freshly planned clip is always review-ready.
pub fn attach_clip(mut project: Project, mut clip: Clip) -> Project {
    clip.enforce_cap();
    if clip.end
        > project
            .media
            .as_ref()
            .map(|m| m.duration)
            .unwrap_or(f64::MAX)
    {
        clip.end = project
            .media
            .as_ref()
            .map(|m| m.duration)
            .unwrap_or(clip.end);
    }
    if clip.status == ClipStatus::Planned {
        clip.status = ClipStatus::Kept;
    }
    project.clips.push(clip);
    project.updated_at = Utc::now();
    project
}

pub fn project_path(id: Uuid) -> PathBuf {
    projects_dir().join(format!("{id}.json"))
}

pub fn save_project(project: &mut Project) -> Result<()> {
    project.updated_at = Utc::now();
    for clip in &mut project.clips {
        // The 60s ceiling is enforced on save as well as on export; no code path
        // is allowed to persist an over-long clip.
        clip.enforce_cap();
    }
    let path = project_path(project.id);
    let json = serde_json::to_string_pretty(project).context("Could not serialize project")?;
    write_atomic(&path, &json)
}

fn parse_project_json(text: &str) -> Result<Project> {
    let mut value: serde_json::Value =
        serde_json::from_str(text).context("Invalid project JSON")?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| anyhow!("Project JSON must be an object"))?;
    let version = match object.get("schema_version") {
        None => 0,
        Some(version) => {
            let version = version
                .as_u64()
                .ok_or_else(|| anyhow!("Project schema_version must be a non-negative integer"))?;
            u32::try_from(version).map_err(|_| anyhow!("Project schema_version is too large"))?
        }
    };

    if version > PROJECT_SCHEMA_VERSION {
        return Err(anyhow!(
            "Project schema v{version} is newer than this clipfarm build (v{PROJECT_SCHEMA_VERSION}); update clipfarm before opening it."
        ));
    }

    // Schema v0 predates the explicit version field; its data shape is otherwise v1.
    if version == 0 {
        object.insert("schema_version".into(), PROJECT_SCHEMA_VERSION.into());
    }
    serde_json::from_value(value).context("Project data does not match its schema")
}

pub fn load_project(selector: &str) -> Result<Project> {
    let selector = selector.trim();
    if selector.is_empty() {
        return Err(anyhow!("Give me a project id or a path to a project.json."));
    }
    let direct = Path::new(selector);
    if direct.is_file() {
        let text = std::fs::read_to_string(direct)
            .with_context(|| format!("Could not read {}", direct.display()))?;
        return parse_project_json(&text)
            .with_context(|| format!("{} is not a clipfarm project", direct.display()));
    }
    let projects = list_projects()?;
    if let Some(summary) = projects
        .iter()
        .find(|summary| summary.id.to_string() == selector)
        .or_else(|| {
            projects
                .iter()
                .find(|summary| summary.id.to_string().starts_with(selector))
        })
        .or_else(|| {
            projects
                .iter()
                .find(|summary| summary.name.eq_ignore_ascii_case(selector))
        })
    {
        let path = project_path(summary.id);
        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("Could not read {}", path.display()))?;
        return parse_project_json(&text)
            .with_context(|| format!("{} is not a clipfarm project", path.display()));
    }
    Err(anyhow!(
        "No project matches `{selector}`. Try `clipfarm projects`."
    ))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSummary {
    pub id: Uuid,
    pub name: String,
    pub niche: Niche,
    pub platform: Platform,
    pub clips: usize,
    pub duration: f64,
    pub updated_at: DateTime<Utc>,
}

pub fn list_projects() -> Result<Vec<ProjectSummary>> {
    let dir = projects_dir();
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut summaries = Vec::new();
    for entry in std::fs::read_dir(&dir)?.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(project) = parse_project_json(&text) else {
            continue;
        };
        summaries.push(ProjectSummary {
            id: project.id,
            name: project.name,
            niche: project.niche,
            platform: project.platform,
            clips: project.clips.len(),
            duration: project
                .media
                .as_ref()
                .map(|media| media.duration)
                .unwrap_or(0.0),
            updated_at: project.updated_at,
        });
    }
    summaries.sort_by_key(|a| std::cmp::Reverse(a.updated_at));
    Ok(summaries)
}

/// Project files that could not be read, with the reason. `list_projects` skips
/// them so one damaged file cannot hide the rest of the shelf; this is how that
/// skip gets reported instead of staying invisible.
pub fn unreadable_projects() -> Vec<(PathBuf, String)> {
    let dir = projects_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut broken = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let reason = match std::fs::read_to_string(&path) {
            Ok(text) => match parse_project_json(&text) {
                Ok(_) => continue,
                Err(error) => error.to_string(),
            },
            Err(error) => error.to_string(),
        };
        broken.push((path, reason));
    }
    broken.sort();
    broken
}

/// Move damaged project files into `<data>/quarantine/`, keeping their names, and
/// report how many moved. `clipfarm repair` runs this: a file that cannot be read
/// stops being skipped on every start without being deleted.
pub fn quarantine_unreadable() -> Result<usize> {
    let broken = unreadable_projects();
    if broken.is_empty() {
        return Ok(0);
    }
    let directory = data_dir().join("quarantine");
    std::fs::create_dir_all(&directory)?;
    let mut moved = 0;
    for (path, _reason) in broken {
        let Some(name) = path.file_name() else {
            continue;
        };
        let mut target = directory.join(name);
        let mut attempt = 1;
        while target.exists() {
            target = directory.join(format!("{}.{attempt}", name.to_string_lossy()));
            attempt += 1;
        }
        if std::fs::rename(&path, &target).is_ok() {
            moved += 1;
        }
    }
    Ok(moved)
}

pub fn delete_project(id: Uuid) -> Result<()> {
    let path = project_path(id);
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    let media = project_media_dir(id);
    if media.exists() {
        std::fs::remove_dir_all(media)?;
    }
    Ok(())
}

/// Where exports live. Kept inside the data dir by default so the app never
/// writes into the user's source folders unless they ask for it.
pub fn export_dir(project: &Project) -> PathBuf {
    data_dir()
        .join("exports")
        .join(crate::util::slugify(&project.name, 48))
}

pub fn prepare_export_dir(project: &Project) -> Result<PathBuf> {
    let dir = export_dir(project);
    ensure_dir(&dir)?;
    Ok(dir)
}

/// Per-harvest view state (search, switches, order, frame position). Kept out of
/// the project JSON so the project schema stays the durable thing.
pub fn view_dir() -> PathBuf {
    data_dir().join("views")
}

/// Preview files eligible for pruning, with their sizes. A cutoff keeps newer
/// files; projects, downloaded media and exports are never included.
pub fn preview_files_before(cutoff: Option<SystemTime>) -> Vec<(PathBuf, u64)> {
    let directory = data_dir().join("previews");
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let metadata = std::fs::symlink_metadata(&path).ok()?;
            if !metadata.is_file() {
                return None;
            }
            let modified = metadata.modified().ok()?;
            if cutoff.is_some_and(|cutoff| modified > cutoff) {
                return None;
            }
            Some((path, metadata.len()))
        })
        .collect()
}

/// Delete eligible preview files, returning `(files removed, bytes reclaimed)`.
pub fn prune_previews_before(cutoff: Option<SystemTime>) -> Result<(usize, u64)> {
    let mut removed = 0usize;
    let mut bytes = 0u64;
    for (path, size) in preview_files_before(cutoff) {
        if std::fs::remove_file(path).is_ok() {
            removed += 1;
            bytes += size;
        }
    }
    Ok((removed, bytes))
}

/// Delete every preview file, returning `(files removed, bytes reclaimed)`.
pub fn prune_previews() -> Result<(usize, u64)> {
    prune_previews_before(None)
}

pub fn clip_budget(project: &Project) -> f64 {
    project.settings.max_clip_seconds.min(MAX_CLIP_SECONDS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ClipSettings, Platform};

    /// CLIPFARM_HOME is process-global; keep env-mutating tests from racing.
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn projects_round_trip() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let unique = format!("/tmp/clipfarm-test-{}", Uuid::new_v4());
        std::env::set_var("CLIPFARM_HOME", &unique);
        let mut project = new_project(
            "Test harvest",
            Niche::Podcast,
            Platform::TikTok,
            None,
            Some(MediaInfo {
                duration: 100.0,
                ..Default::default()
            }),
        );
        save_project(&mut project).expect("save");
        let loaded = load_project(&project.id.to_string()).expect("load");
        assert_eq!(loaded.name, "Test harvest");
        let summaries = list_projects().expect("list");
        assert_eq!(summaries.len(), 1);
        assert!(clone_clip_settings_defaults());
        std::env::remove_var("CLIPFARM_HOME");
        std::fs::remove_dir_all(unique).ok();
    }

    fn clone_clip_settings_defaults() -> bool {
        ClipSettings::default().vertical
    }

    #[test]
    fn a_damaged_project_file_is_reported_rather_than_hidden() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let unique = format!("/tmp/clipfarm-test-{}", Uuid::new_v4());
        std::env::set_var("CLIPFARM_HOME", &unique);
        std::fs::create_dir_all(projects_dir()).expect("projects dir");
        let broken = projects_dir().join(format!("{}.json", Uuid::new_v4()));
        std::fs::write(&broken, "{ not a project").expect("write");
        assert!(list_projects().expect("list").is_empty());
        let reported = unreadable_projects();
        assert_eq!(reported.len(), 1);
        assert_eq!(reported[0].0, broken);
        assert!(!reported[0].1.is_empty());
        std::env::remove_var("CLIPFARM_HOME");
        std::fs::remove_dir_all(unique).ok();
    }

    #[test]
    fn legacy_project_without_schema_version_is_migrated_in_memory() {
        let project = new_project("Legacy", Niche::Podcast, Platform::TikTok, None, None);
        let id = project.id;
        let mut value = serde_json::to_value(project).expect("serialize project");
        value
            .as_object_mut()
            .expect("project object")
            .remove("schema_version");

        let migrated = parse_project_json(&value.to_string()).expect("migrate legacy project");
        assert_eq!(migrated.schema_version, PROJECT_SCHEMA_VERSION);
        assert_eq!(migrated.id, id);
        assert_eq!(migrated.name, "Legacy");
    }

    #[test]
    fn versionless_project_is_listed_and_not_reported_as_broken() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let unique = format!("/tmp/clipfarm-test-{}", Uuid::new_v4());
        std::env::set_var("CLIPFARM_HOME", &unique);
        let project = new_project("Legacy shelf", Niche::Podcast, Platform::TikTok, None, None);
        let id = project.id;
        let mut value = serde_json::to_value(project).expect("serialize project");
        value
            .as_object_mut()
            .expect("project object")
            .remove("schema_version");
        std::fs::create_dir_all(projects_dir()).expect("projects dir");
        std::fs::write(project_path(id), value.to_string()).expect("write legacy project");

        let summaries = list_projects().expect("list projects");
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].name, "Legacy shelf");
        assert!(unreadable_projects().is_empty());

        std::env::remove_var("CLIPFARM_HOME");
        std::fs::remove_dir_all(unique).ok();
    }

    #[test]
    fn newer_project_schema_is_rejected_without_downgrading() {
        let error = parse_project_json(r#"{"schema_version":999}"#)
            .expect_err("future schema must not be opened as current");
        assert!(error.to_string().contains("newer than this clipfarm build"));
    }

    #[test]
    fn non_object_project_json_returns_an_error_without_panicking() {
        for text in ["null", "[]", "1", "\"legacy\""] {
            assert!(parse_project_json(text).is_err(), "accepted {text}");
        }
    }

    #[test]
    fn quarantine_moves_damaged_files_out_of_the_shelf() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let temp = tempfile::tempdir().expect("temp dir");
        std::env::set_var("CLIPFARM_HOME", temp.path());
        std::fs::create_dir_all(projects_dir()).expect("projects dir");
        let broken = projects_dir().join(format!("{}.json", Uuid::new_v4()));
        std::fs::write(&broken, "{ not a project").expect("write");

        assert_eq!(quarantine_unreadable().expect("quarantine"), 1);
        assert!(!broken.exists());
        assert!(unreadable_projects().is_empty());
        let parked = data_dir().join("quarantine");
        assert_eq!(
            std::fs::read_dir(&parked)
                .map(|dir| dir.count())
                .unwrap_or(0),
            1
        );
        // A second run has nothing left to move.
        assert_eq!(quarantine_unreadable().expect("empty run"), 0);

        std::env::remove_var("CLIPFARM_HOME");
    }

    #[test]
    fn pruning_previews_respects_the_age_cutoff() {
        use std::time::{Duration, SystemTime};

        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let previous_home = std::env::var_os("CLIPFARM_HOME");
        let temp = tempfile::tempdir().expect("temp dir");
        std::env::set_var("CLIPFARM_HOME", temp.path());
        let previews = data_dir().join("previews");
        std::fs::create_dir_all(&previews).expect("previews dir");
        let cutoff = SystemTime::now() - Duration::from_secs(3600);
        let old_path = previews.join("old.jpg");
        let new_path = previews.join("new.jpg");
        std::fs::write(&old_path, b"old").expect("old preview");
        let old_file = std::fs::OpenOptions::new()
            .write(true)
            .open(&old_path)
            .expect("open old preview");
        old_file
            .set_modified(cutoff - Duration::from_secs(1))
            .expect("age old preview");
        std::fs::write(&new_path, b"new").expect("new preview");

        let candidates = preview_files_before(Some(cutoff));
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].0, old_path);
        assert_eq!(prune_previews_before(Some(cutoff)).unwrap(), (1, 3));
        assert!(!old_path.exists());
        assert!(new_path.exists());

        if let Some(previous_home) = previous_home {
            std::env::set_var("CLIPFARM_HOME", previous_home);
        } else {
            std::env::remove_var("CLIPFARM_HOME");
        }
    }

    #[test]
    fn project_ids_resolve_by_prefix() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let unique = format!("/tmp/clipfarm-test-{}", Uuid::new_v4());
        std::env::set_var("CLIPFARM_HOME", &unique);
        let mut project = new_project("Prefix test", Niche::Gaming, Platform::TikTok, None, None);
        save_project(&mut project).expect("save");
        let prefix = &project.id.to_string()[..8];
        assert_eq!(load_project(prefix).expect("prefix load").id, project.id);
        std::env::remove_var("CLIPFARM_HOME");
        std::fs::remove_dir_all(unique).ok();
    }
}
