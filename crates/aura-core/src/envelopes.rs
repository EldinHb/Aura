//! Envelopes: an optional cap per session or per feature, in dollars, active
//! minutes or both (target-flow-addendum §4). At `envelope.wrap_up_pct` the
//! agent is told to wrap up; at 100 % Aura interrupts the sessions in scope
//! and the user decides (raise and resume, review, or stop).
//!
//! The types are in [`crate::types`] (`Envelope`, `EnvelopeScope`, …).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// `envelope.raise`: by an amount, or by a share of the current cap.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct EnvelopeRaise {
    pub id: String,
    #[serde(default)]
    #[ts(optional)]
    pub add_usd: Option<f64>,
    #[serde(default)]
    #[ts(optional)]
    pub add_minutes: Option<f64>,
    /// Raise every cap by this share, e.g. 50.
    #[serde(default)]
    #[ts(optional)]
    pub add_pct: Option<f64>,
    /// Send "Continue." to the sessions the envelope interrupted.
    #[serde(default)]
    pub resume: bool,
}

/// A cap in `envelope.set`: left out, it stays; null removes it.
pub type CapChange = Option<Option<f64>>;

/// Setting: the dollar cap a new session gets; empty: none.
pub const DEFAULT_USD_KEY: &str = "envelope.default_usd";
/// Setting: the minutes cap a new session gets; empty: none.
pub const DEFAULT_MINUTES_KEY: &str = "envelope.default_minutes";
/// Setting: the share of a cap at which the agent is told to wrap up.
pub const WRAP_UP_PCT_KEY: &str = "envelope.wrap_up_pct";
pub const WRAP_UP_PCT_DEFAULT: f64 = 80.0;

/// Check an envelope setting before it is stored. Other keys pass.
pub fn validate_setting(key: &str, value: &str) -> anyhow::Result<()> {
    match key {
        DEFAULT_USD_KEY | DEFAULT_MINUTES_KEY => {
            let v = value.trim();
            if !v.is_empty() && !v.parse::<f64>().is_ok_and(|n| n.is_finite() && n > 0.0) {
                anyhow::bail!("expected a positive number, or nothing for no cap, for {key}");
            }
        }
        WRAP_UP_PCT_KEY
            if !value
                .trim()
                .parse::<f64>()
                .is_ok_and(|n| (1.0..100.0).contains(&n)) =>
        {
            anyhow::bail!("expected a percentage from 1 to 99 for {key}");
        }
        _ => {}
    }
    Ok(())
}
