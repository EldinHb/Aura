//! The user's work actions (`work.*`) and the facts mods report.

use super::*;
use crate::work::WorkError;
use chrono::{DateTime, Utc};

impl Manager {
    /// Accept the session's work (`work.accept`). With `force`, also when a
    /// blocker holds it in `needs_you` (never with something pending).
    pub async fn work_accept(&self, id: &str, force: bool) -> Result<Session> {
        let _ = force;
        self.known(id)
    }

    /// Undo the user's Accept (`work.unaccept`).
    pub fn work_unaccept(&self, id: &str) -> Result<Session> {
        self.known(id)
    }

    /// Park the session until `until`, or until brought back (`work.later`).
    pub fn work_later(&self, id: &str, until: Option<DateTime<Utc>>) -> Result<Session> {
        let _ = until;
        self.known(id)
    }

    /// Bring a parked session back (`work.bring_back`).
    pub fn work_bring_back(&self, id: &str) -> Result<Session> {
        self.known(id)
    }

    /// Clear the session's blocker (`work.dismiss`).
    pub fn work_dismiss(&self, id: &str) -> Result<Session> {
        self.known(id)
    }

    /// The full Result card of a turn: the latest result's when `turn_id` is None.
    pub async fn work_result(&self, id: &str, turn_id: Option<&str>) -> Result<TurnResult> {
        let _ = turn_id;
        self.known(id)?;
        Err(WorkError::new("no_result", "this session has no result yet").into())
    }

    /// What happened since `since`: leaders only, the latest change per session.
    pub fn work_recap(&self, since: DateTime<Utc>) -> Result<Recap> {
        Ok(Recap {
            since,
            needs_you: 0,
            review: 0,
            done: 0,
            merged: 0,
            failed: 0,
            entries: vec![],
        })
    }

    /// A mod reports a pull request's state for a session. `source` is the
    /// mod's id; the host sets it, whatever the fact says.
    pub fn report_pr(&self, id: &str, pr: PrFact, source: &str) -> Result<Session> {
        let _ = (pr, source);
        self.known(id)
    }

    /// A mod forgets a pull request of a session.
    pub fn clear_pr(&self, id: &str, url: &str) -> Result<Session> {
        let _ = url;
        self.known(id)
    }

    /// The session, or `unknown_session`.
    fn known(&self, id: &str) -> Result<Session> {
        self.get_session(id)
            .map_err(|_| WorkError::new("unknown_session", format!("unknown session {id}")).into())
    }
}
