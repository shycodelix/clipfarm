//! Measured QA for a rendered clip: the gate a clip either passes or is
//! handed back with named failures. Nothing here is estimated from intent;
//! loudness and frame colour are measured from the rendered file.

use anyhow::{anyhow, Context, Result};
use std::path::Path;
use std::process::Command;

use crate::model::{Clip, Project, QaReport};
use crate::tools::Tools;

/// WCAG contrast ratio between two sRGB colours, 1.0 (identical) to 21.0.
pub fn contrast_ratio(a: [u8; 3], b: [u8; 3]) -> f64 {
    fn luminance(rgb: [u8; 3]) -> f64 {
        let channel = |value: u8| {
            let c = value as f64 / 255.0;
            if c <= 0.03928 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
    }
    let (lighter, darker) = {
        let (la, lb) = (luminance(a), luminance(b));
        if la >= lb {
            (la, lb)
        } else {
            (lb, la)
        }
    };
    (lighter + 0.05) / (darker + 0.05)
}

/// Contrast of white caption text against the mean colour of the frame area
/// it will sit on. Measured against the frame, never against assumed white.
pub fn caption_contrast(frame_mean_rgb: [u8; 3]) -> f64 {
    contrast_ratio([255, 255, 255], frame_mean_rgb)
}

fn normalise(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Check one clip against its transcript, its captions and (when measured)
/// its rendered loudness/peak/frame contrast.
pub fn check_clip(
    project: &Project,
    clip: &Clip,
    loudness_lufs: Option<f64>,
    peak_dbfs: Option<f64>,
    frame_mean_rgb: Option<[u8; 3]>,
    qa_attempts: u32,
) -> QaReport {
    let mut failures: Vec<String> = Vec::new();

    if clip.duration() > 60.0 + 1e-6 {
        failures.push(format!(
            "clip is {:.1}s, over the 60s ceiling",
            clip.duration()
        ));
    }
    if clip.duration() < 2.0 {
        failures.push(format!("clip is only {:.1}s", clip.duration()));
    }

    let expected_words: Vec<String> = project
        .transcript
        .words_between(clip.start, clip.end)
        .iter()
        .map(|word| normalise(&word.text))
        .filter(|word| !word.is_empty())
        .collect();
    let kept_words: Vec<String> = clip
        .captions
        .iter()
        .flat_map(|caption| caption.words.iter())
        .map(|word| normalise(&word.text))
        .filter(|word| !word.is_empty())
        .collect();
    let expected = expected_words.len();
    let kept = kept_words.len();
    if expected > 0 && (kept as f64) < (expected as f64) * 0.9 {
        failures.push(format!(
            "dropped words: kept {kept} of {expected} transcript words inside the moment (<90%)"
        ));
    }

    // Safe area, measured as the line budget: a caption line wider than the
    // safe box runs under platform chrome or off the frame.
    for caption in &clip.captions {
        if caption.text.chars().count() > 42 {
            failures.push(format!(
                "caption runs off the safe area ({} chars > 42): {}…",
                caption.text.chars().count(),
                caption.text.chars().take(24).collect::<String>()
            ));
            break;
        }
    }

    let target = clip
        .settings
        .loudness_lufs
        .unwrap_or_else(|| project.platform.loudness_target_lufs());
    if let Some(loudness) = loudness_lufs {
        if (loudness - target).abs() > 1.5 {
            failures.push(format!(
                "loudness {loudness:.1} LUFS is off target {target:.1} LUFS by more than 1.5"
            ));
        }
    }
    if let Some(peak) = peak_dbfs {
        if peak > -1.0 {
            failures.push(format!(
                "audio clips: peak {peak:.1} dBFS is above -1.0 dBFS"
            ));
        }
    }

    let contrast = frame_mean_rgb.map(caption_contrast);
    if let Some(value) = contrast {
        if value < 3.0 {
            failures.push(format!(
                "caption contrast {value:.1}:1 against the frame is below 3:1"
            ));
        }
    }

    QaReport {
        passed: failures.is_empty(),
        failures,
        words_expected: expected,
        words_kept: kept,
        loudness_lufs,
        peak_dbfs,
        caption_contrast: contrast,
        qa_attempts,
        measured_at: Some(chrono::Utc::now()),
    }
}

/// Measure integrated loudness and true peak with FFmpeg's loudnorm analysis.
/// Returns `(LUFS, dBTP)`.
pub fn measure_loudness(tools: &Tools, input: &Path) -> Result<(f64, f64)> {
    let output = Command::new(&tools.ffmpeg)
        .args(["-hide_banner", "-nostats", "-i"])
        .arg(input)
        .args([
            "-vn",
            "-af",
            "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json",
            "-f",
            "null",
            "-",
        ])
        .output()
        .with_context(|| format!("Could not run {}", tools.ffmpeg.display()))?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_loudnorm(&stderr)
        .ok_or_else(|| anyhow!("loudnorm produced no measurement for {}", input.display()))
}

pub fn parse_loudnorm(stderr: &str) -> Option<(f64, f64)> {
    let start = stderr.rfind('{')?;
    let end = stderr.rfind('}')?;
    if end <= start {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(&stderr[start..=end]).ok()?;
    let number = |value: &serde_json::Value| -> Option<f64> {
        value
            .as_f64()
            .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
    };
    Some((
        number(value.get("input_i")?)?,
        number(value.get("input_tp")?)?,
    ))
}

/// Mean RGB of a small decode of the clip at `at_seconds` (source time).
pub fn measure_frame_mean(tools: &Tools, input: &Path, at_seconds: f64) -> Option<[u8; 3]> {
    let output = Command::new(&tools.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-ss"])
        .arg(format!("{:.3}", at_seconds.max(0.0)))
        .arg("-i")
        .arg(input)
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=32:18,format=rgb24",
            "-f",
            "rawvideo",
            "-",
        ])
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.len() < 3 {
        return None;
    }
    let mut sums = [0u64; 3];
    let mut count = 0u64;
    for pixel in output.stdout.as_chunks::<3>().0 {
        sums[0] += pixel[0] as u64;
        sums[1] += pixel[1] as u64;
        sums[2] += pixel[2] as u64;
        count += 1;
    }
    if count == 0 {
        return None;
    }
    Some([
        (sums[0] / count) as u8,
        (sums[1] / count) as u8,
        (sums[2] / count) as u8,
    ])
}

/// Normalise a token for the word-survival comparison.
pub fn word_survival(expected: &[String], kept: &[String]) -> f64 {
    if expected.is_empty() {
        return 1.0;
    }
    let kept_set: std::collections::HashSet<&String> = kept.iter().collect();
    let present = expected
        .iter()
        .filter(|word| kept_set.contains(word))
        .count();
    present as f64 / expected.len() as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Caption, Niche, Platform, Transcript, Word};
    use crate::project::new_project;

    #[test]
    fn contrast_is_measured_against_the_frame() {
        assert!(caption_contrast([0, 0, 0]) > 15.0);
        assert_eq!(caption_contrast([255, 255, 255]), 1.0);
        assert!(caption_contrast([200, 200, 200]) < 3.0);
    }

    #[test]
    fn loudnorm_json_is_parsed() {
        let text =
            "noise\n[Parsed_loudnorm] {\n\"input_i\" : \"-14.2\",\n\"input_tp\" : \"-1.8\"\n}\n";
        assert_eq!(parse_loudnorm(text), Some((-14.2, -1.8)));
    }

    fn clip_with(words: &[&str], caption_words: &[&str]) -> (Project, Clip) {
        let mut project = new_project("qa", Niche::Generic, Platform::TikTok, None, None);
        project.transcript = Transcript {
            language: "en".into(),
            words: words
                .iter()
                .enumerate()
                .map(|(i, text)| Word {
                    text: text.to_string(),
                    start: i as f64 * 0.5,
                    end: i as f64 * 0.5 + 0.4,
                    probability: 1.0,
                })
                .collect(),
            duration: 30.0,
        };
        let mut clip = crate::model::Clip {
            id: uuid::Uuid::new_v4(),
            start: 0.0,
            end: 5.0,
            score: 50.0,
            hook: "h".into(),
            reasons: vec![],
            title: "t".into(),
            caption: "".into(),
            hashtags: vec![],
            captions: vec![Caption {
                start: 0.0,
                end: 5.0,
                text: caption_words.join(" "),
                words: caption_words
                    .iter()
                    .enumerate()
                    .map(|(i, text)| Word {
                        text: text.to_string(),
                        start: i as f64 * 0.5,
                        end: i as f64 * 0.5 + 0.4,
                        probability: 1.0,
                    })
                    .collect(),
            }],
            settings: Default::default(),
            status: crate::model::ClipStatus::Kept,
            thumbnail: None,
            exports: vec![],
            model: None,
            qa: None,
            reframe_reason: None,
            camera_track: None,
        };
        clip.captions[0].text = caption_words.join(" ");
        (project, clip)
    }

    #[test]
    fn a_clip_that_drops_words_fails_qa() {
        let (project, clip) = clip_with(&["one", "two", "three", "four"], &["one"]);
        let report = check_clip(&project, &clip, None, None, None, 1);
        assert!(!report.passed);
        assert!(
            report.failures.iter().any(|f| f.contains("dropped words")),
            "{:?}",
            report.failures
        );
    }

    #[test]
    fn a_faithful_clip_passes_with_measurements() {
        let (project, clip) = clip_with(&["one", "two", "three"], &["one", "two", "three"]);
        let report = check_clip(
            &project,
            &clip,
            Some(-14.1),
            Some(-2.0),
            Some([10, 10, 10]),
            1,
        );
        assert!(report.passed, "{:?}", report.failures);
        assert_eq!(report.words_expected, 3);
        // White on near-black measures ~19.8:1, comfortably over the 3:1 gate.
        assert!(report.caption_contrast.unwrap_or(0.0) > 15.0);
    }

    #[test]
    fn hot_audio_fails_qa() {
        let (project, clip) = clip_with(&["one"], &["one"]);
        let report = check_clip(&project, &clip, Some(-14.0), Some(0.4), None, 1);
        assert!(!report.passed);
        assert!(report.failures.iter().any(|f| f.contains("clips")));
    }

    #[test]
    fn loudness_json_with_numeric_values_parses() {
        let text = "{\"input_i\": -13.5, \"input_tp\": -1.2}";
        assert_eq!(parse_loudnorm(text), Some((-13.5, -1.2)));
    }
}
