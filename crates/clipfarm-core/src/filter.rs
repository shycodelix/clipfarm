//! Filtering and ordering the clips of a harvest.
//!
//! The clips room draws a filtered, ordered view of `project.clips`; the CLI's
//! `clips --search --unexported --sort` prints the same view. Both go through
//! this module so "matches" and "order" cannot disagree, and the rules are pure
//! enough to test without a display or an FFmpeg build.

use crate::model::Clip;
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
    pub sort: ClipSort,
}

impl Default for ClipFilter {
    fn default() -> Self {
        Self {
            query: String::new(),
            only_unexported: false,
            only_captions_off: false,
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
            !clip.exports.is_empty(),
            clip.settings.captions_enabled,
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
        !self.query.trim().is_empty() || self.only_unexported || self.only_captions_off
    }
}

/// The switches, on their own so a test needs no `Clip`.
pub fn passes_switches(
    only_unexported: bool,
    only_captions_off: bool,
    exported: bool,
    captions_enabled: bool,
) -> bool {
    if only_unexported && exported {
        return false;
    }
    if only_captions_off && captions_enabled {
        return false;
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

    fn clip(
        title: &str,
        score: f64,
        seconds: f64,
        captions: bool,
        exported: bool,
    ) -> Clip {
        Clip {
            id: Uuid::new_v4(),
            start: 0.0,
            end: seconds,
            score,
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
        assert!(passes_switches(true, false, false, true));
        assert!(!passes_switches(true, false, true, true));
        assert!(passes_switches(false, true, false, false));
        assert!(!passes_switches(false, true, false, true));
        assert!(passes_switches(true, true, false, false));
        assert!(!passes_switches(true, true, true, false));
        assert!(passes_switches(false, false, true, true));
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
