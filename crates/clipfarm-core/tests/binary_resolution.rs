//! The resolver decides which copy of a tool a job will spawn. These tests pin
//! the whole search order — override, bundled, managed, PATH — against temp
//! directories, so they pass on a machine with no FFmpeg installed at all.
//!
//! They live next to the engine because "FFmpeg not detected" is a resolver
//! question, not a packaging question: if the order regresses, this fails here
//! instead of on a user's first harvest.

use std::ffi::OsString;
use std::path::Path;

use clipfarm_core::binaries::{locate_in, locate_managed_first_in, plain_names, BinarySource};
use tempfile::TempDir;

fn stage(path: &Path) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("create dir");
    }
    std::fs::write(path, b"#!/bin/sh\nexit 0\n").expect("write");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(path).expect("metadata").permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(path, permissions).expect("chmod");
    }
}

/// The name the tool has on this platform (`ffmpeg` or `ffmpeg.exe`).
fn plain(program: &str) -> String {
    plain_names(program).remove(0)
}

fn path_var(dir: &Path) -> OsString {
    OsString::from(dir.display().to_string())
}

#[test]
fn an_explicit_override_beats_every_other_copy() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");
    let managed = root.path().join("data-bin");
    let override_path = root.path().join("my-ffmpeg");

    stage(&bundled.join("ffmpeg-x86_64-unknown-linux-gnu"));
    stage(&managed.join(plain("ffmpeg")));
    stage(&override_path);

    let lookup = locate_in(
        "ffmpeg",
        Some(override_path.clone()),
        &[bundled],
        &[],
        &[managed],
        None,
    );
    let hit = lookup.found.expect("the override should win");
    assert_eq!(hit.path, override_path);
    assert_eq!(hit.source, BinarySource::Override);
}

#[test]
fn a_bundled_copy_is_found_without_guessing_the_triple() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("Contents/MacOS");
    stage(&bundled.join("ffprobe-aarch64-apple-darwin"));

    let lookup = locate_in(
        "ffprobe",
        None,
        std::slice::from_ref(&bundled),
        &[],
        &[],
        None,
    );
    let hit = lookup.found.expect("the sidecar should be found");
    assert_eq!(hit.source, BinarySource::Bundled);
    assert!(hit.path.starts_with(&bundled));
}

#[test]
fn the_managed_bin_folder_is_the_third_choice() {
    let root = TempDir::new().expect("tempdir");
    let managed = root.path().join("bin");
    stage(&managed.join(plain("yt-dlp")));

    let lookup = locate_in(
        "yt-dlp",
        None,
        &[root.path().join("app")],
        &[],
        std::slice::from_ref(&managed),
        None,
    );
    let hit = lookup.found.expect("the managed copy should be found");
    assert_eq!(hit.source, BinarySource::Managed);
    assert!(hit.path.starts_with(&managed));
}

#[test]
fn path_is_only_the_last_resort() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");
    let bin = root.path().join("usr-bin");
    stage(&bin.join(plain("ffmpeg")));

    let from_path = locate_in(
        "ffmpeg",
        None,
        std::slice::from_ref(&bundled),
        &[],
        &[],
        Some(path_var(&bin)),
    );
    assert_eq!(
        from_path.found.expect("PATH should answer").source,
        BinarySource::Path
    );

    stage(&bundled.join("ffmpeg-x86_64-unknown-linux-gnu"));
    let from_bundle = locate_in("ffmpeg", None, &[bundled], &[], &[], Some(path_var(&bin)));
    assert_eq!(
        from_bundle.found.expect("the bundle should win").source,
        BinarySource::Bundled
    );
}

#[test]
fn a_stale_override_still_falls_through_and_is_reported() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");
    let stale = root.path().join("gone/ffmpeg");
    stage(&bundled.join("ffmpeg-x86_64-unknown-linux-gnu"));

    let lookup = locate_in("ffmpeg", Some(stale.clone()), &[bundled], &[], &[], None);
    assert_eq!(
        lookup.found.expect("the bundle should answer").source,
        BinarySource::Bundled
    );
    assert!(lookup.tried.contains(&stale));
}

#[test]
fn a_miss_names_the_directories_and_the_fix() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");

    let lookup = locate_in(
        "ffmpeg",
        None,
        std::slice::from_ref(&bundled),
        &[],
        &[],
        None,
    );
    assert!(lookup.found.is_none());
    assert!(!lookup.tried.is_empty());

    let message = lookup.diagnostic("ffmpeg");
    assert!(message.contains("CLIPFARM_FFMPEG"), "{message}");
    assert!(
        message.contains(&bundled.display().to_string()),
        "{message}"
    );
    assert!(message.contains("clipfarm doctor"), "{message}");
}

#[test]
fn a_local_build_beats_the_bundled_copy_when_it_is_the_override() {
    // The escape hatch people actually need: a self-built whisper.cpp or FFmpeg
    // in a checkout has to win over whatever the installer shipped.
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");
    let local = root.path().join("build/whisper-cli");
    stage(&bundled.join("whisper-cli-x86_64-unknown-linux-gnu"));
    stage(&local);

    let lookup = locate_in(
        "whisper-cli",
        Some(local.clone()),
        &[bundled],
        &[],
        &[],
        None,
    );
    assert_eq!(lookup.found.expect("local build").path, local);
}

#[test]
fn a_verified_managed_ytdlp_update_precedes_the_bundle_then_falls_back_to_it() {
    let root = TempDir::new().expect("tempdir");
    let bundled = root.path().join("app");
    let managed = root.path().join("data-bin");
    let managed_ytdlp = managed.join(plain("yt-dlp"));
    let bundled_ytdlp = bundled.join("yt-dlp-x86_64-pc-windows-msvc.exe");
    stage(&bundled_ytdlp);
    stage(&managed_ytdlp);

    let updated = locate_managed_first_in(
        "yt-dlp",
        None,
        std::slice::from_ref(&bundled),
        std::slice::from_ref(&managed),
        None,
    );
    let hit = updated.found.expect("managed update should be selected");
    assert_eq!(hit.path, managed_ytdlp);
    assert_eq!(hit.source, BinarySource::Managed);

    std::fs::remove_file(managed.join(plain("yt-dlp"))).expect("remove managed update");
    let fallback = locate_managed_first_in("yt-dlp", None, &[bundled], &[managed], None);
    let hit = fallback
        .found
        .expect("bundled copy should remain a fallback");
    assert_eq!(hit.path, bundled_ytdlp);
    assert_eq!(hit.source, BinarySource::Bundled);
}
