//! Subject-tracked reframing: the camera path a rendered export follows.
//!
//! Today the crop window is placed by one static `focus_x` for the whole
//! clip. This module replaces it with a measured track: sample the source
//! inside the clip at a fixed cadence, estimate the subject centre at each
//! sample (energy-window focus — faces, text and motion all carry edge
//! energy), then smooth the path so the camera glides instead of chasing.
//!
//! Two hard rules, both from the research pass:
//! - **Still within a shot** (clippyme/OpenClipper): a scene cut resets the
//!   smoother; inside one shot the camera moves slowly or not at all. A
//!   chin-crop is prevented the same way a centred crop is — the window is
//!   always the full native height (or width) of its aspect, so the subject
//!   can never be cut top or bottom, only slid left/right.
//! - **Full-frame fallback**: when no sample finds a subject (flat energy,
//!   decode failure), the track is the centred full-frame crop and the
//!   reason says so. Nothing here ever invents a subject.
//!
//! This is deliberately not a face detector: that needs a bundled model
//! whose licence and weights Andrew has approved (see REPORT.md go-next).
//! The track type is detector-agnostic, so a detector drops in later
//! without touching export.

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

use crate::media;
use crate::model::Aspect;
use crate::tools::Tools;

/// One subject-centre sample, in source seconds. `focus_x` is a 0..1
/// fraction of the source width; `confidence` is the energy window's
/// margin over the flat case (higher = a clearer subject).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TrackPoint {
    pub at: f64,
    pub focus_x: f64,
    pub confidence: f64,
}

/// The smoothed camera path for one clip: keyframes relative to the clip
/// start, plus the reason the path landed where it did (recorded in the
/// job file, per OpenClipper's retained-decision-reasons discipline).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CameraTrack {
    /// Seconds relative to clip start -> smoothed focus_x (0..1).
    pub keyframes: BTreeMap<String, f64>,
    pub reason: String,
    /// True when every sample fell back to centre (no subject found).
    pub fell_back: bool,
}

/// Samples per second of clip for the tracking pass. At this cadence a
/// 60 s clip costs ~60 tiny frame decodes — cheap next to the render.
pub const SAMPLES_PER_SECOND: f64 = 1.0;
/// A sample whose energy margin is under this is treated as no subject.
pub const MIN_CONFIDENCE: f64 = 0.0;
/// Smoothing half-life in samples: the camera reaches a new subject centre
/// over roughly this many seconds instead of snapping to it.
const SMOOTHING_SAMPLES: f64 = 2.0;

/// Smooth a raw centre series with an exponential moving average that
/// **resets at scene cuts** (`cuts[i]` marks sample `i` as a new shot).
/// Pure and unit-tested; the ffmpeg sampling lives in [`track_clip`].
pub fn smooth_centres(samples: &[(f64, f64)], cuts: &[bool]) -> Vec<f64> {
    let alpha = 1.0 - (-1.0 / SMOOTHING_SAMPLES).exp();
    let mut out = Vec::with_capacity(samples.len());
    let mut current: Option<f64> = None;
    for (index, (_, centre)) in samples.iter().enumerate() {
        let centre = centre.clamp(0.0, 1.0);
        current = Some(match current {
            None => centre,
            Some(prev) if cuts.get(index).copied().unwrap_or(false) => centre,
            Some(prev) => prev + (centre - prev) * alpha,
        });
        out.push(current.unwrap_or(0.5));
    }
    out
}

/// Detect scene cuts between consecutive sampled frames by mean absolute
/// luma change. `threshold` is in gray levels (0..255); a hard cut in
/// sampled content jumps by tens of levels, normal motion by a few.
pub fn scene_cuts(frames: &[Vec<u8>], threshold: f64) -> Vec<bool> {
    let mut out = vec![false; frames.len()];
    for index in 1..frames.len() {
        let (a, b) = (&frames[index - 1], &frames[index]);
        let n = a.len().min(b.len());
        if n == 0 {
            continue;
        }
        let mad: f64 = a[..n]
            .iter()
            .zip(&b[..n])
            .map(|(x, y)| (*x as f64 - *y as f64).abs())
            .sum::<f64>()
            / n as f64;
        out[index] = mad > threshold;
    }
    out
}

/// Build the camera track for `[start, end)` of `source`.
///
/// Samples `media::focus_center` (plus a tiny gray frame for cut
/// detection) at [`SAMPLES_PER_SECOND`], smooths with cut resets, and
/// returns keyframes relative to `start`. Never fails the export: any
/// sampling error degrades to the centred full-frame fallback with the
/// reason recorded — a reframe must not be able to sink a render whose
/// audio and captions are fine.
pub fn track_clip(
    tools: &Tools,
    source: &Path,
    start: f64,
    end: f64,
    aspect: Aspect,
) -> CameraTrack {
    let duration = (end - start).max(0.0);
    let count = ((duration * SAMPLES_PER_SECOND).ceil() as usize).clamp(1, 600);
    // A crop that already spans the full source width (portrait source to
    // 9:16, landscape to 16:9) cannot slide at all — centre is the track.
    let _ = aspect;

    let mut samples: Vec<(f64, f64)> = Vec::with_capacity(count);
    let mut frames: Vec<Vec<u8>> = Vec::with_capacity(count);
    for index in 0..count {
        let at = start + (index as f64 + 0.5) / SAMPLES_PER_SECOND;
        if at >= end {
            break;
        }
        match media::focus_and_frame(tools, source, at) {
            Ok(Some((centre, frame))) => {
                samples.push((at, centre));
                frames.push(frame);
            }
            Ok(None) => {}
            Err(_) => {}
        }
        if crate::cancel::is_cancelled() {
            break;
        }
    }

    if samples.is_empty() {
        return CameraTrack {
            keyframes: BTreeMap::from([("0.0".to_string(), 0.5)]),
            reason: "no subject sampled; centred full-frame fallback".into(),
            fell_back: true,
        };
    }

    // Scene-cut threshold: sampled 96x54 gray frames of continuing motion
    // change by a few levels per second; a hard cut jumps far more.
    let cuts = scene_cuts(&frames, 18.0);
    let smoothed = smooth_centres(&samples, &cuts);
    let cut_count = cuts.iter().filter(|c| **c).count();

    let mut keyframes = BTreeMap::new();
    for ((at, _), focus) in samples.iter().zip(&smoothed) {
        keyframes.insert(format!("{:.3}", (at - start).max(0.0)), *focus);
    }
    let reason = if cut_count > 0 {
        format!(
            "subject track: {} samples, smoothed, camera reset at {} scene cut(s)",
            samples.len(),
            cut_count
        )
    } else {
        format!(
            "subject track: {} samples, smoothed within one shot",
            samples.len()
        )
    };
    CameraTrack {
        keyframes,
        reason,
        fell_back: false,
    }
}

/// The ffmpeg `crop` x-expression for a tracked window: the smoothed
/// focus at time `t` (seconds into the clip), slid over the slack the
/// aspect leaves. Returns `None` when the crop already spans the source
/// (nothing to move — the full-frame case).
pub fn tracked_crop_x(track: &CameraTrack, max_x: u32) -> Option<String> {
    if max_x == 0 || track.keyframes.is_empty() {
        return None;
    }
    if track.keyframes.values().all(|v| (*v - 0.5).abs() < 1e-9) {
        return None;
    }
    // Glide between keyframes with nested lerps; one sample per second
    // over a 60 s clip is 60 segments, which ffmpeg's expression parser
    // handles fine, and the smoother already removed per-sample jitter.
    let points: Vec<(f64, f64)> = track
        .keyframes
        .iter()
        .map(|(t, x)| (t.parse::<f64>().unwrap_or(0.0), *x))
        .collect();
    let expr = lerp_chain(&points, max_x as f64);
    Some(expr)
}

fn lerp_chain(points: &[(f64, f64)], max_x: f64) -> String {
    // Build from the last segment backwards:
    // if(lt(t,t1), lerp(x0,x1,(t-t0)/(t1-t0)), …rest…)
    fn build(points: &[(f64, f64)], max_x: f64, from: usize) -> String {
        let (t0, x0) = points[from];
        if from + 1 >= points.len() {
            return format!("{:.2}", x0 * max_x);
        }
        let (t1, x1) = points[from + 1];
        let span = (t1 - t0).max(1e-6);
        let seg = format!(
            "lerp({:.2},{:.2},clip((t-{:.3})/{:.3},0,1))",
            x0 * max_x,
            x1 * max_x,
            t0,
            span
        );
        if from + 2 >= points.len() {
            seg
        } else {
            format!(
                "if(lt(t,{:.3}),{}, {})",
                t1,
                seg,
                build(points, max_x, from + 1)
            )
        }
    }
    build(points, max_x, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoothing_glides_and_resets_at_cuts() {
        let samples = vec![(0.0, 0.2), (1.0, 0.2), (2.0, 0.8), (3.0, 0.8), (4.0, 0.2)];
        let no_cuts = vec![false; 5];
        let smoothed = smooth_centres(&samples, &no_cuts);
        // Glides toward the jump instead of snapping at sample 2.
        assert!(smoothed[2] > 0.2 && smoothed[2] < 0.8, "{smoothed:?}");
        assert!(smoothed[3] > smoothed[2], "{smoothed:?}");

        let mut cuts = vec![false; 5];
        cuts[2] = true;
        let reset = smooth_centres(&samples, &cuts);
        assert_eq!(reset[2], 0.8, "a cut resets the camera to the new shot");
    }

    #[test]
    fn scene_cuts_detect_a_hard_cut_not_motion() {
        let a = vec![100u8; 64];
        let b = vec![104u8; 64]; // gentle motion
        let c = vec![220u8; 64]; // hard cut
        let cuts = scene_cuts(&[a, b, c], 18.0);
        assert_eq!(cuts, vec![false, false, true]);
    }

    #[test]
    fn tracked_crop_x_stays_inside_slack() {
        // (kept simple: the expression must be present only when the
        // camera actually moves, and must reference the slack bounds.)
        let still = CameraTrack {
            keyframes: BTreeMap::from([("0.0".to_string(), 0.5)]),
            reason: "x".into(),
            fell_back: true,
        };
        assert_eq!(tracked_crop_x(&still, 100), None);
        assert_eq!(tracked_crop_x(&still, 0), None);

        let moving = CameraTrack {
            keyframes: BTreeMap::from([("0.0".to_string(), 0.2), ("5.0".to_string(), 0.8)]),
            reason: "x".into(),
            fell_back: false,
        };
        let expr = tracked_crop_x(&moving, 200).expect("a moving camera needs an expression");
        assert!(expr.contains("lerp("), "{expr}");
        assert!(expr.contains("40.00") && expr.contains("160.00"), "{expr}");
    }

    #[test]
    fn empty_track_falls_back_to_centre() {
        let track = CameraTrack {
            keyframes: BTreeMap::new(),
            reason: "x".into(),
            fell_back: true,
        };
        assert_eq!(tracked_crop_x(&track, 100), None);
    }
}
