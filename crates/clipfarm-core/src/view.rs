//! The saved clips view for a harvest: `<data>/views/<project-uuid>.json`.
//!
//! This is view state, not project data. It never changes the project schema, and
//! a missing, partial, older or unknown-keyed file falls back to the default view
//! rather than refusing to open a harvest. The struct owns the file format so the
//! app stops hand-building `json!` payloads that quietly drift.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use uuid::Uuid;

use crate::filter::{ClipFilter, ClipSort};
use crate::model::ClipStatus;
use crate::project::view_dir;

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct View {
    #[serde(default = "schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub only_unexported: bool,
    #[serde(default)]
    pub only_captions_off: bool,
    /// "planned", "kept", "rejected" or "exported"; anything else means no
    /// status switch, which is why it is a string and not the enum.
    #[serde(default)]
    pub only_status: Option<String>,
    /// "plan", "hook" or "length"; anything else opens in plan order.
    #[serde(default = "default_sort")]
    pub sort: String,
    /// The frame slider per clip, so reopening a harvest lands on the same frame.
    #[serde(default)]
    pub frames: BTreeMap<Uuid, f32>,
}

fn schema_version() -> u32 {
    SCHEMA_VERSION
}

fn default_sort() -> String {
    ClipSort::Plan.label().to_string()
}

impl Default for View {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            query: String::new(),
            only_unexported: false,
            only_captions_off: false,
            only_status: None,
            sort: default_sort(),
            frames: BTreeMap::new(),
        }
    }
}

impl View {
    pub fn path(id: Uuid) -> PathBuf {
        view_dir().join(format!("{id}.json"))
    }

    /// Tolerant load: a file that is missing, unreadable, partial or from an
    /// older schema becomes the default view. Opening a harvest never fails on
    /// view state.
    pub fn load(id: Uuid) -> View {
        let path = Self::path(id);
        if !path.is_file() {
            return View::default();
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            return View::default();
        };
        serde_json::from_str(&text).unwrap_or_default()
    }

    pub fn save(&self, id: Uuid) -> Result<()> {
        let text = serde_json::to_string_pretty(self).context("Could not serialize the view")?;
        crate::util::write_atomic(&Self::path(id), &text)
    }

    /// Is anything narrowing the list? Drives the "N of M clips" line.
    pub fn active(&self) -> bool {
        !self.query.trim().is_empty() || self.only_unexported || self.only_captions_off
    }

    /// The engine filter this saved view stands for.
    pub fn filter(&self) -> ClipFilter {
        ClipFilter {
            query: self.query.clone(),
            only_unexported: self.only_unexported,
            only_captions_off: self.only_captions_off,
            only_status: self
                .only_status
                .as_deref()
                .and_then(ClipStatus::parse),
            sort: ClipSort::parse(&self.sort),
        }
    }

    /// Take the filter from the UI and keep the frame positions.
    pub fn set_filter(&mut self, filter: &ClipFilter) {
        self.query = filter.query.clone();
        self.only_unexported = filter.only_unexported;
        self.only_captions_off = filter.only_captions_off;
        self.only_status = filter.only_status.map(|status| status.label().to_string());
        self.sort = filter.sort.label().to_string();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_view_round_trips_through_json() {
        let mut view = View::default();
        view.set_filter(&ClipFilter {
            query: "mara".into(),
            only_unexported: true,
            only_captions_off: true,
            only_status: Some(ClipStatus::Kept),
            sort: ClipSort::Hook,
        });
        view.frames.insert(Uuid::new_v4(), 12.4);
        let text = serde_json::to_string(&view).expect("serialize");
        let back: View = serde_json::from_str(&text).expect("deserialize");
        assert_eq!(back, view);
        assert_eq!(back.filter().sort, ClipSort::Hook);
        assert_eq!(back.filter().only_status, Some(ClipStatus::Kept));
        assert!(back.active());
    }

    #[test]
    fn a_partial_or_unknown_file_still_opens() {
        // Only a query, no schema, no frames, plus a key this build never wrote.
        let partial: View = serde_json::from_str(
            r#"{"query":"mara","future_field":{"whatever":1}}"#,
        )
        .expect("partial view");
        assert_eq!(partial.query, "mara");
        assert_eq!(partial.schema_version, SCHEMA_VERSION);
        assert_eq!(partial.sort, ClipSort::Plan.label());
        assert!(partial.frames.is_empty());
        assert_eq!(partial.filter().sort, ClipSort::Plan);
    }

    #[test]
    fn nonsense_falls_back_instead_of_failing() {
        assert!(serde_json::from_str::<View>("not json at all").is_err());
        // `load` turns that error into the default view; this is the shape.
        let default = View::default();
        assert!(!default.active());
        assert_eq!(default.filter().sort, ClipSort::Plan);
    }

    #[test]
    fn the_default_view_shows_everything_in_plan_order() {
        let view = View::default();
        assert!(!view.active());
        assert!(view.frames.is_empty());
        assert_eq!(view.sort, "plan");
    }
}
