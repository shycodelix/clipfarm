//! The `share` command is a contract: scripts read its JSON, so this pins it.
//!
//! It runs the real binary against a fixture project in a temporary data
//! directory, which is the closest this repo gets to an end-to-end CLI test
//! without FFmpeg.

use clipfarm_core::model::{Clip, ClipSettings, ClipStatus, Niche, Platform};
use clipfarm_core::project::{new_project, save_project};
use std::process::Command;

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
    }
}

#[test]
fn share_json_prints_the_trimmed_copy() {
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

    std::env::remove_var("CLIPFARM_HOME");
    std::fs::remove_dir_all(home).ok();
}
