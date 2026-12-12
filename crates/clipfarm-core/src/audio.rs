//! Audio-first scoring: the cheap pass that runs before any transcription.
//!
//! Streamed PCM frames are reduced to a loudness series, a local baseline is
//! taken from the recording itself, and loudness jumps / raised stretches
//! above that baseline become hotspots. A quiet hour scores nothing and is
//! never transcribed. This is our own implementation of the audio-first
//! idea; no third-party code is used here.

/// One scored stretch of raised audio.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Hotspot {
    pub start: f64,
    pub end: f64,
    /// Peak frame level in dBFS inside the hotspot.
    pub peak_db: f32,
    /// Peak minus the recording's own baseline, in dB.
    pub jump_db: f32,
    /// 0..1 excitement score from the jump size.
    pub score: f32,
}

/// The result of scoring one recording's audio.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioReport {
    /// Median frame level in dBFS: what "normal" sounds like here.
    pub baseline_db: f32,
    pub peak_db: f32,
    pub hotspots: Vec<Hotspot>,
}

/// RMS level of each `frame_seconds` frame, in dBFS.
pub fn frame_levels_db(pcm: &[f32], sample_rate: usize, frame_seconds: f64) -> Vec<f32> {
    let frame = ((sample_rate as f64 * frame_seconds).round() as usize).max(1);
    pcm.chunks(frame)
        .filter(|chunk| chunk.len() >= frame / 2)
        .map(|chunk| {
            let sum_sq: f64 = chunk.iter().map(|s| (*s as f64) * (*s as f64)).sum();
            let rms = (sum_sq / chunk.len() as f64).sqrt();
            (20.0 * rms.max(1e-7).log10()) as f32
        })
        .collect()
}

fn median(values: &[f32]) -> f32 {
    if values.is_empty() {
        return -60.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    sorted[sorted.len() / 2]
}

/// Score PCM: baseline from the median frame, hotspots where frames rise at
/// least `jump_threshold_db` above it and clear the absolute floor.
pub fn score_pcm(pcm: &[f32], sample_rate: usize, jump_threshold_db: f32) -> AudioReport {
    let frame_seconds = 0.1f64;
    let levels = frame_levels_db(pcm, sample_rate, frame_seconds);
    if levels.is_empty() {
        return AudioReport {
            baseline_db: -60.0,
            peak_db: -60.0,
            hotspots: Vec::new(),
        };
    }
    let baseline_db = median(&levels);
    let peak_db = levels.iter().copied().fold(f32::MIN, f32::max);
    let hot_floor = baseline_db + jump_threshold_db.max(3.0);

    let mut hotspots: Vec<Hotspot> = Vec::new();
    let mut index = 0usize;
    while index < levels.len() {
        if levels[index] < hot_floor {
            index += 1;
            continue;
        }
        let start = index as f64 * frame_seconds;
        let mut peak = levels[index];
        let mut last_hot = index;
        index += 1;
        while index < levels.len() {
            if levels[index] >= hot_floor {
                peak = peak.max(levels[index]);
                last_hot = index;
                index += 1;
            } else if index - last_hot <= 3 {
                // Bridge a gap of up to 0.3 s inside one raised stretch.
                index += 1;
            } else {
                break;
            }
        }
        let jump_db = peak - baseline_db;
        hotspots.push(Hotspot {
            start,
            end: (last_hot as f64 + 1.0) * frame_seconds,
            peak_db: peak,
            jump_db,
            score: (jump_db / 18.0).clamp(0.0, 1.0),
        });
    }
    AudioReport {
        baseline_db,
        peak_db,
        hotspots,
    }
}

/// Does a hotspot overlap `[start, end)` at all?
pub fn hotspot_score_in(report: &AudioReport, start: f64, end: f64) -> f32 {
    report
        .hotspots
        .iter()
        .filter(|hot| hot.end > start && hot.start < end)
        .map(|hot| hot.score)
        .fold(0.0f32, f32::max)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(seconds: f64, amplitude: f32) -> Vec<f32> {
        let sample_rate = 16_000;
        let count = (seconds * sample_rate as f64) as usize;
        (0..count)
            .map(|index| {
                let t = index as f32 / sample_rate as f32;
                amplitude * (2.0 * std::f32::consts::PI * 220.0 * t).sin()
            })
            .collect()
    }

    #[test]
    fn a_loud_burst_over_quiet_room_tone_is_a_hotspot() {
        let mut pcm = tone(2.0, 0.02);
        pcm.extend(tone(1.0, 0.6));
        pcm.extend(tone(2.0, 0.02));
        let report = score_pcm(&pcm, 16_000, 10.0);
        assert_eq!(report.hotspots.len(), 1, "{report:?}");
        let hot = report.hotspots[0];
        assert!(hot.start >= 1.8 && hot.start <= 2.2, "start {}", hot.start);
        assert!(hot.score > 0.4, "score {}", hot.score);
        assert!(report.peak_db > report.baseline_db + 15.0);
    }

    #[test]
    fn a_flat_quiet_hour_scores_nothing() {
        let pcm = tone(5.0, 0.02);
        let report = score_pcm(&pcm, 16_000, 10.0);
        assert!(report.hotspots.is_empty(), "{report:?}");
    }

    #[test]
    fn silence_is_quiet_not_hot() {
        let report = score_pcm(&vec![0.0; 16_000], 16_000, 10.0);
        assert!(report.hotspots.is_empty());
        assert!(report.baseline_db < -60.0 || report.peak_db < -60.0);
    }
}
