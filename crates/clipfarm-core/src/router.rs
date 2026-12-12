//! The engine model router, as clipfarm is allowed to use it.
//!
//! Contract (see avante `apps/web/ENGINE_MEDIA_CONTRACT.md`): all model calls
//! go through one resolver. Lane order is local-free first, then paid only
//! when the OpenRouter balance is above the $0.25 reserve; a credit error
//! falls back to the free lane instead of failing the job. Offline, the job
//! queues — it does not fail.
//!
//! clipfarm ships **local-first**: the deterministic scorer and a loopback
//! Ollama are the free lane, and there is no paid lane wired in by default.
//! A future paid lane registers through [`Router::register_paid`] with a
//! balance probe; until then `resolve` never returns a paid model, and every
//! record says so. No bare API call exists anywhere else in the crate.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Lane {
    LocalFree,
    Paid,
    QueuedOffline,
}

impl Lane {
    pub fn label(self) -> &'static str {
        match self {
            Lane::LocalFree => "local-free",
            Lane::Paid => "paid",
            Lane::QueuedOffline => "queued-offline",
        }
    }
}

/// The $0.25 reserve: paid lanes may spend only the balance above this.
pub const PAID_RESERVE_USD: f64 = 0.25;

/// What a stage asked for.
#[derive(Debug, Clone)]
pub struct RouterRequest {
    pub stage: String,
    pub effort: String,
    /// Escalate to a paid lane only when a cheap lane already failed twice.
    pub qa_failures: u32,
    pub online: bool,
}

/// The resolution: which lane, which model id, and why.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolution {
    pub lane: Lane,
    pub model: String,
    pub effort: String,
    pub reason: String,
}

impl Resolution {
    pub fn to_record(&self) -> crate::model::ModelRecord {
        crate::model::ModelRecord {
            lane: self.lane.label().into(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            reason: Some(self.reason.clone()),
        }
    }
}

/// A paid lane, registered by an explicit opt-in. Absent by default.
#[derive(Debug, Clone)]
pub struct PaidLane {
    pub model: String,
    /// Current OpenRouter balance in USD, from the host's own probe.
    pub balance_usd: f64,
}

#[derive(Debug, Clone, Default)]
pub struct Router {
    paid: Option<PaidLane>,
    local_model: Option<String>,
}

impl Router {
    /// Local-first router: the loopback model when one is configured
    /// (`dllama3.2` under Ollama), otherwise the deterministic scorer.
    pub fn local_first(local_model: Option<String>) -> Self {
        Self {
            paid: None,
            local_model,
        }
    }

    /// Register a paid lane. This is the only door to a paid model, and the
    /// $0.25 reserve is enforced in [`Router::resolve`], not by callers.
    pub fn register_paid(&mut self, lane: PaidLane) {
        self.paid = Some(lane);
    }

    pub fn has_paid(&self) -> bool {
        self.paid.is_some()
    }

    /// Resolve one stage's model. Never fails: offline queues, a thin
    /// balance stays free, and escalation needs two QA failures first.
    pub fn resolve(&self, request: &RouterRequest) -> Resolution {
        let free_model = self
            .local_model
            .clone()
            .unwrap_or_else(|| "clipfarm-heuristic".into());
        if !request.online {
            // Offline is a queue state, not an error: the local lanes below
            // still run, and only an escalation-only stage would wait.
            if request.qa_failures >= 2 {
                if let Some(paid) = &self.paid {
                    return Resolution {
                        lane: Lane::QueuedOffline,
                        model: paid.model.clone(),
                        effort: request.effort.clone(),
                        reason: "offline: paid escalation queued, local lane runs now".into(),
                    };
                }
            }
        }
        if request.qa_failures >= 2 {
            if let Some(paid) = &self.paid {
                if paid.balance_usd > PAID_RESERVE_USD {
                    return Resolution {
                        lane: Lane::Paid,
                        model: paid.model.clone(),
                        effort: request.effort.clone(),
                        reason: format!(
                            "escalated after {} QA failures; balance ${:.2} above ${:.2} reserve",
                            request.qa_failures, paid.balance_usd, PAID_RESERVE_USD
                        ),
                    };
                }
                return Resolution {
                    lane: Lane::LocalFree,
                    model: free_model,
                    effort: request.effort.clone(),
                    reason: format!(
                        "paid lane withheld: balance ${:.2} is not above the ${:.2} reserve",
                        paid.balance_usd, PAID_RESERVE_USD
                    ),
                };
            }
        }
        Resolution {
            lane: Lane::LocalFree,
            model: free_model,
            effort: request.effort.clone(),
            reason: "local lane first (engine lane order)".into(),
        }
    }

    /// A credit error from a paid lane falls back to free — it never fails
    /// the job. Returns the fallback resolution for the same request.
    pub fn on_credit_error(&self, request: &RouterRequest) -> Resolution {
        let mut lowered = request.clone();
        lowered.qa_failures = 0;
        let mut resolution = self.resolve(&lowered);
        resolution.reason = "credit error on paid lane; fell back to the free lane".into();
        resolution
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(qa_failures: u32, online: bool) -> RouterRequest {
        RouterRequest {
            stage: "score".into(),
            effort: "high".into(),
            qa_failures,
            online,
        }
    }

    #[test]
    fn local_lane_wins_by_default() {
        let router = Router::local_first(Some("llama3.2".into()));
        let resolution = router.resolve(&request(0, true));
        assert_eq!(resolution.lane, Lane::LocalFree);
        assert_eq!(resolution.model, "llama3.2");
        assert_eq!(resolution.effort, "high");
    }

    #[test]
    fn escalation_needs_two_qa_failures_and_balance_above_reserve() {
        let mut router = Router::local_first(None);
        router.register_paid(PaidLane {
            model: "vendor/model".into(),
            balance_usd: 1.00,
        });
        assert_eq!(router.resolve(&request(1, true)).lane, Lane::LocalFree);
        let escalated = router.resolve(&request(2, true));
        assert_eq!(escalated.lane, Lane::Paid);
        assert_eq!(escalated.model, "vendor/model");

        router.register_paid(PaidLane {
            model: "vendor/model".into(),
            balance_usd: 0.25,
        });
        let withheld = router.resolve(&request(3, true));
        assert_eq!(
            withheld.lane,
            Lane::LocalFree,
            "at the reserve, paid stays off"
        );
        assert!(withheld.reason.contains("reserve"));
    }

    #[test]
    fn offline_escalation_queues_instead_of_failing() {
        let mut router = Router::local_first(None);
        router.register_paid(PaidLane {
            model: "vendor/model".into(),
            balance_usd: 5.0,
        });
        let resolution = router.resolve(&request(2, false));
        assert_eq!(resolution.lane, Lane::QueuedOffline);
    }

    #[test]
    fn a_credit_error_falls_back_to_free() {
        let mut router = Router::local_first(Some("llama3.2".into()));
        router.register_paid(PaidLane {
            model: "vendor/model".into(),
            balance_usd: 5.0,
        });
        let resolution = router.on_credit_error(&request(2, true));
        assert_eq!(resolution.lane, Lane::LocalFree);
        assert!(resolution.reason.contains("fell back"));
    }
}
