//! Filtering and ordering the clips of a harvest.
//!
//! The clips room draws a filtered, ordered view of `project.clips`; the CLI's
//! `clips --search --unexported --sort` prints the same view. Both go through
//! this module so "matches" and "order" cannot disagree, and the rules are pure
//! enough to test without a display or an FFmpeg build.

use crate::model::{Clip, ClipStatus};
use crate::util::matches_words;

/// How the clips list is ordered. Ties keep plan order so the grid never
/// shuffles between frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipSort {
    /// The order the planner produced.
    Plan,
    /// Highest hook score first.
    Hook,
    /// Longest clip first.
    Length,
}

impl ClipSort {
    pub const ALL: [ClipSort; 3] = [ClipSort::Plan, ClipSort::Hook, ClipSort::Length];

    pub fn label(self) -> &'static str {
        match self {
            ClipSort::Plan => "plan",
            ClipSort::Hook => "hook",
            ClipSort::Length => "length",
        }
    }

    /// Parse the label back, the way the saved view and the CLI spell it.
    pub fn parse(value: &str) -> ClipSort {
        match value.trim().to_ascii_lowercase().as_str() {
            "hook" => ClipSort::Hook,
            "length" => ClipSort::Length,
            _ => ClipSort::Plan,
        }
    }
}

/// What the clips room is showing: a search, two switches and an order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipFilter {
    pub query: String,
    pub only_unexported: bool,
    pub only_captions_off: bool,
    /// Only clips with this status, when set (`clipfarm clips --only kept`).
    pub only_status: Option<ClipStatus>,
    pub sort: ClipSort,
}

impl Default for ClipFilter {
    fn default() -> Self {
        Self {
            query: String::new(),
            only_unexported: false,
            only_captions_off: false,
            only_status: None,
            sort: ClipSort::Plan,
        }
    }
}

impl ClipFilter {
    /// Does this clip pass every active switch and the search?
    pub fn matches(&self, clip: &Clip) -> bool {
        passes_switches(
            self.only_unexported,
            self.only_captions_off,
            self.only_status,
            !clip.exports.is_empty(),
            clip.settings.captions_enabled,
            clip.status,
        ) && matches_words(&self.query, &clip_text(clip))
    }

    /// The plan indices that pass, in the chosen order.
    pub fn order(&self, clips: &[Clip]) -> Vec<usize> {
        let mut indices: Vec<usize> = (0..clips.len())
            .filter(|index| self.matches(&clips[*index]))
            .collect();
        match self.sort {
            ClipSort::Plan => {}
            ClipSort::Hook => indices.sort_by(|a, b| {
                clips[*b]
                    .score
                    .partial_cmp(&clips[*a].score)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(a.cmp(b))
            }),
            ClipSort::Length => indices.sort_by(|a, b| {
                clips[*b]
                    .duration()
                    .partial_cmp(&clips[*a].duration())
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(a.cmp(b))
            }),
        }
        indices
    }

    /// Is anything narrowing the list? Drives the "3 of 6 clips" line and Clear.
    pub fn active(&self) -> bool {
        !self.query.trim().is_empty()
            || self.only_unexported
            || self.only_captions_off
            || self.only_status.is_some()
    }
}

/// The switches, on their own so a test needs no `Clip`.
pub fn passes_switches(
    only_unexported: bool,
    only_captions_off: bool,
    only_status: Option<ClipStatus>,
    exported: bool,
    captions_enabled: bool,
    status: ClipStatus,
) -> bool {
    if only_unexported && exported {
        return false;
    }
    if only_captions_off && captions_enabled {
        return false;
    }
    if let Some(wanted) = only_status {
        if status != wanted {
            return false;
        }
    }
    true
}

/// The text a search is matched against: title, caption, hook and hashtags. The
/// app, `clipfarm clips --search` and `export-all --search` all use this.
pub fn clip_text(clip: &Clip) -> String {
    format!(
        "{} {} {} {}",
        clip.title,
        clip.caption,
        clip.hook,
        clip.hashtags.join(" ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ClipSettings, ClipStatus, ExportKind, ExportRecord};
    use chrono::Utc;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn clip(title: &str, score: f64, seconds: f64, captions: bool, exported: bool) -> Clip {
        Clip {
            id: Uuid::new_v4(),
            start: 0.0,
            end: seconds,
            score: score as f32,
            hook: format!("hook for {title}"),
            reasons: vec![],
            title: title.to_string(),
            caption: format!("{title} caption"),
            hashtags: vec!["podcast".into(), "clips".into()],
            captions: vec![],
            settings: ClipSettings {
                captions_enabled: captions,
                ..Default::default()
            },
            status: ClipStatus::Kept,
            thumbnail: None,
            exports: if exported {
                vec![ExportRecord {
                    path: PathBuf::from("out.mp4"),
                    kind: ExportKind::Rendered,
                    preset: "tiktok-1080p".into(),
                    bytes: 1024,
                    created_at: Utc::now(),
                }]
            } else {
                Vec::new()
            },
            model: None,
            qa: None,
            reframe_reason: None,
            camera_track: None,
        }
    }

    fn harvest() -> Vec<Clip> {
        vec![
            clip("Mara interview", 70.0, 30.0, true, false),
            clip("Cold coffee", 92.0, 45.0, false, true),
            clip("Mara gaming", 70.0, 60.0, true, false),
        ]
    }

    #[test]
    fn the_default_filter_keeps_plan_order() {
        let clips = harvest();
        let filter = ClipFilter::default();
        assert_eq!(filter.order(&clips), vec![0, 1, 2]);
        assert!(!filter.active());
    }

    #[test]
    fn hook_order_is_descending_and_ties_keep_plan_order() {
        let clips = harvest();
        let filter = ClipFilter {
            sort: ClipSort::Hook,
            ..Default::default()
        };
        // 92 first, then the two 70s in plan order.
        assert_eq!(filter.order(&clips), vec![1, 0, 2]);
    }

    #[test]
    fn length_order_is_descending() {
        let clips = harvest();
        let filter = ClipFilter {
            sort: ClipSort::Length,
            ..Default::default()
        };
        assert_eq!(filter.order(&clips), vec![2, 1, 0]);
    }

    #[test]
    fn the_search_reaches_titles_hooks_and_hashtags() {
        let clips = harvest();
        let mara = ClipFilter {
            query: "MARA".into(),
            ..Default::default()
        };
        assert_eq!(mara.order(&clips), vec![0, 2]);
        let hashtag = ClipFilter {
            query: "podcast".into(),
            ..Default::default()
        };
        assert_eq!(hashtag.order(&clips).len(), 3);
        let nothing = ClipFilter {
            query: "mara gaming podcast interview".into(),
            ..Default::default()
        };
        assert!(nothing.order(&clips).is_empty());
    }

    #[test]
    fn the_switches_narrow_and_compose_with_the_search() {
        let clips = harvest();
        let unexported = ClipFilter {
            only_unexported: true,
            ..Default::default()
        };
        assert_eq!(unexported.order(&clips), vec![0, 2]);

        let captions_off = ClipFilter {
            only_captions_off: true,
            ..Default::default()
        };
        assert_eq!(captions_off.order(&clips), vec![1]);

        let both = ClipFilter {
            query: "mara".into(),
            only_unexported: true,
            ..Default::default()
        };
        assert_eq!(both.order(&clips), vec![0, 2]);
    }

    #[test]
    fn an_empty_query_with_switches_still_narrows() {
        let clips = harvest();
        let mut filter = ClipFilter::default();
        assert!(!filter.active());
        filter.query = "   ".into();
        assert!(!filter.active());
        filter.only_unexported = true;
        assert!(filter.active());
        assert_eq!(filter.order(&clips), vec![0, 2]);
    }

    #[test]
    fn switches_are_checked_on_their_own() {
        let kept = ClipStatus::Kept;
        assert!(passes_switches(true, false, None, false, true, kept));
        assert!(!passes_switches(true, false, None, true, true, kept));
        assert!(passes_switches(false, true, None, false, false, kept));
        assert!(!passes_switches(false, true, None, false, true, kept));
        assert!(passes_switches(true, true, None, false, false, kept));
        assert!(!passes_switches(true, true, None, true, false, kept));
        assert!(passes_switches(false, false, None, true, true, kept));
        // The status switch composes with the others.
        assert!(passes_switches(false, false, Some(kept), false, true, kept));
        assert!(!passes_switches(
            false,
            false,
            Some(kept),
            false,
            true,
            ClipStatus::Rejected
        ));
    }

    #[test]
    fn the_status_switch_narrows_the_list_and_is_active() {
        let clips = harvest();
        let rejected = ClipFilter {
            only_status: Some(ClipStatus::Rejected),
            ..Default::default()
        };
        assert!(rejected.active());
        assert!(rejected.order(&clips).is_empty());

        let kept = ClipFilter {
            query: "mara".into(),
            only_status: Some(ClipStatus::Kept),
            ..Default::default()
        };
        assert_eq!(kept.order(&clips), vec![0, 2]);
    }

    #[test]
    fn sort_labels_round_trip() {
        for sort in ClipSort::ALL {
            assert_eq!(ClipSort::parse(sort.label()), sort);
        }
        assert_eq!(ClipSort::parse("HOOK"), ClipSort::Hook);
        assert_eq!(ClipSort::parse("nonsense"), ClipSort::Plan);
    }
}
