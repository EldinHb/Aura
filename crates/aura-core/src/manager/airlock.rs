//! The Airlock (`airlock.*`): staging, confirming and declining an agent's
//! external actions. See [`crate::airlock`].

use super::*;
use crate::airlock::{
    AirlockAction, AirlockFilter, AirlockStageRequest, AirlockStageResult, AirlockStageStatus,
};
use crate::work::WorkError;

/// What the Airlock holds in memory.
#[derive(Default)]
pub(super) struct State {}

impl Manager {
    /// Stage an agent's command if it is gated (`airlock.stage`).
    pub async fn airlock_stage(&self, req: AirlockStageRequest) -> Result<AirlockStageResult> {
        let _ = req;
        Ok(AirlockStageResult {
            status: AirlockStageStatus::NotGated,
            id: None,
            message: None,
        })
    }

    /// The Airlock's actions, newest first (`airlock.list`).
    pub fn airlock_list(&self, filter: AirlockFilter) -> Result<Vec<AirlockAction>> {
        let _ = filter;
        Ok(vec![])
    }

    /// One action (`airlock.get`).
    pub fn airlock_get(&self, id: &str) -> Result<AirlockAction> {
        Err(not_found(id))
    }

    /// Run a staged action the user confirmed (`airlock.confirm`). The
    /// fingerprint is the one the user saw; a change since makes it stale.
    pub async fn airlock_confirm(&self, id: &str, fingerprint: &str) -> Result<AirlockAction> {
        let _ = fingerprint;
        Err(not_found(id))
    }

    /// Decline a staged action (`airlock.decline`); the agent is told.
    pub async fn airlock_decline(&self, id: &str, note: Option<String>) -> Result<AirlockAction> {
        let _ = note;
        Err(not_found(id))
    }

    /// Stage a stale action again from its command (`airlock.restage`).
    pub async fn airlock_restage(&self, id: &str) -> Result<AirlockAction> {
        Err(not_found(id))
    }

    /// A completed item of a session (live, not replayed): stages from an
    /// `AURA-AIRLOCK-STAGE` line in a command's output. Changes nothing on
    /// the session; called under the event lock, so it must not block.
    pub(super) fn airlock_on_item_completed(&self, session_id: &str, item: &Item) {
        let _ = (session_id, item);
    }
}

fn not_found(id: &str) -> anyhow::Error {
    WorkError::new("not_found", format!("no airlock action {id}")).into()
}
