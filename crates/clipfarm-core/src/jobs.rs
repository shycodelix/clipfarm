//! Resumable stages: the checkpoint half of `@avante/jobs`.
//!
//! Every pipeline stage records `(name, started, finished, duration, model)`
//! into the project file as it completes. A crash or a closed window leaves
//! the last finished stage on disk; the next run resumes after it instead of
//! paying for transcription twice. Stages run alone too: `pipeline::run_stage`
//! drives one stage of one project, which is what the tests pin.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::model::{ModelRecord, Project};

/// Canonical stage order. Ingest is stage 0 (it creates the project).
pub const STAGES: [&str; 8] = [
    "ingest",
    "audio",
    "transcribe",
    "score",
    "cut",
    "reframe",
    "captions",
    "loudness",
];

/// One finished stage, and how long it took.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StageRecord {
    pub stage: String,
    pub started_at: DateTime<Utc>,
    pub finished_at: DateTime<Utc>,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// The effort the engine contract assigns to each stage.
pub fn effort_for(stage: &str) -> &'static str {
    match stage {
        "ingest" | "export" | "loudness" => "minimal",
        "captions" => "low",
        "reframe" | "cut" => "balanced",
        "score" => "high",
        "audio" | "transcribe" => "low",
        _ => "balanced",
    }
}

impl Project {
    /// Record a finished stage, replacing any earlier record of the same
    /// stage (a re-run refreshes its timings, it does not duplicate them).
    pub fn record_stage(&mut self, record: StageRecord) {
        if let Some(slot) = self
            .stages
            .iter_mut()
            .find(|existing| existing.stage == record.stage)
        {
            *slot = record;
        } else {
            self.stages.push(record);
        }
    }

    /// Has this stage finished and been checkpointed?
    pub fn stage_done(&self, stage: &str) -> bool {
        self.stages.iter().any(|record| record.stage == stage)
    }

    /// The first stage not yet checkpointed, in canonical order.
    pub fn next_stage(&self) -> Option<&'static str> {
        STAGES.iter().find(|stage| !self.stage_done(stage)).copied()
    }

    /// Drop checkpoints from `stage` onwards (a changed input invalidates
    /// everything downstream of it).
    pub fn invalidate_from(&mut self, stage: &str) {
        if let Some(position) = STAGES.iter().position(|name| *name == stage) {
            let keep: Vec<&str> = STAGES[..position].to_vec();
            self.stages
                .retain(|record| keep.contains(&record.stage.as_str()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Niche, Platform};
    use crate::project::new_project;

    fn record(stage: &str, ms: u64) -> StageRecord {
        let now = Utc::now();
        StageRecord {
            stage: stage.into(),
            started_at: now,
            finished_at: now,
            duration_ms: ms,
            model: None,
            note: None,
        }
    }

    #[test]
    fn stages_checkpoint_in_order_and_a_rerun_replaces_its_record() {
        let mut project = new_project("t", Niche::Generic, Platform::TikTok, None, None);
        assert_eq!(project.next_stage(), Some("ingest"));
        project.record_stage(record("ingest", 10));
        project.record_stage(record("audio", 20));
        assert_eq!(project.next_stage(), Some("transcribe"));
        project.record_stage(record("audio", 99));
        assert_eq!(
            project.stages.len(),
            2,
            "re-record replaces, never duplicates"
        );
        assert_eq!(project.stages[1].duration_ms, 99);
    }

    #[test]
    fn invalidating_a_stage_drops_it_and_everything_after() {
        let mut project = new_project("t", Niche::Generic, Platform::TikTok, None, None);
        for stage in ["ingest", "audio", "transcribe", "score"] {
            project.record_stage(record(stage, 1));
        }
        project.invalidate_from("transcribe");
        assert!(project.stage_done("audio"));
        assert!(!project.stage_done("transcribe"));
        assert_eq!(project.next_stage(), Some("transcribe"));
    }

    #[test]
    fn effort_follows_the_engine_contract() {
        assert_eq!(effort_for("score"), "high");
        assert_eq!(effort_for("ingest"), "minimal");
        assert_eq!(effort_for("export"), "minimal");
        assert_eq!(effort_for("captions"), "low");
        assert_eq!(effort_for("reframe"), "balanced");
    }
}
