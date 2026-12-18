//! One pending question per CLI login. A scheduled plan is sealed: it
//! contains exactly the sessions the user selected, never later arrivals.
use super::*;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

const RECORDS: &str = "usage_limit_resumes";

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ResumePlan {
    pub id: String,
    pub revision: u32,
    pub provider: ProviderKind,
    pub account_key: String,
    pub resets_at: Option<DateTime<Utc>>,
    pub session_ids: Vec<SessionId>,
    pub resume_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize, TS)]
#[ts(export)]
pub struct ResumeDecision {
    pub id: String,
    pub revision: u32,
    // An empty selection declines. A missing time means reset + one minute.
    pub session_ids: Vec<SessionId>,
    pub at: Option<DateTime<Utc>>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Plans {
    plans: Vec<ResumePlan>,
    // Also hold automatic reports for declined sessions until a manual
    // message. Otherwise a worker could wake a stopped owner without consent.
    stopped: HashSet<SessionId>,
}

impl Plans {
    fn remove(&mut self, id: &str) {
        self.stopped.remove(id);
        self.plans.retain_mut(|p| {
            if p.session_ids.iter().any(|s| s == id) {
                p.session_ids.retain(|s| s != id);
                p.revision += 1;
            }
            !p.session_ids.is_empty()
        });
    }
}

impl Manager {
    pub(super) fn restore_limits(&self) -> Result<()> {
        for (_, json) in self.inner.store.feature_records(RECORDS)? {
            let mut plans: Plans = serde_json::from_str(&json).unwrap_or_else(|e| {
                tracing::warn!("Ignoring unreadable usage resume plans: {e}");
                Plans::default()
            });
            for id in plans.stopped.clone() {
                if self.get_session(&id).is_err() {
                    plans.remove(&id);
                }
            }
            *self.inner.limits.lock() = plans;
        }
        Ok(())
    }

    pub fn resume_plans(&self) -> Vec<ResumePlan> {
        self.inner.limits.lock().plans.clone()
    }

    pub(super) fn limit_stopped(&self, id: &str) -> bool {
        self.inner.limits.lock().stopped.contains(id)
    }

    // Write the whole change atomically, including removal from any earlier
    // plan. Do not acknowledge consent or consume it if persistence failed.
    fn edit_plans(&self, edit: impl FnOnce(&mut Plans) -> Result<()>) -> Result<()> {
        let mut current = self.inner.limits.lock();
        let mut next = current.clone();
        edit(&mut next)?;
        self.inner
            .store
            .save_feature_record(RECORDS, "plans", &serde_json::to_string(&next)?)?;
        *current = next;
        self.broadcast(Event::ResumePlansChanged {});
        Ok(())
    }

    pub(super) fn forget_limit(&self, id: &str) -> Result<()> {
        if self.limit_stopped(id) {
            self.edit_plans(|state| {
                state.remove(id);
                Ok(())
            })?;
        }
        Ok(())
    }

    pub(super) fn record_limit(&self, ev: &mut Event) -> Result<()> {
        let Event::UsageLimitReached {
            session_id,
            provider,
            account_key,
            resets_at,
            ..
        } = ev
        else {
            return Ok(());
        };
        let s = self.get_session(session_id)?;
        if s.archived || s.provider != *provider {
            return Ok(());
        }
        if let Some(agent) = s.agent.filter(|_| *provider == ProviderKind::Acp) {
            *account_key = agent;
        }
        self.edit_plans(|state| {
            state.remove(session_id);
            state.stopped.insert(session_id.clone());
            if let Some(p) = state.plans.iter_mut().find(|p| {
                p.provider == *provider && p.account_key == *account_key && p.resume_at.is_none()
            }) {
                p.session_ids.push(session_id.clone());
                p.resets_at = p.resets_at.max(*resets_at);
                p.revision += 1;
            } else {
                state.plans.push(ResumePlan {
                    id: crate::new_id(),
                    revision: 1,
                    provider: *provider,
                    account_key: account_key.clone(),
                    session_ids: vec![session_id.clone()],
                    resets_at: *resets_at,
                    resume_at: None,
                });
            }
            Ok(())
        })
    }

    pub fn decide_resume(&self, d: ResumeDecision) -> Result<()> {
        // Serialize cancellation with the timer's membership check and claim.
        let _applying = self.inner.applying.lock();
        self.edit_plans(|state| {
            let p = state
                .plans
                .iter_mut()
                .find(|p| {
                    p.id == d.id
                        && p.revision == d.revision
                        && (p.resume_at.is_none() || d.session_ids.is_empty())
                })
                .context("The affected sessions changed. Check the list again.")?;
            if !d.session_ids.iter().all(|id| p.session_ids.contains(id)) {
                bail!("Select only sessions in this plan");
            }
            if d.session_ids.is_empty() {
                state.plans.retain(|p| p.id != d.id);
                return Ok(());
            }
            p.revision += 1;
            p.session_ids.retain(|id| d.session_ids.contains(id));
            p.resume_at = Some(match d.at {
                Some(at) if at > crate::now() => at,
                Some(_) => bail!("Choose a time in the future"),
                None => p
                    .resets_at
                    .and_then(|t| t.checked_add_signed(Duration::minutes(1)))
                    .context("Reset time unknown. Choose a time.")?,
            });
            Ok(())
        })
    }

    pub fn launch_usage_resumes(&self) {
        let me = self.clone();
        tokio::spawn(async move {
            while !me.is_shutting_down() {
                me.resume_due(crate::now()).await;
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        });
    }

    async fn resume_due(&self, now: DateTime<Utc>) {
        let mut due = Vec::new();
        for p in self
            .resume_plans()
            .into_iter()
            .filter(|p| p.resume_at.is_some_and(|t| t <= now))
        {
            for id in p.session_ids {
                if let Ok(s) = self.get_session(&id) {
                    due.push((p.id.clone(), s));
                }
            }
        }
        // Children first, including nested orchestrators. Only tell an owner
        // about messages its workers actually accepted.
        let mut resumed: HashMap<String, Vec<String>> = HashMap::new();
        while !due.is_empty() {
            if self.is_shutting_down() {
                return;
            }
            let index = due
                .iter()
                .position(|(_, s)| {
                    !due.iter()
                        .any(|(_, w)| w.orchestrator_id.as_ref() == Some(&s.id))
                })
                .unwrap_or(0);
            let (plan, s) = due.remove(index);
            let mut text = crate::prompts::aura_header("Usage limit reset");
            text.push_str("Continue where you left off when the usage limit stopped this turn. Check the current state before repeating any actions.");
            if let Some(workers) = resumed.remove(&s.id) {
                text.push_str(&format!(
                    "\nAura resumed these workers: {}.",
                    workers.join(", ")
                ));
            }
            match self.resume_one(&plan, &s.id, text).await {
                Ok(true) => {
                    if let Some(owner) = s.orchestrator_id {
                        resumed
                            .entry(owner)
                            .or_default()
                            .push(format!("{} ({})", s.title, s.id));
                    }
                }
                // Cancelled or superseded before the timer acquired the gate.
                Ok(false) => {}
                Err(e) => {
                    let message = format!(
                        "Aura could not resume this session after the usage limit reset. {e}"
                    );
                    self.publish(Event::Notice {
                        session_id: s.id.clone(),
                        level: NoticeLevel::Warn,
                        message: message.clone(),
                    });
                    if let Some(owner) = s.orchestrator_id {
                        self.queue_note(
                            &owner,
                            orchestrator::Note {
                                text: format!(
                                    "{}Worker {} ({}): {message}",
                                    crate::prompts::aura_header("Worker resume failed"),
                                    s.title,
                                    s.id
                                ),
                                about: None,
                            },
                        );
                    }
                }
            }
        }
    }

    // Called with the session's send gate. Keep the claim atomic with a
    // fresh limit from the driver, and durable before dispatch so a crash
    // cannot send twice. Hold reports until TurnStarted releases them.
    fn claim_resume(&self, plan: &str, id: &str) -> Result<bool> {
        let _applying = self.inner.applying.lock();
        if !self
            .inner
            .limits
            .lock()
            .plans
            .iter()
            .any(|p| p.id == plan && p.session_ids.iter().any(|s| s == id))
        {
            return Ok(false);
        }
        let s = self.get_session(id)?;
        let busy = self
            .inner
            .runtimes
            .lock()
            .get(id)
            .is_some_and(|r| r.current_turn.is_some() || r.awaiting_turn.is_some());
        self.edit_plans(|state| {
            state.remove(id);
            state.stopped.insert(id.into());
            Ok(())
        })?;
        if s.archived || s.mode != SessionMode::Structured {
            bail!("The session is archived or in terminal mode.");
        }
        if self.paused(id) {
            bail!("The session is paused.");
        }
        if self.waiting_on_user(&s) {
            bail!("The session is waiting for user input.");
        }
        if busy || !matches!(s.status, SessionStatus::Idle | SessionStatus::Error) {
            bail!("The session is no longer idle.");
        }
        Ok(true)
    }

    async fn resume_one(&self, plan: &str, id: &str, text: String) -> Result<bool> {
        let driver = {
            let _gate = self.gate(id).await;
            if !self.claim_resume(plan, id)? {
                return Ok(false);
            }
            self.prepare_send(id).await?
        };
        self.dispatch_input(
            id,
            driver,
            Input {
                text,
                ..Default::default()
            },
        )
        .await?;
        Ok(true)
    }
}

#[tokio::test]
async fn corrupt_plans_do_not_block_startup() {
    let store = Arc::new(MemoryStore::default());
    store.save_feature_record(RECORDS, "plans", "{").unwrap();
    let manager = Manager::new(store, vec![], None);
    manager.restore().unwrap();
    assert!(manager.resume_plans().is_empty());
}
