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

/// What the envelope blocker's "Review what's there" (`r`) calls:
/// `{id}` → Session; the last turn becomes the result. Built by the
/// work-states track. Accepting a session blocked by an envelope needs
/// `work.accept {force: true}`.
pub const REVIEW_METHOD: &str = "work.result_from_last_turn";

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

/// What happened to an envelope when it was measured.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Nothing to act on.
    None,
    /// It crossed the wrap-up threshold: tell the agent to wrap up.
    WrapUp,
    /// It reached a cap: stop the sessions in scope.
    Reached,
}

/// What a scope has used.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Measure {
    /// None when a price in scope is unknown.
    pub used_usd: Option<f64>,
    pub used_minutes: f64,
}

/// The share of its caps an envelope has used, in percent, and the measure
/// that is furthest along; None when no cap can be enforced (only a dollar
/// cap, with the cost unknown).
pub fn used_pct(
    env: &crate::types::Envelope,
) -> Option<(f64, crate::types::EnvelopeMeasure, f64, f64)> {
    use crate::types::EnvelopeMeasure;
    let mut worst: Option<(f64, EnvelopeMeasure, f64, f64)> = None;
    let mut consider = |pct: f64, m, used, cap| {
        if worst.is_none_or(|(w, ..)| pct > w) {
            worst = Some((pct, m, used, cap));
        }
    };
    if let (Some(cap), Some(used), true) = (env.cap_usd, env.used_usd, env.cost_known) {
        consider(used / cap * 100.0, EnvelopeMeasure::Usd, used, cap);
    }
    if let Some(cap) = env.cap_minutes {
        consider(
            env.used_minutes / cap * 100.0,
            EnvelopeMeasure::Minutes,
            env.used_minutes,
            cap,
        );
    }
    worst
}

/// Measure `env` again and move its state: ok → wrap-up at `wrap_pct` (once
/// per cap value) → reached at 100 %. A reached envelope stays reached until
/// its caps are raised. A dollar cap with the cost unknown is paused.
pub fn evaluate(
    env: &mut crate::types::Envelope,
    m: Measure,
    wrap_pct: f64,
    now: chrono::DateTime<chrono::Utc>,
) -> Step {
    use crate::types::EnvelopeState;
    env.used_usd = m.used_usd;
    env.cost_known = m.used_usd.is_some();
    env.used_minutes = m.used_minutes;
    env.updated_at = now;
    if env.state == EnvelopeState::Reached {
        return Step::None;
    }
    let Some((pct, ..)) = used_pct(env) else {
        env.state = EnvelopeState::Paused;
        return Step::None;
    };
    if pct >= 100.0 {
        env.state = EnvelopeState::Reached;
        env.reached_at = Some(now);
        return Step::Reached;
    }
    if pct >= wrap_pct && env.wrap_up_sent_at.is_none() {
        env.state = EnvelopeState::WrapUp;
        env.wrap_up_sent_at = Some(now);
        return Step::WrapUp;
    }
    env.state = if env.wrap_up_sent_at.is_some() {
        EnvelopeState::WrapUp
    } else {
        EnvelopeState::Ok
    };
    Step::None
}

/// Minutes from now until a time cap's next threshold (the wrap-up, if not
/// sent yet, else the cap), with `running` turns in scope adding up; None
/// when nothing is running, there is no time cap, or it is reached.
pub fn minutes_until_next(
    env: &crate::types::Envelope,
    wrap_pct: f64,
    running: usize,
) -> Option<f64> {
    use crate::types::EnvelopeState;
    let cap = env.cap_minutes?;
    if running == 0 || env.state == EnvelopeState::Reached {
        return None;
    }
    let wrap = cap * wrap_pct / 100.0;
    let target = if env.wrap_up_sent_at.is_none() && env.used_minutes < wrap {
        wrap
    } else {
        cap
    };
    Some(((target - env.used_minutes) / running as f64).max(0.0))
}

/// Minutes for people, never rounded up: one decimal below 10 minutes
/// (2.78 → "2.7"), whole minutes above (61.9 → "61").
pub fn minutes_text(m: f64) -> String {
    if m < 10.0 {
        let t = (m.max(0.0) * 10.0).floor() / 10.0;
        if t.fract() == 0.0 {
            format!("{t:.0}")
        } else {
            format!("{t:.1}")
        }
    } else {
        format!("{:.0}", m.floor())
    }
}

/// The wrap-up message (target-flow-addendum §4.2).
pub fn wrap_up_message(env: &crate::types::Envelope, wrap_pct: f64) -> String {
    let what = match used_pct(env) {
        Some((_, crate::types::EnvelopeMeasure::Usd, used, cap)) => {
            format!("${used:.2} of ${cap:.2}")
        }
        Some((_, crate::types::EnvelopeMeasure::Minutes, used, cap)) => {
            format!("{} of {} min", minutes_text(used), minutes_text(cap))
        }
        None => "most of the budget".into(),
    };
    format!(
        "{}{what} used. Wrap up: finish the current step, commit, and report what is done \
         and what remains. Do not start new work.",
        crate::prompts::aura_header(&format!("Envelope {:.0}%", wrap_pct.floor()))
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Envelope, EnvelopeScope, EnvelopeState};

    fn env(cap_usd: Option<f64>, cap_minutes: Option<f64>) -> Envelope {
        Envelope {
            id: "e".into(),
            scope: EnvelopeScope::Session {
                session_id: "s".into(),
            },
            cap_usd,
            cap_minutes,
            used_usd: Some(0.0),
            used_minutes: 0.0,
            cost_known: true,
            state: EnvelopeState::Ok,
            wrap_up_sent_at: None,
            reached_at: None,
            updated_at: crate::now(),
        }
    }

    fn at(e: &mut Envelope, usd: Option<f64>, minutes: f64) -> Step {
        let m = Measure {
            used_usd: usd,
            used_minutes: minutes,
        };
        evaluate(e, m, 80.0, crate::now())
    }

    #[test]
    fn a_time_cap_is_timed_to_its_next_threshold() {
        let mut e = env(None, Some(1.0));
        e.used_minutes = 0.66;
        // 0.8 min is the wrap-up: 0.14 min away, half that with two turns running.
        assert!((minutes_until_next(&e, 80.0, 1).unwrap() - 0.14).abs() < 1e-9);
        assert!((minutes_until_next(&e, 80.0, 2).unwrap() - 0.07).abs() < 1e-9);
        e.wrap_up_sent_at = Some(crate::now());
        assert!((minutes_until_next(&e, 80.0, 1).unwrap() - 0.34).abs() < 1e-9);
        assert_eq!(minutes_until_next(&e, 80.0, 0), None);
    }

    #[test]
    fn minutes_are_never_rounded_up() {
        assert_eq!(minutes_text(2.78), "2.7");
        assert_eq!(minutes_text(3.0), "3");
        assert_eq!(minutes_text(0.66), "0.6");
        assert_eq!(minutes_text(61.9), "61");
        let mut e = env(None, Some(3.0));
        at(&mut e, Some(0.0), 2.78);
        assert!(wrap_up_message(&e, 80.0).contains("2.7 of 3 min used"));
    }

    #[test]
    fn wrap_up_once_at_80_then_reached_at_100() {
        let mut e = env(Some(5.0), None);
        assert_eq!(at(&mut e, Some(3.9), 0.0), Step::None);
        assert_eq!(e.state, EnvelopeState::Ok);
        assert_eq!(at(&mut e, Some(4.0), 0.0), Step::WrapUp);
        assert_eq!(at(&mut e, Some(4.5), 0.0), Step::None, "only once per cap");
        assert_eq!(e.state, EnvelopeState::WrapUp);
        assert!(wrap_up_message(&e, 80.0).contains("$4.50 of $5.00 used"));
        assert_eq!(at(&mut e, Some(5.02), 0.0), Step::Reached);
        assert_eq!(e.state, EnvelopeState::Reached);
        assert_eq!(at(&mut e, Some(6.0), 0.0), Step::None, "stays reached");
    }

    #[test]
    fn the_furthest_cap_counts_and_an_unknown_price_pauses_a_dollar_cap() {
        let mut e = env(Some(10.0), Some(60.0));
        assert_eq!(at(&mut e, Some(1.0), 50.0), Step::WrapUp);
        assert!(wrap_up_message(&e, 80.0).contains("50 of 60 min"));
        // Unpriced: the time cap still holds.
        assert_eq!(at(&mut e, None, 61.0), Step::Reached);

        let mut usd_only = env(Some(1.0), None);
        assert_eq!(at(&mut usd_only, None, 500.0), Step::None);
        assert_eq!(usd_only.state, EnvelopeState::Paused);
        assert!(!usd_only.cost_known);
    }
}
