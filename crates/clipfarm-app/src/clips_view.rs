//! Filtering and ordering for the clips room.
//!
//! The grid used to show every clip in plan order, which is useless once a
//! harvest has twelve of them. The filter is a plain value, so it lives here
//! with its tests instead of inside the drawing code.

use clipfarm_core::model::Clip;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipSort {
    /// The order the planner produced.
    Plan,
    /// Highest hook score first.
    Hook,
    /// Longest first.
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
}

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
    /// Does this clip pass every active switch?
    pub fn matches(&self, clip: &Clip) -> bool {
        passes_switches(
            self.only_unexported,
            self.only_captions_off,
            !clip.exports.is_empty(),
            clip.settings.captions_enabled,
        ) && matches_query(
            &self.query,
            &format!(
                "{} {} {} {}",
                clip.title,
                clip.caption,
                clip.hook,
                clip.hashtags.join(" ")
            ),
        )
    }

    /// The plan indices that pass, in the chosen order. Ties keep plan order so
    /// the grid never shuffles between frames.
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

    /// Is anything narrowing the list? Drives the "3 of 6 clips" line and the
    /// Clear button.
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

/// Every whitespace-separated word of `query` must appear in `haystack`,
/// ignoring case. An empty query matches everything.
pub fn matches_query(query: &str, haystack: &str) -> bool {
    let haystack = haystack.to_ascii_lowercase();
    query
        .split_whitespace()
        .map(|word| word.to_ascii_lowercase())
        .all(|word| haystack.contains(&word))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries_match_every_word_by_substring() {
        let haystack = "Mara Chen — Interview! #podcast mara chen";
        assert!(matches_query("mara", haystack));
        assert!(matches_query("MARA chen", haystack));
        assert!(matches_query("podcast", haystack));
        assert!(!matches_query("mara gaming", haystack));
        assert!(matches_query("", haystack));
        assert!(matches_query("   ", haystack));
    }

    #[test]
    fn switches_narrow_the_list_without_hiding_everything() {
        // unexported only
        assert!(passes_switches(true, false, false, true));
        assert!(!passes_switches(true, false, true, true));
        // captions off only
        assert!(passes_switches(false, true, false, false));
        assert!(!passes_switches(false, true, false, true));
        // both
        assert!(passes_switches(true, true, false, false));
        assert!(!passes_switches(true, true, true, false));
        // off
        assert!(passes_switches(false, false, true, true));
    }

    #[test]
    fn the_filter_knows_when_it_is_narrowing() {
        let mut filter = ClipFilter::default();
        assert!(!filter.active());
        filter.query = "  ".into();
        assert!(!filter.active());
        filter.query = "mara".into();
        assert!(filter.active());
        filter.query.clear();
        filter.only_unexported = true;
        assert!(filter.active());
    }

    #[test]
    fn sorts_are_named_for_the_ui() {
        assert_eq!(ClipSort::ALL.len(), 3);
        assert_eq!(ClipSort::Plan.label(), "plan");
        assert_eq!(ClipFilter::default().sort, ClipSort::Plan);
    }
}
