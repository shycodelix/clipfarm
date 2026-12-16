//! Style decks (`styleProfile`) and the EDL sidecar.
//!
//! `docs/EDIT-PLAN-v1.md` describes four built-in style decks as data, and says a
//! plan ships `project-json`, `srt`/`ass` and the plan itself beside the MP4 so an
//! outside editor can finish the cut. This module is that data and the cut list:
//!
//! - [`StyleProfile`] is the deck, with the fields the document names. The four
//!   built-ins are [`builtin_profiles`], and their numbers come from the document.
//! - [`edl`] writes a CMX 3600 edit decision list from the clips the planner
//!   chose, so a clip's `start`/`end` reach an NLE as timecode.
//!
//! The document's vocabulary is the engine's vocabulary: `cut_every_s` and
//! `ceiling_s` are the scorer's profile fields, `zoom_scale` is the punch-in.
//! Nothing here invents a second name for a thing the scorer already measures.

use serde::{Deserialize, Serialize};

use crate::model::Clip;

/// A style deck: the declarative answer to "how does this channel cut?".
///
/// It is data, so a plan can name a deck, a patch can change one field, and an
/// outside tool can read the same file. Defaults are the High-Retention deck,
/// because that is the one the document calls the platform-length band.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StyleProfile {
    /// Human name of the deck, e.g. `High-Retention Zoom`.
    pub name: String,
    /// Target seconds between cuts. The scorer's `cutEveryS`.
    pub cut_every_s: f64,
    /// Longest clip this deck will ship. The scorer's `ceilingS`.
    pub ceiling_s: f64,
    /// Put the strongest hook first instead of keeping story order.
    pub hook_first: bool,
    /// Seconds between hook beats. `0.0` means the deck does not set one.
    pub hook_cadence_s: f64,
    /// Punch-in scale, e.g. `1.12`. `1.0` means no punch-in.
    pub zoom_scale: f64,
    /// Words per caption card and where the card sits.
    pub caption_words: CaptionWords,
    /// Music duck under speech, in dB. `0.0` means no duck.
    pub music_duck_db: f64,
    /// Transition between shots: `cut`, `dissolve` or `hard-cut-zoom`.
    pub transition: String,
    /// Overlay presets this deck asks for; empty means none.
    pub overlays: Vec<String>,
}

/// Caption chunking for one deck.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaptionWords {
    /// Words per card.
    pub chunk: u32,
    /// Where the card sits: `bottom-quarter`, `center`.
    pub safe_zone: String,
}

impl Default for StyleProfile {
    fn default() -> Self {
        high_retention_zoom()
    }
}

/// `High-Retention Zoom` — the platform-length band.
pub fn high_retention_zoom() -> StyleProfile {
    StyleProfile {
        name: "High-Retention Zoom".to_string(),
        cut_every_s: 3.5,
        ceiling_s: 52.0,
        hook_first: true,
        hook_cadence_s: 0.0,
        zoom_scale: 1.12,
        caption_words: CaptionWords {
            chunk: 2,
            safe_zone: "bottom-quarter".to_string(),
        },
        music_duck_db: 18.0,
        transition: "cut".to_string(),
        overlays: Vec::new(),
    }
}

/// `Gaming Highlights` — fast cuts, hard punch-ins on reactions.
pub fn gaming_highlights() -> StyleProfile {
    StyleProfile {
        name: "Gaming Highlights".to_string(),
        cut_every_s: 2.5,
        ceiling_s: 45.0,
        hook_first: true,
        hook_cadence_s: 6.0,
        zoom_scale: 1.12,
        caption_words: CaptionWords {
            chunk: 4,
            safe_zone: "bottom-quarter".to_string(),
        },
        music_duck_db: 18.0,
        transition: "hard-cut-zoom".to_string(),
        overlays: vec!["keyword-callout".to_string()],
    }
}

/// `Minimal Editorial` — long shots, no punch-in, keeps dead air.
pub fn minimal_editorial() -> StyleProfile {
    StyleProfile {
        name: "Minimal Editorial".to_string(),
        cut_every_s: 6.0,
        ceiling_s: 75.0,
        hook_first: false,
        hook_cadence_s: 0.0,
        zoom_scale: 1.0,
        caption_words: CaptionWords {
            chunk: 3,
            safe_zone: "bottom-quarter".to_string(),
        },
        music_duck_db: 0.0,
        transition: "dissolve".to_string(),
        overlays: Vec::new(),
    }
}

/// `Split-Screen Reaction` — a reframe preset on every shot.
pub fn split_screen_reaction() -> StyleProfile {
    StyleProfile {
        name: "Split-Screen Reaction".to_string(),
        cut_every_s: 4.0,
        ceiling_s: 60.0,
        hook_first: true,
        hook_cadence_s: 0.0,
        zoom_scale: 1.0,
        caption_words: CaptionWords {
            chunk: 3,
            safe_zone: "center".to_string(),
        },
        music_duck_db: 18.0,
        transition: "cut".to_string(),
        overlays: vec!["blurred-backdrop".to_string(), "split-facecam".to_string()],
    }
}

/// The four decks the document lists, in the order it lists them.
pub fn builtin_profiles() -> Vec<StyleProfile> {
    vec![
        high_retention_zoom(),
        gaming_highlights(),
        minimal_editorial(),
        split_screen_reaction(),
    ]
}

/// Find a built-in deck by name, ignoring case and spacing.
pub fn builtin_profile_named(name: &str) -> Option<StyleProfile> {
    let wanted = normalise(name);
    builtin_profiles()
        .into_iter()
        .find(|profile| normalise(&profile.name) == wanted)
}

fn normalise(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// A clip as one EDL event: its own timecode, and its length after the ceiling.
#[derive(Debug, Clone, PartialEq)]
pub struct EdlEvent {
    /// 1-based event number, as the format wants.
    pub number: usize,
    /// Source in-point in seconds.
    pub start: f64,
    /// Source out-point in seconds, already inside the deck's ceiling.
    pub end: f64,
    /// The clip's name, written as a comment under the event.
    pub name: String,
}

/// Build the event list from the planner's clips.
///
/// A clip longer than the deck's `ceiling_s` is trimmed to the ceiling and the
/// trim is kept, so the EDL says what the render will do. Clips shorter than one
/// frame are dropped: an event of no length is not a cut.
pub fn events(clips: &[Clip], profile: &StyleProfile, fps: f64) -> Vec<EdlEvent> {
    let frame = 1.0 / fps.max(1.0);
    let mut events = Vec::new();
    for clip in clips {
        let start = clip.start.max(0.0);
        let end = clip.end.min(start + profile.ceiling_s.max(0.0));
        if end - start < frame {
            continue;
        }
        events.push(EdlEvent {
            number: events.len() + 1,
            start,
            end,
            name: if clip.title.trim().is_empty() {
                format!("clip-{}", events.len() + 1)
            } else {
                clip.title.trim().to_string()
            },
        });
    }
    events
}

/// A CMX 3600 edit decision list for the clips, ready to write as a sidecar.
///
/// The record and source timecodes are the same, because a plan plays source
/// clips in order with no offset. `fps` is the frame rate the timecodes count in;
/// 30 is the format's usual rate and what a render without an explicit rate uses.
pub fn edl(clips: &[Clip], profile: &StyleProfile, title: &str, fps: f64) -> String {
    let fps = if fps.is_finite() && fps > 0.0 {
        fps
    } else {
        30.0
    };
    let mut out = String::new();
    out.push_str(&format!("TITLE: {}\n", clean_title(title)));
    out.push_str("FCM: NON-DROP FRAME\n");
    for event in events(clips, profile, fps) {
        let start = timecode(event.start, fps);
        let end = timecode(event.end, fps);
        out.push_str(&format!(
            "\n{:03}  AX       V     C        {start} {end} {start} {end}\n",
            event.number
        ));
        out.push_str(&format!("* FROM CLIP NAME: {}\n", event.name));
    }
    out
}

/// `HH:MM:SS:FF`, rounded to the nearest frame so the last frame of a clip is in.
pub fn timecode(seconds: f64, fps: f64) -> String {
    let fps = if fps.is_finite() && fps > 0.0 {
        fps.round() as i64
    } else {
        30
    };
    let total = (seconds.max(0.0) * fps as f64).round() as i64;
    let frames = total % fps;
    let total_seconds = total / fps;
    format!(
        "{:02}:{:02}:{:02}:{:02}",
        total_seconds / 3600,
        (total_seconds / 60) % 60,
        total_seconds % 60,
        frames
    )
}

fn clean_title(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "clipfarm".to_string()
    } else {
        trimmed.replace('\n', " ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ClipSettings, ClipStatus};
    use uuid::Uuid;

    fn clip(start: f64, end: f64, title: &str) -> Clip {
        Clip {
            id: Uuid::nil(),
            start,
            end,
            score: 0.5,
            hook: String::new(),
            reasons: Vec::new(),
            title: title.to_string(),
            caption: String::new(),
            hashtags: Vec::new(),
            captions: Vec::new(),
            settings: ClipSettings::default(),
            status: ClipStatus::Planned,
            thumbnail: None,
            exports: Vec::new(),
            model: None,
            qa: None,
            reframe_reason: None,
            camera_track: None,
        }
    }

    #[test]
    fn the_four_decks_match_the_document() {
        let decks = builtin_profiles();
        assert_eq!(decks.len(), 4);
        let names: Vec<&str> = decks.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "High-Retention Zoom",
                "Gaming Highlights",
                "Minimal Editorial",
                "Split-Screen Reaction"
            ]
        );

        let retention = &decks[0];
        assert!((retention.cut_every_s - 3.5).abs() < 1e-9);
        assert!((retention.ceiling_s - 52.0).abs() < 1e-9);
        assert!(retention.hook_first);
        assert!((retention.zoom_scale - 1.12).abs() < 1e-9);
        assert_eq!(retention.caption_words.chunk, 2);
        assert_eq!(retention.caption_words.safe_zone, "bottom-quarter");
        assert!((retention.music_duck_db - 18.0).abs() < 1e-9);

        let gaming = &decks[1];
        assert!((gaming.cut_every_s - 2.5).abs() < 1e-9);
        assert!((gaming.hook_cadence_s - 6.0).abs() < 1e-9);
        assert_eq!(gaming.transition, "hard-cut-zoom");
        assert_eq!(gaming.caption_words.chunk, 4);

        let minimal = &decks[2];
        assert!(!minimal.hook_first);
        assert!((minimal.zoom_scale - 1.0).abs() < 1e-9);
        assert_eq!(minimal.transition, "dissolve");
        assert!(minimal.overlays.is_empty());

        let split = &decks[3];
        assert_eq!(split.caption_words.safe_zone, "center");
        assert!(split.overlays.contains(&"split-facecam".to_string()));
    }

    #[test]
    fn a_deck_survives_a_round_trip_through_json() {
        // The decks ship as data, so the file a human edits parses back into the
        // same deck. A saved custom profile takes this path.
        for deck in builtin_profiles() {
            let text = serde_json::to_string(&deck).expect("serialise");
            let back: StyleProfile = serde_json::from_str(&text).expect("parse");
            assert_eq!(back, deck);
        }
    }

    #[test]
    fn a_deck_is_found_by_name_whatever_the_spacing() {
        let found = builtin_profile_named("gaming  highlights").expect("deck");
        assert_eq!(found.name, "Gaming Highlights");
        assert!(builtin_profile_named("no such deck").is_none());
    }

    #[test]
    fn the_ceiling_trims_a_long_clip_and_says_so() {
        let deck = high_retention_zoom();
        let clips = vec![clip(10.0, 10.0 + 80.0, "long")];
        let list = events(&clips, &deck, 30.0);
        assert_eq!(list.len(), 1);
        assert!((list[0].end - 62.0).abs() < 1e-9, "52 s ceiling");
    }

    #[test]
    fn a_clip_with_no_length_is_not_an_event() {
        let deck = high_retention_zoom();
        let clips = vec![clip(3.0, 3.0, "empty"), clip(4.0, 7.0, "real")];
        let list = events(&clips, &deck, 30.0);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].number, 1, "events are numbered without a gap");
        assert_eq!(list[0].name, "real");
    }

    #[test]
    fn a_negative_start_is_clamped_and_a_nameless_clip_gets_one() {
        let deck = minimal_editorial();
        let list = events(&[clip(-2.0, 5.0, "  ")], &deck, 30.0);
        assert_eq!(list[0].start, 0.0);
        assert_eq!(list[0].name, "clip-1");
    }

    #[test]
    fn timecode_counts_frames_not_decimals() {
        assert_eq!(timecode(0.0, 30.0), "00:00:00:00");
        assert_eq!(timecode(1.0, 30.0), "00:00:01:00");
        assert_eq!(timecode(1.5, 30.0), "00:00:01:15");
        assert_eq!(timecode(61.0, 30.0), "00:01:01:00");
        assert_eq!(timecode(3661.0, 30.0), "01:01:01:00");
        // 25 fps is the other common rate, and 29.97 rounds to 30.
        assert_eq!(timecode(1.0, 25.0), "00:00:01:00");
        assert_eq!(timecode(1.0, 29.97), "00:00:01:00");
    }

    #[test]
    fn the_edl_is_a_cmx_3600_list_a_human_can_read() {
        let deck = high_retention_zoom();
        let clips = vec![
            clip(0.0, 12.0, "open on the hook"),
            clip(30.0, 44.0, "payoff"),
        ];
        let text = edl(&clips, &deck, "my channel", 30.0);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], "TITLE: my channel");
        assert_eq!(lines[1], "FCM: NON-DROP FRAME");
        assert!(text.contains("001  AX       V     C        00:00:00:00 00:00:12:00"));
        assert!(text.contains("002  AX       V     C        00:00:30:00 00:00:44:00"));
        assert!(text.contains("* FROM CLIP NAME: open on the hook"));
        assert!(text.contains("* FROM CLIP NAME: payoff"));
    }

    #[test]
    fn an_empty_cut_list_is_still_a_valid_edl() {
        let text = edl(&[], &StyleProfile::default(), "", 30.0);
        assert_eq!(text, "TITLE: clipfarm\nFCM: NON-DROP FRAME\n");
    }

    #[test]
    fn a_control_character_cannot_break_the_title_line() {
        let text = edl(&[], &StyleProfile::default(), "bad\nTITLE: other", 30.0);
        assert_eq!(text.lines().count(), 2, "one title line, one format line");
    }
}
