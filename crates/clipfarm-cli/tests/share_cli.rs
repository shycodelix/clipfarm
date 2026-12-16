//! The `share` command is a contract: scripts read its JSON, so this pins it.
//!
//! It runs the real binary against a fixture project in a temporary data
//! directory, which is the closest this repo gets to an end-to-end CLI test
//! without FFmpeg.

use clipfarm_core::model::{
    Clip, ClipSettings, ClipStatus, ExportKind, ExportRecord, Niche, Platform,
};
use clipfarm_core::project::{new_project, save_project};
use std::process::Command;
use std::sync::Mutex;

/// Both tests below move CLIPFARM_HOME for the whole process, so they queue up.
static ENV_LOCK: Mutex<()> = Mutex::new(());

fn clip(title: &str, caption: &str, hashtags: &[&str]) -> Clip {
    Clip {
        id: uuid::Uuid::new_v4(),
        start: 10.0,
        end: 34.0,
        score: 72.0,
        hook: "the money part".to_string(),
        reasons: vec!["platform-length".to_string()],
        title: title.to_string(),
        caption: caption.to_string(),
        hashtags: hashtags.iter().map(|tag| tag.to_string()).collect(),
        captions: Vec::new(),
        settings: ClipSettings::default(),
        status: ClipStatus::Kept,
        thumbnail: None,
        exports: Vec::new(),
        model: None,
        qa: None,
        reframe_reason: None,
        camera_track: None,
    }
}

#[test]
fn share_json_prints_the_trimmed_copy() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let home = std::env::temp_dir().join(format!("clipfarm-share-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("temp home");

    let mut project = new_project(
        "Share fixture",
        Niche::Podcast,
        Platform::TikTok,
        None,
        None,
    );
    project.clips.push(clip(
        "the money part",
        "One line.",
        &["podcast", "two words"],
    ));

    // The library writes into CLIPFARM_HOME, so this process points there before
    // saving, and the child gets the same value.
    std::env::set_var("CLIPFARM_HOME", &home);
    save_project(&mut project).expect("save fixture");

    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["share", &project.id.to_string(), "--json"])
        .env("CLIPFARM_HOME", &home)
        .output()
        .expect("run clipfarm share");
    assert!(
        output.status.success(),
        "clipfarm share failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("share --json prints JSON");
    assert_eq!(value[0]["platform"], "tiktok");
    assert_eq!(value[0]["title"], "the money part");
    assert_eq!(value[0]["caption"], "One line.");
    assert_eq!(value[0]["hashtags"][0], "podcast");
    // "two words" cannot be pasted as one tag, so it is dropped.
    assert_eq!(value[0]["hashtags"].as_array().map(Vec::len), Some(1));
    assert!(value[0]["text"]
        .as_str()
        .expect("text field")
        .contains("#podcast"));

    // An overridden platform changes the budgets; --write with no exports is an
    // empty, well-formed sidecar list rather than an error.
    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args([
            "share",
            &project.id.to_string(),
            "--platform",
            "youtube_shorts",
            "--write",
            "--json",
        ])
        .env("CLIPFARM_HOME", &home)
        .output()
        .expect("run clipfarm share --platform");
    assert!(
        output.status.success(),
        "share --platform failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("overridden share prints JSON");
    assert_eq!(value[0]["platform"], "youtube_shorts");
    assert_eq!(value[0]["sidecars"].as_array().map(Vec::len), Some(0));

    std::env::remove_var("CLIPFARM_HOME");
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn observe_json_reports_an_empty_store_cleanly() {
    let home = std::env::temp_dir().join(format!("clipfarm-observe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("temp home");
    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["observe", "--json"])
        .env("CLIPFARM_HOME", &home)
        .output()
        .expect("run clipfarm observe");
    assert!(
        output.status.success(),
        "clipfarm observe failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("observe --json prints JSON");
    assert_eq!(value["total"], 0);
    assert_eq!(value["dropped_lines"], 0);
    assert_eq!(value["kinds"].as_array().map(Vec::len), Some(0));
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn observe_clear_reports_and_deletes_the_log() {
    let home = std::env::temp_dir().join(format!("clipfarm-observe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("temp home");
    let log = home.join("observe.jsonl");
    std::fs::write(&log, "{\"kind\":\"app_started\"}\nnot json\n").expect("seed log");

    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["observe", "--clear", "--json"])
        .env("CLIPFARM_HOME", &home)
        .output()
        .expect("run clipfarm observe --clear");
    assert!(
        output.status.success(),
        "clipfarm observe --clear failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("observe --clear prints JSON");
    assert_eq!(value["cleared"], true);
    assert_eq!(value["path"], log.display().to_string());
    assert!(!log.exists(), "observe --clear deletes the local log");
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn observe_clear_prints_a_line_without_json() {
    let home = std::env::temp_dir().join(format!("clipfarm-observe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("temp home");
    let log = home.join("observe.jsonl");
    std::fs::write(&log, "{\"kind\":\"app_started\"}\n").expect("seed log");

    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["observe", "--clear"])
        .env("CLIPFARM_HOME", &home)
        .output()
        .expect("run clipfarm observe --clear");
    assert!(
        output.status.success(),
        "clipfarm observe --clear failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(
        text.contains("Local usage data deleted"),
        "the plain path names what it deleted: {text}"
    );
    assert!(text.contains("off by default"), "it stays opt-in: {text}");
    assert!(!log.exists(), "observe --clear deletes the local log");
    std::fs::remove_dir_all(home).ok();
}

#[test]
fn commands_and_flags_stay_advertised() {
    let output = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["commands", "--json"])
        .output()
        .expect("run clipfarm commands");
    assert!(
        output.status.success(),
        "clipfarm commands failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("commands --json prints JSON");
    let share = value
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["command"] == "share"))
        .expect("share is listed");
    assert!(
        !share["about"].as_str().unwrap_or_default().is_empty(),
        "share keeps an about line"
    );
    // Every command is documented, because `commands --json` is the source a
    // script reads instead of parsing `--help` text.
    let rows = value.as_array().expect("commands --json is a list");
    assert!(!rows.is_empty(), "commands --json lists the commands");
    for row in rows {
        assert!(
            !row["about"].as_str().unwrap_or_default().is_empty(),
            "{} keeps an about line",
            row["command"]
        );
    }

    let help = Command::new(env!("CARGO_BIN_EXE_clipfarm"))
        .args(["share", "--help"])
        .output()
        .expect("run clipfarm share --help");
    let text = String::from_utf8_lossy(&help.stdout);
    for flag in [
        "--platform",
        "--clip",
        "--json",
        "--write",
        "--only-exported",
        "--dry-run",
        "--force",
    ] {
        assert!(text.contains(flag), "share --help must list {flag}");
    }
}

#[test]
fn share_write_sidecars_are_conflict_safe() {
    let _guard = ENV_LOCK.lock().expect("env lock");
    let home = std::env::temp_dir().join(format!("clipfarm-share-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&home).expect("temp home");

    let export_dir = home.join("exports");
    std::fs::create_dir_all(&export_dir).expect("export dir");
    let export_path = export_dir.join("clip-01.mp4");
    std::fs::write(&export_path, b"stub export").expect("stub export");

    let mut project = new_project(
        "Share sidecar fixture",
        Niche::Podcast,
        Platform::TikTok,
        None,
        None,
    );
    let mut one = clip("the money part", "One line.", &["podcast"]);
    one.exports.push(ExportRecord {
        path: export_path.clone(),
        kind: ExportKind::Rendered,
        preset: "balanced".to_string(),
        bytes: 1024,
        created_at: chrono::Utc::now(),
    });
    project.clips.push(one);

    std::env::set_var("CLIPFARM_HOME", &home);
    save_project(&mut project).expect("save fixture");

    let sidecar = export_path.with_extension("txt");
    let project_id = project.id.to_string();
    let run = |args: &[&str]| {
        let mut all = vec!["share", project_id.as_str(), "--json"];
        all.extend_from_slice(args);
        Command::new(env!("CARGO_BIN_EXE_clipfarm"))
            .args(&all)
            .env("CLIPFARM_HOME", &home)
            .output()
            .expect("run clipfarm share")
    };

    // The first write lands and the JSON names the sidecar and its status.
    let output = run(&["--write"]);
    assert!(
        output.status.success(),
        "share --write failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("share --json prints JSON");
    assert_eq!(value[0]["sidecars"][0]["status"], "written");
    assert_eq!(
        value[0]["sidecars"][0]["path"],
        sidecar.display().to_string()
    );
    assert!(
        std::fs::read_to_string(&sidecar)
            .expect("sidecar exists")
            .contains("#podcast"),
        "the sidecar carries the post copy"
    );

    // A second write with nothing changed touches nothing.
    let output = run(&["--write"]);
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("second --write prints JSON");
    assert_eq!(value[0]["sidecars"][0]["status"], "current");

    // A hand-edited sidecar is a conflict: --write alone leaves it alone.
    std::fs::write(&sidecar, "hand-edited").expect("edit sidecar");
    let output = run(&["--write"]);
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("conflict run prints JSON");
    assert_eq!(value[0]["sidecars"][0]["status"], "conflict");
    assert_eq!(
        std::fs::read_to_string(&sidecar).expect("sidecar untouched"),
        "hand-edited"
    );

    // A dry run reports the conflict without writing; --force overwrites it.
    let output = run(&["--write", "--dry-run"]);
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("dry run prints JSON");
    assert_eq!(value[0]["sidecars"][0]["status"], "would-conflict");
    let output = run(&["--write", "--force"]);
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).expect("forced run prints JSON");
    assert_eq!(value[0]["sidecars"][0]["status"], "written");
    assert!(
        std::fs::read_to_string(&sidecar)
            .expect("sidecar rewritten")
            .contains("#podcast"),
        "--force overwrites the edited sidecar"
    );

    std::env::remove_var("CLIPFARM_HOME");
    std::fs::remove_dir_all(home).ok();
}
