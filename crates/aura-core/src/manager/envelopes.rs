//! Envelopes (`envelope.*`): caps on what a session or a feature spends.
//! See [`crate::envelopes`].

use super::*;
use crate::envelopes::{self as en, CapChange, EnvelopeRaise, Measure, Step};
use crate::work::WorkError;
use serde::{Deserialize, Serialize};

/// Feature-record namespace of the envelopes, by id.
const ENVELOPES: &str = "envelopes";
/// Stored events read per page when an envelope counts past turns.
const PAGE: usize = 2000;

/// How often the B2 tick runs: envelopes of running turns, Airlock expiry,
/// collision refreshes.
pub(super) const TICK: std::time::Duration = std::time::Duration::from_secs(30);

/// An envelope with what it keeps besides the contract's fields.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Stored {
    envelope: Envelope,
    /// Minutes of finished turns in scope.
    closed_minutes: f64,
    /// The sessions the envelope interrupted, resumed by `envelope.raise`.
    #[serde(default)]
    interrupted: Vec<SessionId>,
    /// The used share last announced, for `EnvelopeChanged` every 5 %.
    #[serde(default)]
    announced_pct: f64,
}

/// What the envelopes hold in memory.
#[derive(Default)]
pub(super) struct State {
    loaded: bool,
    envelopes: BTreeMap<String, Stored>,
    /// Each running session's usage when its turn started, for what the
    /// turn has spent so far.
    turn_start: HashMap<SessionId, Usage>,
    /// One check at a time, so a threshold is acted on once.
    checking: Arc<tokio::sync::Mutex<()>>,
    /// Each envelope's timer for its time cap's next threshold: a newer
    /// one makes an older one return without checking.
    timers: HashMap<String, u64>,
    /// When each session's running turn started, as its `TurnStarted` said:
    /// the turn's minutes are counted from it when a completion ends it,
    /// whatever that completion says (Claude ends a turn it was sent a
    /// message in as one that never started, of no length).
    turn_began: HashMap<SessionId, chrono::DateTime<chrono::Utc>>,
}

impl Manager {
    /// The B2 tick, for as long as the manager lives.
    pub(super) fn spawn_b2_tick(&self) {
        let weak = Arc::downgrade(&self.inner);
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        rt.spawn(async move {
            let mut every = tokio::time::interval(TICK);
            every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            every.tick().await;
            loop {
                every.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                let m = Manager { inner };
                m.airlock_tick();
                m.envelopes_tick().await;
                m.collisions_tick();
            }
        });
    }

    fn envelopes_load(&self) {
        let mut st = self.inner.envelopes.lock();
        if st.loaded {
            return;
        }
        st.loaded = true;
        for (id, json) in self
            .inner
            .store
            .feature_records(ENVELOPES)
            .unwrap_or_default()
        {
            if let Ok(s) = serde_json::from_str::<Stored>(&json) {
                st.envelopes.insert(id, s);
            }
        }
    }

    /// Keep `s` and tell the clients when `announce`.
    fn envelope_save(&self, s: &Stored, announce: bool) {
        // Finished turns only add minutes; one counted meanwhile stays counted.
        let mut s = s.clone();
        if let Some(cur) = self.inner.envelopes.lock().envelopes.get(&s.envelope.id) {
            s.closed_minutes = s.closed_minutes.max(cur.closed_minutes);
        }
        let s = &s;
        if let Err(e) = self.inner.store.save_feature_record(
            ENVELOPES,
            &s.envelope.id,
            &serde_json::to_string(s).unwrap_or_default(),
        ) {
            tracing::warn!("could not store envelope {}: {e}", s.envelope.id);
        }
        self.inner
            .envelopes
            .lock()
            .envelopes
            .insert(s.envelope.id.clone(), s.clone());
        if announce {
            self.broadcast(Event::EnvelopeChanged {
                envelope: s.envelope.clone(),
            });
        }
    }

    fn wrap_pct(&self) -> f64 {
        self.get_setting(en::WRAP_UP_PCT_KEY)
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(en::WRAP_UP_PCT_DEFAULT)
    }

    /// The feature owner a session works for (itself when it is one).
    fn feature_owner_of(&self, s: &Session) -> Option<SessionId> {
        let mut cur = s.clone();
        for _ in 0..16 {
            if cur.feature_owner {
                return Some(cur.id);
            }
            cur = self.get_session(cur.orchestrator_id.as_deref()?).ok()?;
        }
        None
    }

    /// The live sessions an envelope covers.
    fn scope_sessions(&self, scope: &EnvelopeScope) -> Vec<Session> {
        match scope {
            EnvelopeScope::Session { session_id } => {
                self.get_session(session_id).into_iter().collect()
            }
            EnvelopeScope::Feature { owner_id } => self
                .list_sessions()
                .into_iter()
                .filter(|s| {
                    &s.id == owner_id || self.feature_owner_of(s).as_ref() == Some(owner_id)
                })
                .collect(),
        }
    }

    /// The session holding the envelope's blocker and messages.
    fn scope_head(scope: &EnvelopeScope) -> &str {
        match scope {
            EnvelopeScope::Session { session_id } => session_id,
            EnvelopeScope::Feature { owner_id } => owner_id,
        }
    }

    fn in_scope(&self, scope: &EnvelopeScope, s: &Session) -> bool {
        match scope {
            EnvelopeScope::Session { session_id } => &s.id == session_id,
            EnvelopeScope::Feature { owner_id } => {
                &s.id == owner_id || self.feature_owner_of(s).as_ref() == Some(owner_id)
            }
        }
    }

    /// Whether Aura knows what a session's model costs.
    fn priced(s: &Session) -> bool {
        s.provider == ProviderKind::Claude
            || s.model
                .as_deref()
                .is_some_and(|m| crate::pricing::price(m).is_some())
    }

    /// What the running turn of `s` has spent so far, when it can be told.
    fn in_flight_usd(&self, s: &Session) -> Option<f64> {
        let start = self.inner.envelopes.lock().turn_start.get(&s.id).cloned()?;
        let spent = s.usage.since(&start);
        if let Some(c) = spent.total_cost_usd.filter(|c| *c > 0.0) {
            return Some(c);
        }
        // Only cumulative token counts are spend; a report of the context
        // size (Claude's, mid-turn) is not. Claude reports what a turn cost
        // when it ends, so its dollar cap holds at turn end, its time cap live.
        if !s.usage.running_totals || !start.running_totals {
            return None;
        }
        let counting = if s.provider == ProviderKind::Codex {
            crate::pricing::CachedTokens::Included
        } else {
            crate::pricing::CachedTokens::Separate
        };
        crate::pricing::estimate(
            s.model.as_deref()?,
            spent.input_tokens,
            spent.output_tokens,
            spent.cached_input_tokens,
            spent.cache_write_tokens,
            counting,
        )
    }

    /// Dollars and active minutes of an envelope's scope now.
    fn measure(&self, stored: &Stored) -> Measure {
        let sessions = self.scope_sessions(&stored.envelope.scope);
        let (closed_usd, unpriced) = match &stored.envelope.scope {
            EnvelopeScope::Session { session_id } => self
                .usage_session(&crate::usage::SessionUsageQuery {
                    id: session_id.clone(),
                    include_workers: false,
                })
                .map(|u| (u.totals.cost_usd, u.totals.unpriced_turns > 0))
                .unwrap_or((0.0, false)),
            EnvelopeScope::Feature { owner_id } => self
                .feature_cost(owner_id)
                .map(|c| {
                    (
                        c.totals.cost_usd,
                        c.sessions.iter().any(|s| s.unknown_price),
                    )
                })
                .unwrap_or((0.0, false)),
        };
        let known = !unpriced && sessions.iter().all(Self::priced);
        let now = crate::now();
        let mut running_minutes = 0.0;
        let mut running_usd = 0.0;
        for s in &sessions {
            let started = self
                .inner
                .runtimes
                .lock()
                .get(&s.id)
                .and_then(|r| r.current_turn.as_ref().map(|t| t.started_at));
            if let Some(started) = started {
                running_minutes += (now - started).num_milliseconds().max(0) as f64 / 60_000.0;
                running_usd += self.in_flight_usd(s).unwrap_or(0.0);
            }
        }
        Measure {
            used_usd: known.then_some(closed_usd + running_usd),
            used_minutes: stored.closed_minutes + running_minutes,
        }
    }

    /// Minutes of the turns already finished in scope, from the history.
    fn past_minutes(&self, scope: &EnvelopeScope) -> f64 {
        let mut minutes = 0.0;
        for s in self.scope_sessions(scope) {
            let mut after = 0;
            loop {
                let Ok(page) = self.inner.store.events(&s.id, after, PAGE) else {
                    break;
                };
                for e in &page {
                    if let Event::TurnCompleted { turn, .. } = &e.event {
                        minutes += turn_minutes(turn);
                    }
                }
                match page.last() {
                    Some(last) if page.len() == PAGE => after = last.seq,
                    _ => break,
                }
            }
        }
        minutes
    }

    // ------------------------------------------------------------- the RPCs

    /// Every envelope (`envelope.list`).
    pub fn envelope_list(&self) -> Result<Vec<Envelope>> {
        self.envelopes_load();
        Ok(self
            .inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .map(|s| s.envelope.clone())
            .collect())
    }

    /// The envelope of a scope, if it has one (`envelope.get`).
    pub fn envelope_get(&self, scope: &EnvelopeScope) -> Result<Option<Envelope>> {
        Ok(self.stored_for(scope).map(|s| s.envelope))
    }

    fn stored_for(&self, scope: &EnvelopeScope) -> Option<Stored> {
        self.envelopes_load();
        self.inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .find(|s| &s.envelope.scope == scope)
            .cloned()
    }

    /// Set or change a scope's caps (`envelope.set`); None when it has none left.
    /// Raising or removing a cap is the user's, from Aura's window or a
    /// paired device (`trusted`); adding or lowering one is anyone's.
    pub async fn envelope_set(
        &self,
        scope: EnvelopeScope,
        cap_usd: CapChange,
        cap_minutes: CapChange,
        trusted: bool,
    ) -> Result<Option<Envelope>> {
        let head = self.get_session(Self::scope_head(&scope)).map_err(|_| {
            WorkError::new(
                "unknown_session",
                format!("unknown session {}", Self::scope_head(&scope)),
            )
        })?;
        if matches!(scope, EnvelopeScope::Feature { .. }) && !head.feature_owner {
            return Err(WorkError::new(
                "not_feature_owner",
                "a feature envelope needs a feature owner",
            )
            .into());
        }
        for cap in [cap_usd, cap_minutes].into_iter().flatten().flatten() {
            if !cap.is_finite() || cap <= 0.0 {
                return Err(
                    WorkError::new("invalid_cap", "a cap must be a positive number").into(),
                );
            }
        }
        if !trusted {
            if let Some(cur) = self.stored_for(&scope) {
                let looser = |cur: Option<f64>, change: CapChange| match (cur, change) {
                    (Some(_), Some(None)) => true,
                    (Some(c), Some(Some(n))) => n > c,
                    _ => false,
                };
                if looser(cur.envelope.cap_usd, cap_usd)
                    || looser(cur.envelope.cap_minutes, cap_minutes)
                {
                    return Err(not_window());
                }
            }
        }
        let mut stored = match self.stored_for(&scope) {
            Some(s) => s,
            None => Stored {
                envelope: Envelope {
                    id: crate::new_id(),
                    scope: scope.clone(),
                    cap_usd: None,
                    cap_minutes: None,
                    used_usd: Some(0.0),
                    used_minutes: 0.0,
                    cost_known: true,
                    state: EnvelopeState::Ok,
                    wrap_up_sent_at: None,
                    reached_at: None,
                    updated_at: crate::now(),
                },
                closed_minutes: self.past_minutes(&scope),
                interrupted: vec![],
                announced_pct: 0.0,
            },
        };
        let m = self.measure(&stored);
        if let Some(Some(cap)) = cap_usd {
            let Some(used) = m.used_usd else {
                let model = self
                    .scope_sessions(&scope)
                    .into_iter()
                    .find(|s| !Self::priced(s))
                    .and_then(|s| s.model.or(s.agent))
                    .unwrap_or_else(|| "a model in scope".into());
                return Err(WorkError::new(
                    "cost_unknown",
                    format!("Cost unknown for {model}. Use a time cap."),
                )
                .into());
            };
            if cap <= used {
                return Err(WorkError::new(
                    "invalid_cap",
                    format!("${used:.2} is already used; set a cap above it"),
                )
                .into());
            }
        }
        if let Some(Some(cap)) = cap_minutes {
            if cap <= m.used_minutes {
                return Err(WorkError::new(
                    "invalid_cap",
                    format!(
                        "{} min are already used; set a cap above it",
                        en::minutes_text(m.used_minutes)
                    ),
                )
                .into());
            }
        }
        let e = &mut stored.envelope;
        if let Some(c) = cap_usd {
            e.cap_usd = c;
        }
        if let Some(c) = cap_minutes {
            e.cap_minutes = c;
        }
        if e.cap_usd.is_none() && e.cap_minutes.is_none() {
            self.inner.envelopes.lock().envelopes.remove(&e.id);
            let _ = self.inner.store.delete_feature_record(ENVELOPES, &e.id);
            self.clear_envelope_blocker(&scope, &e.id);
            return Ok(None);
        }
        self.reopen(&mut stored, m);
        let step = en::evaluate(&mut stored.envelope, m, self.wrap_pct(), crate::now());
        self.envelope_save(&stored, true);
        self.envelope_act(stored.clone(), step).await;
        Ok(Some(
            self.stored_for(&scope)
                .map(|s| s.envelope)
                .unwrap_or(stored.envelope),
        ))
    }

    /// New caps above what is used: a reached envelope is open again, and
    /// a wrap-up already sent is sent again when the new cap nears.
    fn reopen(&self, stored: &mut Stored, m: Measure) {
        let e = &mut stored.envelope;
        let probe = Envelope {
            used_usd: m.used_usd,
            cost_known: m.used_usd.is_some(),
            used_minutes: m.used_minutes,
            ..e.clone()
        };
        let pct = en::used_pct(&probe).map(|(p, ..)| p).unwrap_or(0.0);
        if pct < 100.0 && e.state == EnvelopeState::Reached {
            e.state = EnvelopeState::Ok;
            e.reached_at = None;
            self.clear_envelope_blocker(&e.scope, &e.id);
        }
        if pct < self.wrap_pct() {
            e.wrap_up_sent_at = None;
        }
    }

    /// Raise a reached envelope's caps, clear its blocker, and resume what
    /// it interrupted when asked (`envelope.raise`).
    pub async fn envelope_raise(&self, raise: EnvelopeRaise, trusted: bool) -> Result<Envelope> {
        if !trusted {
            return Err(not_window());
        }
        self.envelopes_load();
        let mut stored = self
            .inner
            .envelopes
            .lock()
            .envelopes
            .get(&raise.id)
            .cloned()
            .ok_or_else(|| WorkError::new("not_found", format!("no envelope {}", raise.id)))?;
        let e = &mut stored.envelope;
        let pct = raise.add_pct.unwrap_or(0.0);
        if pct < 0.0
            || raise.add_usd.is_some_and(|a| a <= 0.0)
            || raise.add_minutes.is_some_and(|a| a <= 0.0)
        {
            return Err(WorkError::new("invalid_cap", "raise by a positive amount").into());
        }
        if pct == 0.0 && raise.add_usd.is_none() && raise.add_minutes.is_none() {
            return Err(WorkError::new("invalid_cap", "say how much to raise it by").into());
        }
        if let Some(cap) = e.cap_usd.as_mut() {
            *cap += raise.add_usd.unwrap_or(0.0) + *cap * pct / 100.0;
        } else if let Some(add) = raise.add_usd {
            e.cap_usd = Some(add + e.used_usd.unwrap_or(0.0));
        }
        if let Some(cap) = e.cap_minutes.as_mut() {
            *cap += raise.add_minutes.unwrap_or(0.0) + *cap * pct / 100.0;
        } else if let Some(add) = raise.add_minutes {
            e.cap_minutes = Some(add + e.used_minutes);
        }
        let m = self.measure(&stored);
        self.reopen(&mut stored, m);
        let step = en::evaluate(&mut stored.envelope, m, self.wrap_pct(), crate::now());
        if stored.envelope.state == EnvelopeState::Reached {
            self.envelope_save(&stored, true);
            return Err(WorkError::new(
                "invalid_cap",
                "still at or past the new cap; raise it more",
            )
            .into());
        }
        let resume = std::mem::take(&mut stored.interrupted);
        self.envelope_save(&stored, true);
        self.clear_envelope_blocker(&stored.envelope.scope, &stored.envelope.id);
        self.envelope_act(stored.clone(), step).await;
        if raise.resume {
            for id in resume {
                let input = Input {
                    text: "Continue.".into(),
                    ..Default::default()
                };
                if let Err(e) = self.send(&id, input).await {
                    tracing::warn!("could not resume {id} after raising its envelope: {e:#}");
                }
            }
        }
        Ok(stored.envelope)
    }

    fn clear_envelope_blocker(&self, scope: &EnvelopeScope, envelope_id: &str) {
        let head = Self::scope_head(scope).to_string();
        let ours = |b: &Option<Blocker>| matches!(b, Some(Blocker::Envelope { envelope_id: id, .. }) if id == envelope_id);
        if self.get_session(&head).is_ok_and(|s| ours(&s.blocker)) {
            let _ = self.update_session(&head, |s| {
                if ours(&s.blocker) {
                    s.blocker = None;
                }
            });
            self.refresh_work(&head, crate::work::Cause::Event);
        }
    }

    /// A new session gets the default caps, when they are set: an agent
    /// session, a worker an orchestrator starts too. A dollar default with
    /// the session's price unknown is left out; a time default still holds.
    pub(super) async fn apply_envelope_defaults(&self, s: &Session) {
        if s.mode != SessionMode::Structured {
            return;
        }
        let cap = |key: &str| {
            self.get_setting(key)
                .ok()
                .flatten()
                .and_then(|v| v.trim().parse::<f64>().ok())
                .filter(|v| v.is_finite() && *v > 0.0)
        };
        let usd = cap(en::DEFAULT_USD_KEY).filter(|_| Self::priced(s));
        let minutes = cap(en::DEFAULT_MINUTES_KEY);
        if usd.is_none() && minutes.is_none() {
            return;
        }
        let scope = EnvelopeScope::Session {
            session_id: s.id.clone(),
        };
        if let Err(e) = self
            .envelope_set(scope, usd.map(Some), minutes.map(Some), true)
            .await
        {
            tracing::warn!("could not give {} its default envelope: {e:#}", s.id);
        }
    }

    /// Refuses a turn for a session under a reached envelope: until it is
    /// raised, nothing starts one (the user, an orchestrator, a report, a note).
    pub(super) fn envelope_allows_turn(&self, session_id: &str) -> Result<()> {
        self.envelopes_load();
        let Ok(s) = self.get_session(session_id) else {
            return Ok(());
        };
        let reached = self
            .inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .find(|st| {
                st.envelope.state == EnvelopeState::Reached && self.in_scope(&st.envelope.scope, &s)
            })
            .map(|st| st.envelope.clone());
        match reached {
            Some(e) => Err(WorkError::new(
                "envelope_reached",
                match en::used_pct(&e) {
                    Some((_, EnvelopeMeasure::Usd, used, cap)) => {
                        format!("Envelope reached: ${used:.2} of ${cap:.2}. Raise it to continue.")
                    }
                    Some((_, _, used, cap)) => {
                        format!(
                            "Envelope reached: {} of {} min. Raise it to continue.",
                            en::minutes_text(used),
                            en::minutes_text(cap)
                        )
                    }
                    None => "Envelope reached. Raise it to continue.".into(),
                },
            )
            .into()),
            None => Ok(()),
        }
    }

    /// Stop a session's turn for its envelope: interrupt, again if it is
    /// still running, and stop the agent when it does not listen.
    async fn envelope_stop(&self, id: &str) {
        let running = |m: &Manager| {
            m.inner
                .runtimes
                .lock()
                .get(id)
                .is_some_and(|r| r.current_turn.is_some())
        };
        for attempt in 0..3 {
            if let Err(e) = self.interrupt(id).await {
                tracing::warn!(
                    "could not stop {id} at its envelope (try {}): {e:#}",
                    attempt + 1
                );
            }
            tokio::time::sleep(std::time::Duration::from_millis(500 * (attempt + 1))).await;
            if !running(self) {
                return;
            }
        }
        if let Err(e) = self.stop(id).await {
            tracing::warn!("could not stop the agent of {id} at its envelope: {e:#}");
        }
    }

    // ------------------------------------------------------------ measuring

    /// A session's turn started or ended, or its usage changed (live):
    /// count it and check the envelopes over it. Called under the event
    /// lock: the checking runs on its own.
    pub(super) fn envelopes_on_usage(&self, session_id: &str, ev: &Event) {
        self.envelopes_load();
        match ev {
            Event::TurnStarted { turn, .. } => {
                self.inner
                    .envelopes
                    .lock()
                    .turn_began
                    .insert(session_id.to_string(), turn.started_at.min(crate::now()));
                if let Ok(s) = self.get_session(session_id) {
                    self.inner
                        .envelopes
                        .lock()
                        .turn_start
                        .insert(s.id.clone(), s.usage.clone());
                }
            }
            Event::TurnCompleted { turn, .. } => {
                let began = {
                    let mut st = self.inner.envelopes.lock();
                    st.turn_start.remove(session_id);
                    st.turn_began.remove(session_id)
                };
                let Ok(s) = self.get_session(session_id) else {
                    return;
                };
                // The running turn's time, from when it started (what the
                // measure counted while it ran), so the total never drops;
                // a completion with no turn running adds its own length,
                // 0 for one that never started.
                let minutes = match began {
                    Some(start) => {
                        let end = turn.ended_at.unwrap_or_else(crate::now);
                        ((end - start).num_milliseconds().max(0) as f64 / 60_000.0)
                            .max(turn_minutes(turn))
                    }
                    None => turn_minutes(turn),
                };
                let ids: Vec<Stored> = self
                    .inner
                    .envelopes
                    .lock()
                    .envelopes
                    .values()
                    .filter(|st| self.in_scope(&st.envelope.scope, &s))
                    .cloned()
                    .collect();
                for mut st in ids {
                    st.closed_minutes += minutes;
                    self.inner
                        .envelopes
                        .lock()
                        .envelopes
                        .insert(st.envelope.id.clone(), st);
                }
            }
            _ => {}
        }
        let Ok(s) = self.get_session(session_id) else {
            return;
        };
        let ids: Vec<String> = self
            .inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .filter(|st| self.in_scope(&st.envelope.scope, &s))
            .map(|st| st.envelope.id.clone())
            .collect();
        if ids.is_empty() {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            for id in ids {
                me.envelope_check(&id).await;
            }
        });
    }

    /// Envelopes with a turn running in scope are checked on the tick.
    async fn envelopes_tick(&self) {
        if !self.inner.envelopes.lock().loaded {
            return;
        }
        let running: Vec<SessionId> = self
            .inner
            .runtimes
            .lock()
            .iter()
            .filter(|(_, r)| r.current_turn.is_some())
            .map(|(id, _)| id.clone())
            .collect();
        let ids: Vec<String> = self
            .inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .filter(|st| {
                running.iter().any(|id| {
                    self.get_session(id)
                        .is_ok_and(|s| self.in_scope(&st.envelope.scope, &s))
                })
            })
            .map(|st| st.envelope.id.clone())
            .collect();
        for id in ids {
            self.envelope_check(&id).await;
        }
        // A turn that started anyway under a reached envelope is stopped.
        let reached: Vec<EnvelopeScope> = self
            .inner
            .envelopes
            .lock()
            .envelopes
            .values()
            .filter(|st| st.envelope.state == EnvelopeState::Reached)
            .map(|st| st.envelope.scope.clone())
            .collect();
        for scope in reached {
            for s in self.scope_sessions(&scope) {
                if running.contains(&s.id) {
                    self.envelope_stop(&s.id).await;
                }
            }
        }
    }

    /// Measure one envelope, keep it, and act on what it crossed.
    async fn envelope_check(&self, id: &str) {
        let gate = self.inner.envelopes.lock().checking.clone();
        let _one = gate.lock().await;
        let Some(mut stored) = self.inner.envelopes.lock().envelopes.get(id).cloned() else {
            return;
        };
        let before = stored.envelope.clone();
        let m = self.measure(&stored);
        let step = en::evaluate(&mut stored.envelope, m, self.wrap_pct(), crate::now());
        let pct = en::used_pct(&stored.envelope)
            .map(|(p, ..)| p)
            .unwrap_or(0.0);
        let announce = step != Step::None
            || stored.envelope.state != before.state
            || (pct - stored.announced_pct).abs() >= 5.0;
        if announce {
            stored.announced_pct = pct;
        }
        self.envelope_save(&stored, announce);
        let id = stored.envelope.id.clone();
        self.envelope_act(stored, step).await;
        // A time cap's 80 % and 100 % come at a known moment: be there,
        // rather than up to a tick late (or past the wrap-up altogether).
        // (Read under the lock, timed after it: the timer takes it again.)
        let now = self.inner.envelopes.lock().envelopes.get(&id).cloned();
        if let Some(stored) = now {
            self.time_cap_timer(&stored);
        }
    }

    /// Check the envelope again when its time cap's next threshold comes.
    fn time_cap_timer(&self, stored: &Stored) {
        let id = stored.envelope.id.clone();
        let generation = {
            let mut st = self.inner.envelopes.lock();
            let g = st.timers.entry(id.clone()).or_insert(0);
            *g += 1;
            *g
        };
        let running = self
            .scope_sessions(&stored.envelope.scope)
            .iter()
            .filter(|s| {
                self.inner
                    .runtimes
                    .lock()
                    .get(&s.id)
                    .is_some_and(|r| r.current_turn.is_some())
            })
            .count();
        let Some(minutes) = en::minutes_until_next(&stored.envelope, self.wrap_pct(), running)
        else {
            return;
        };
        // A little past the moment, so the measure has reached it.
        let delay = std::time::Duration::from_secs_f64(minutes * 60.0 + 0.05);
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let Some(inner) = weak.upgrade() else { return };
            let m = Manager { inner };
            let current = m.inner.envelopes.lock().timers.get(&id).copied();
            if current == Some(generation) {
                m.envelope_check(&id).await;
            }
        });
    }

    /// Wrap-up: tell the agent (mid-turn where the provider takes it).
    /// Reached: interrupt every running session in scope and block the head.
    async fn envelope_act(&self, mut stored: Stored, step: Step) {
        let head = Self::scope_head(&stored.envelope.scope).to_string();
        match step {
            Step::None => {}
            Step::WrapUp => {
                let text = en::wrap_up_message(&stored.envelope, self.wrap_pct());
                let Ok(s) = self.get_session(&head) else {
                    return;
                };
                let running = self
                    .inner
                    .runtimes
                    .lock()
                    .get(&head)
                    .is_some_and(|r| r.current_turn.is_some());
                // Claude takes a message mid-turn on stdin; Codex with
                // `turn/steer`; ACP and idle sessions when they are free.
                let now =
                    running && matches!(s.provider, ProviderKind::Claude | ProviderKind::Codex);
                if now {
                    let input = Input {
                        text: text.clone(),
                        steer: s.provider == ProviderKind::Codex,
                        ..Default::default()
                    };
                    if let Err(e) = self.send(&head, input).await {
                        tracing::warn!("could not send the wrap-up to {head}: {e:#}");
                        self.queue_note(&head, orchestrator::Note { text, about: None });
                    }
                } else {
                    self.queue_note(&head, orchestrator::Note { text, about: None });
                }
            }
            Step::Reached => {
                let Some((_, measure, used, cap)) = en::used_pct(&stored.envelope) else {
                    return;
                };
                // The turns to stop, and the sessions to resume on a raise.
                let running: Vec<SessionId> = self
                    .scope_sessions(&stored.envelope.scope)
                    .into_iter()
                    .filter(|s| {
                        self.inner
                            .runtimes
                            .lock()
                            .get(&s.id)
                            .is_some_and(|r| r.current_turn.is_some())
                    })
                    .map(|s| s.id)
                    .collect();
                let mut interrupted = running.clone();
                if !interrupted.contains(&head) && self.get_session(&head).is_ok() {
                    // The head is resumed too: it is the one the user talks to.
                    interrupted.insert(0, head.clone());
                }
                stored.interrupted = interrupted;
                // Blocked first, so the user sees it at the moment it is
                // reached; then the turns are stopped (which may take retries).
                let blocker = Blocker::Envelope {
                    envelope_id: stored.envelope.id.clone(),
                    measure,
                    used,
                    cap,
                };
                let _ = self.update_session(&head, |s| s.blocker = Some(blocker));
                // Needs you, envelope reached: the work state says so now.
                self.refresh_work(&head, crate::work::Cause::Event);
                self.envelope_save(&stored, true);
                for id in running {
                    self.envelope_stop(&id).await;
                }
            }
        }
    }
}

fn not_window() -> anyhow::Error {
    WorkError::new(
        "not_window",
        "raising or removing an envelope is done in Aura's window or on a paired device",
    )
    .into()
}

fn turn_minutes(turn: &Turn) -> f64 {
    match turn.ended_at {
        Some(end) => (end - turn.started_at).num_milliseconds().max(0) as f64 / 60_000.0,
        None => 0.0,
    }
}
