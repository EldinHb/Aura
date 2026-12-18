//! Envelopes (`envelope.*`): caps on what a session or a feature spends.
//! See [`crate::envelopes`].

use super::*;
use crate::envelopes::{CapChange, EnvelopeRaise};
use crate::work::WorkError;

/// What the envelopes hold in memory.
#[derive(Default)]
pub(super) struct State {}

impl Manager {
    /// Every envelope (`envelope.list`).
    pub fn envelope_list(&self) -> Result<Vec<Envelope>> {
        Ok(vec![])
    }

    /// The envelope of a scope, if it has one (`envelope.get`).
    pub fn envelope_get(&self, scope: &EnvelopeScope) -> Result<Option<Envelope>> {
        let _ = scope;
        Ok(None)
    }

    /// Set or change a scope's caps (`envelope.set`); None when it has none left.
    pub async fn envelope_set(
        &self,
        scope: EnvelopeScope,
        cap_usd: CapChange,
        cap_minutes: CapChange,
    ) -> Result<Option<Envelope>> {
        let _ = (scope, cap_usd, cap_minutes);
        Ok(None)
    }

    /// Raise a reached envelope's caps, clear its blocker, and resume what
    /// it interrupted when asked (`envelope.raise`).
    pub async fn envelope_raise(&self, raise: EnvelopeRaise) -> Result<Envelope> {
        Err(WorkError::new("not_found", format!("no envelope {}", raise.id)).into())
    }

    /// A session's usage changed or a turn ended (live): check the
    /// envelopes over it. Changes nothing on the session here; called under
    /// the event lock, so it must not block.
    pub(super) fn envelopes_on_usage(&self, session_id: &str) {
        let _ = session_id;
    }
}
