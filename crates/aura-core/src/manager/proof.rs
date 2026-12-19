//! Proof v1 on the Result card (target-flow-addendum §2): criteria from the
//! first prompt, test evidence, gaps, and the opt-in critic. Everything but
//! the critic is computed without AI; the critic runs only when the user
//! turned it on, read-only (no tools, a scratch directory), and its cost is
//! counted on the session's usage.

use super::work_state::TurnRecord;
use super::*;
use crate::work::proof::{self as pf, GapInputs};
use crate::work::{self as wk, WorkError};

/// Feature-record namespace prefix of a session's criteria (from its first
/// prompt, worked out once), key `all`.
const WORK_CRITERIA: &str = "work_criteria";
/// Feature-record namespace prefix of the turns the critic reviewed (or
/// started to), key `all`: at most once per session and turn.
const WORK_CRITIC_RUNS: &str = "work_critic_runs";
/// Turns kept in that list, the latest.
const KEEP_CRITIC_RUNS: usize = 200;
/// The critic's model when neither the session nor the setting names one.
const CRITIC_MODEL_DEFAULT: &str = "sonnet";

impl Manager {
    /// The Proof of a result: criteria, evidence, gaps, and the critic's
    /// status (Running when it is on and will run). Blocking.
    pub(super) fn build_proof(
        &self,
        s: &Session,
        turn_id: &str,
        items: &[Item],
        record: &TurnRecord,
        files: &[FileStat],
        weakening_before: Option<&std::collections::HashSet<String>>,
    ) -> Proof {
        let critic_on = self.critic_enabled(s);
        let criteria: Vec<Criterion> = self
            .session_criteria(s)
            .into_iter()
            .enumerate()
            .map(|(i, (text, from_original))| Criterion {
                index: i as u32,
                text,
                status: CriterionStatus::Unchecked,
                reason: None,
                from_original,
            })
            .collect();
        // The previous result's tests: a command that failed there and
        // passes now is evidence.
        let earlier: Vec<TestRun> = s
            .result
            .as_ref()
            .filter(|r| r.turn_id != turn_id)
            .and_then(|r| self.turn_record(&s.id, &r.turn_id))
            .map(|r| r.tests)
            .unwrap_or_default();
        let evidence = pf::evidence(&earlier, &record.tests);
        let backend = self
            .inner
            .worktrees
            .clone()
            .filter(|_| !s.folderless && s.mode == SessionMode::Structured);
        let diff = match (&backend, record.head_before.as_deref()) {
            (Some(b), Some(base)) => b.diff_since(&s.cwd, base).unwrap_or_default(),
            _ => file_change_diffs(items),
        };
        let open_pr = s
            .prs
            .iter()
            .any(|p| matches!(p.state, PrState::Open | PrState::Draft));
        let pushed = items.iter().any(|i| {
            i.kind == ItemKind::CommandExec
                && wk::exit_code_of(i) == Some(0)
                && wk::command_of(i).is_some_and(|c| wk::runs_command(&c, "git push"))
        });
        let (dirty, unpushed, behind) = match &backend {
            Some(b) => (
                b.dirty(&s.cwd).unwrap_or(false),
                open_pr.then(|| b.ahead_of_upstream(&s.cwd)).flatten(),
                b.behind_base(&s.cwd, s.worktree.as_ref()),
            ),
            None => (false, None, None),
        };
        let (collision, airlock_pending) = self.live_gap_inputs(s);
        let inputs = GapInputs {
            tests: record.tests.clone(),
            evidence: evidence.clone(),
            diff,
            files: files.to_vec(),
            added: record.added,
            deleted: record.deleted,
            sensitive_patterns: self.sensitive_patterns((!s.folderless).then_some(s.cwd.as_str())),
            large_change_lines: self.large_change_lines(),
            dirty,
            published: open_pr || !s.prs.is_empty() || pushed,
            unpushed_with_open_pr: unpushed,
            behind_base: behind,
            criteria_unchecked: (!critic_on && !criteria.is_empty())
                .then_some(criteria.len() as u32),
            collision,
            airlock_pending,
            weakening_before: weakening_before.cloned(),
        };
        Proof {
            gaps: pf::gaps(&inputs),
            criteria,
            evidence,
            critic: CriticResult {
                status: if critic_on {
                    CriticStatus::Running
                } else {
                    CriticStatus::Off
                },
                ..Default::default()
            },
        }
    }

    /// Claim the critic's one review of a turn: false when it had it already.
    pub(super) fn claim_critic(&self, id: &str, turn_id: &str) -> bool {
        let _guard = self.inner.critic_claims.lock();
        let done: Vec<String> = self.evidence(WORK_CRITIC_RUNS, id);
        if done.iter().any(|t| t == turn_id) {
            return false;
        }
        self.note_evidence(
            WORK_CRITIC_RUNS,
            id,
            KEEP_CRITIC_RUNS,
            vec![turn_id.to_string()],
        );
        true
    }

    /// Carry what the user and the critic said about a turn's result over
    /// to its Proof worked out again: ticked or judged criteria (same index
    /// and text), and the critic's review if it has one.
    pub(super) fn carry_over(&self, old: &Proof, new: &mut Proof) {
        for c in new.criteria.iter_mut() {
            if let Some(o) = old
                .criteria
                .iter()
                .find(|o| o.index == c.index && o.text == c.text)
            {
                if o.status != CriterionStatus::Unchecked {
                    c.status = o.status;
                    c.reason = o.reason.clone();
                }
            }
        }
        if old.critic.status != CriticStatus::Off {
            new.critic = old.critic.clone();
        }
        if new
            .gaps
            .iter()
            .any(|g| matches!(g, Gap::CriteriaUnchecked { .. }))
        {
            let unchecked = new
                .criteria
                .iter()
                .filter(|c| c.status == CriterionStatus::Unchecked)
                .count() as u32;
            new.gaps
                .retain(|g| !matches!(g, Gap::CriteriaUnchecked { .. }));
            if unchecked > 0 {
                let at = new
                    .gaps
                    .iter()
                    .position(|g| matches!(g, Gap::Collision { .. } | Gap::AirlockPending { .. }))
                    .unwrap_or(new.gaps.len());
                new.gaps
                    .insert(at, Gap::CriteriaUnchecked { count: unchecked });
            }
        }
    }

    /// Whether the session's results are reviewed by the critic: its own
    /// switch, else the user's default (`proof.critic_default`, off).
    pub(super) fn critic_enabled(&self, s: &Session) -> bool {
        match &s.critic {
            Some(c) => c.enabled,
            None => self.bool_setting(pf::CRITIC_DEFAULT_KEY, false),
        }
    }

    fn bool_setting(&self, key: &str, default: bool) -> bool {
        match self.inner.store.get_setting(key) {
            Ok(Some(v)) => v.trim() == "true",
            _ => default,
        }
    }

    fn large_change_lines(&self) -> u64 {
        self.inner
            .store
            .get_setting(pf::LARGE_CHANGE_LINES_KEY)
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(pf::LARGE_CHANGE_LINES_DEFAULT)
    }

    /// What the gaps from live facts are made of for `s`: the session it
    /// collides with most (and in how many files), and how many of its
    /// actions wait in the Airlock.
    fn live_gap_inputs(&self, s: &Session) -> (Option<(SessionId, u32)>, u32) {
        let collision = self
            .collision_list(None, Some(&s.id))
            .unwrap_or_default()
            .into_iter()
            .max_by_key(|c| c.files.len())
            .map(|c| {
                let other = if c.a == s.id { c.b } else { c.a };
                (other, c.files.len() as u32)
            });
        // Counted as kept, not through `airlock_list`: listing expires old
        // actions, and saving one comes back here.
        let airlock_pending = self.airlock_staged_count(&s.id);
        (collision, airlock_pending)
    }

    /// A collision or a staged action came or went for `id`: its result's
    /// `collision` and `airlock_pending` gaps are worked out again, as they
    /// are now, so the card does not show what held when the turn ended.
    pub(super) fn refresh_live_gaps(&self, id: &str) {
        let Ok(s) = self.get_session(id) else { return };
        let Some(turn_id) = s.result.as_ref().map(|r| r.turn_id.clone()) else {
            return;
        };
        // Read before the lock on the result: the Airlock and collision
        // states have locks of their own.
        let (collision, airlock_pending) = self.live_gap_inputs(&s);
        let kinds = {
            let _records = self.inner.result_records.lock();
            let Some(mut record) = self.turn_record(id, &turn_id) else {
                return;
            };
            let Some(proof) = record.proof.as_mut() else {
                return;
            };
            // Last in the table's order, so appending keeps it.
            let mut gaps: Vec<Gap> = proof
                .gaps
                .iter()
                .filter(|g| !matches!(g, Gap::Collision { .. } | Gap::AirlockPending { .. }))
                .cloned()
                .collect();
            if let Some((with_session, files)) = collision {
                gaps.push(Gap::Collision {
                    with_session,
                    files,
                });
            }
            if airlock_pending > 0 {
                gaps.push(Gap::AirlockPending {
                    count: airlock_pending,
                });
            }
            if gaps == proof.gaps {
                return;
            }
            proof.gaps = gaps;
            let kinds: Vec<String> = proof.gaps.iter().map(|g| g.kind().to_string()).collect();
            self.keep_turn_record(id, &turn_id, &record);
            kinds
        };
        let _ = self.change_session(id, false, |x| match x.result.as_mut() {
            Some(r) if r.turn_id == turn_id && r.gaps != kinds => {
                r.gaps = kinds;
                true
            }
            _ => false,
        });
        self.broadcast(Event::ResultUpdated {
            session_id: id.to_string(),
            turn_id,
        });
    }

    /// The sensitive globs: the setting (or its default), plus the
    /// `.aura/sensitive` in `dir` (a session's folder, or a repository's
    /// root for the Airlock), one glob per line. Proof and the Airlock read
    /// the same list.
    pub(super) fn sensitive_patterns(&self, dir: Option<&str>) -> Vec<String> {
        let mut out: Vec<String> = self
            .inner
            .store
            .get_setting(pf::SENSITIVE_PATTERNS_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_else(|| {
                pf::SENSITIVE_PATTERNS_DEFAULT
                    .iter()
                    .map(|p| p.to_string())
                    .collect()
            });
        if let Some(dir) = dir {
            let file = std::path::Path::new(dir).join(pf::SENSITIVE_FILE);
            if let Ok(text) = crate::themes::read_capped(&file, 64 * 1024) {
                out.extend(
                    text.lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty() && !l.starts_with('#'))
                        .map(str::to_string),
                );
            }
        }
        out
    }

    /// The session's criteria, from its first prompt (worked out once and
    /// kept): (text, from the original session). A fix session has its own
    /// and the original's, marked so.
    fn session_criteria(&self, s: &Session) -> Vec<(String, bool)> {
        let ns = format!("{WORK_CRITERIA}:{}", s.id);
        if let Some(kept) = self
            .inner
            .store
            .feature_records(&ns)
            .ok()
            .and_then(|r| r.into_iter().find(|(k, _)| k == "all"))
            .and_then(|(_, json)| serde_json::from_str::<Vec<(String, bool)>>(&json).ok())
        {
            return kept;
        }
        let Some(prompt) = self.first_prompt(&s.id) else {
            return vec![];
        };
        let mut out: Vec<(String, bool)> = pf::extract_criteria(&prompt)
            .into_iter()
            .map(|c| (c, false))
            .collect();
        if let Some(original) = s.follows.as_ref().and_then(|f| self.get_session(f).ok()) {
            out.extend(
                self.session_criteria(&original)
                    .into_iter()
                    .filter(|(_, from)| !from)
                    .map(|(c, _)| (c, true)),
            );
        }
        if let Ok(json) = serde_json::to_string(&out) {
            let _ = self.inner.store.save_feature_record(&ns, "all", &json);
        }
        out
    }

    /// The session's first message that is the user's (no `[Aura]` header),
    /// from the first events of its history.
    fn first_prompt(&self, id: &str) -> Option<String> {
        self.inner
            .store
            .events(id, 0, 2000)
            .ok()?
            .into_iter()
            .find_map(|e| match e.event {
                Event::ItemCompleted { item, .. }
                    if item.kind == ItemKind::UserMessage
                        && !crate::prompts::is_aura_message(&item.text) =>
                {
                    Some(item.text)
                }
                _ => None,
            })
    }

    /// Tick or untick a criterion of a turn's result (`work.set_criterion`).
    pub fn work_set_criterion(
        &self,
        id: &str,
        turn_id: &str,
        index: u32,
        checked: bool,
    ) -> Result<TurnResult> {
        let s = self.known(id)?;
        let mut record = self
            .turn_record(id, turn_id)
            .filter(|r| r.proof.is_some())
            .ok_or_else(|| {
                anyhow::Error::from(WorkError::new("no_result", "that turn has no result"))
            })?;
        let critic_on = self.critic_enabled(&s);
        let proof = record.proof.as_mut().expect("checked");
        let Some(c) = proof.criteria.iter_mut().find(|c| c.index == index) else {
            return Err(WorkError::new("no_criterion", format!("no criterion {index}")).into());
        };
        c.status = if checked {
            CriterionStatus::Checked
        } else {
            CriterionStatus::Unchecked
        };
        let unchecked = proof
            .criteria
            .iter()
            .filter(|c| c.status == CriterionStatus::Unchecked)
            .count() as u32;
        proof
            .gaps
            .retain(|g| !matches!(g, Gap::CriteriaUnchecked { .. }));
        if !critic_on && unchecked > 0 {
            // In the table's order: before collision and airlock_pending.
            let at = proof
                .gaps
                .iter()
                .position(|g| matches!(g, Gap::Collision { .. } | Gap::AirlockPending { .. }))
                .unwrap_or(proof.gaps.len());
            proof
                .gaps
                .insert(at, Gap::CriteriaUnchecked { count: unchecked });
        }
        let kinds: Vec<String> = proof.gaps.iter().map(|g| g.kind().to_string()).collect();
        self.keep_turn_record(id, turn_id, &record);
        let _ = self.change_session(id, false, |x| match x.result.as_mut() {
            Some(r) if r.turn_id == turn_id && r.gaps != kinds => {
                r.gaps = kinds.clone();
                true
            }
            _ => false,
        });
        self.broadcast(Event::ResultUpdated {
            session_id: id.to_string(),
            turn_id: turn_id.to_string(),
        });
        let s = self.known(id)?;
        self.build_result(&s, turn_id)
    }

    /// Turn the session's critic on or off (`work.set_critic`). Turned on
    /// while a result waits for review that it has not reviewed, it reviews
    /// that one now.
    pub fn work_set_critic(
        &self,
        id: &str,
        enabled: bool,
        provider: Option<ProviderKind>,
        model: Option<String>,
    ) -> Result<Session> {
        if provider.is_some_and(|p| p != ProviderKind::Claude) {
            return Err(WorkError::new(
                "unsupported",
                "the critic runs on Claude Code only, for now",
            )
            .into());
        }
        let model = model
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty());
        let s = self.change_session_stored(id, false, |x| {
            x.critic = Some(CriticConfig {
                enabled,
                provider,
                model: model.clone(),
            });
            true
        })?;
        if enabled {
            if let Some(turn_id) = s
                .review
                .as_ref()
                .map(|r| r.turn_id.clone())
                .filter(|t| s.result.as_ref().is_some_and(|r| r.turn_id == *t))
            {
                let mut record = self.turn_record(id, &turn_id);
                if let Some(p) = record.as_mut().and_then(|r| r.proof.as_mut()) {
                    if p.critic.status == CriticStatus::Off && self.claim_critic(id, &turn_id) {
                        p.critic.status = CriticStatus::Running;
                        p.gaps
                            .retain(|g| !matches!(g, Gap::CriteriaUnchecked { .. }));
                        self.keep_turn_record(id, &turn_id, record.as_ref().expect("some"));
                        self.run_critic(id, &turn_id);
                    }
                }
            }
        }
        Ok(s)
    }

    /// Review a result with the critic, in the background: at most once per
    /// result, only when the session's critic is on. Read-only: Claude Code
    /// with no tools, in a scratch directory, given the criteria, the diff
    /// (at most 60 KB), the test evidence and the final message. Its cost
    /// is counted on the session's usage (and so its envelope).
    pub(super) fn run_critic(&self, id: &str, turn_id: &str) {
        let Some(model) = self.inner.suggestion_model.lock().clone() else {
            self.finish_critic(id, turn_id, Err("no critic runner is set up".into()), None);
            return;
        };
        let me = self.clone();
        let (id, turn_id) = (id.to_string(), turn_id.to_string());
        tokio::spawn(async move {
            let Ok(s) = me.get_session(&id) else { return };
            if !me.critic_enabled(&s) {
                return;
            }
            let me2 = me.clone();
            let (id2, turn2) = (id.clone(), turn_id.clone());
            let prompt = tokio::task::spawn_blocking(move || me2.critic_prompt(&id2, &turn2))
                .await
                .ok()
                .flatten();
            let Some(prompt) = prompt else {
                me.finish_critic(
                    &id,
                    &turn_id,
                    Err("the result to review is gone".into()),
                    None,
                );
                return;
            };
            let settings = crate::suggestions::SuggestionSettings {
                enabled: true,
                model: s
                    .critic
                    .as_ref()
                    .and_then(|c| c.model.clone())
                    .or_else(|| me.get_setting(pf::CRITIC_MODEL_KEY).ok().flatten())
                    .filter(|m| !m.trim().is_empty())
                    .unwrap_or_else(|| CRITIC_MODEL_DEFAULT.into()),
            };
            let out = model
                .complete_costed(&settings, &prompt, &critic_schema())
                .await;
            match out {
                Ok((text, cost)) => {
                    let parsed = serde_json::from_str::<CriticAnswer>(&text)
                        .map_err(|e| format!("its answer is not the JSON asked for: {e}"));
                    me.finish_critic(&id, &turn_id, parsed, cost);
                }
                Err(e) => me.finish_critic(&id, &turn_id, Err(format!("{e:#}")), None),
            }
        });
    }

    /// What the critic is given. Blocking.
    fn critic_prompt(&self, id: &str, turn_id: &str) -> Option<String> {
        let s = self.get_session(id).ok()?;
        let record = self.turn_record(id, turn_id)?;
        let proof = record.proof.as_ref()?;
        let diff = match (&self.inner.worktrees, &record.head_before) {
            (Some(b), Some(base)) if !s.folderless => {
                b.diff_since(&s.cwd, base).unwrap_or_default()
            }
            _ => String::new(),
        };
        let mut diff_text = diff;
        if diff_text.len() > pf::CRITIC_DIFF_BYTES {
            let mut cut = pf::CRITIC_DIFF_BYTES;
            while !diff_text.is_char_boundary(cut) {
                cut -= 1;
            }
            diff_text.truncate(cut);
            diff_text.push_str("\n[diff cut at 60 KB]\n");
        }
        let (items, _) = self
            .turn_items(id, turn_id, record.start_seq)
            .unwrap_or_default();
        let last = items
            .iter()
            .rev()
            .find(|i| i.kind == ItemKind::AgentMessage && !i.text.trim().is_empty())
            .map(|i| wk::clip(&i.text, 4000))
            .unwrap_or_else(|| "(no final message)".into());
        let criteria = if proof.criteria.is_empty() {
            "(none stated)".to_string()
        } else {
            proof
                .criteria
                .iter()
                .map(|c| format!("{}. {}", c.index, c.text))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let tests = if proof.evidence.is_empty() {
            "(no tests ran)".to_string()
        } else {
            proof
                .evidence
                .iter()
                .map(|e| format!("{:?}: {} (exit {:?})", e.kind, e.command, e.exit_code))
                .collect::<Vec<_>>()
                .join("\n")
        };
        Some(format!(
            "You review an AI coding agent's finished work for its user. You cannot run anything; judge only from what is below.\n\n\
             For each numbered criterion, say whether the change meets it (met), does not (unmet), or you cannot tell (unclear), with a one-line reason. \
             Then list concrete problems in the diff (path, line if you can, severity major or minor, one sentence). No praise, no style nits.\n\n\
             ## Criteria\n{criteria}\n\n## Tests\n{tests}\n\n## The agent's final message\n{last}\n\n## Diff\n```diff\n{diff_text}\n```\n"
        ))
    }

    /// Keep the critic's verdict on the result and say so (`ResultUpdated`).
    fn finish_critic(
        &self,
        id: &str,
        turn_id: &str,
        answer: std::result::Result<CriticAnswer, String>,
        cost: Option<f64>,
    ) {
        let records = self.inner.result_records.lock();
        let Some(mut record) = self.turn_record(id, turn_id) else {
            return;
        };
        let Some(proof) = record.proof.as_mut() else {
            return;
        };
        if proof.critic.status != CriticStatus::Running {
            return;
        }
        proof.critic.cost_usd = cost;
        match answer {
            Ok(a) => {
                for v in a.criteria {
                    if let Some(c) = proof.criteria.iter_mut().find(|c| c.index == v.index) {
                        // A tick of the user's stands.
                        if c.status != CriterionStatus::Checked {
                            c.status = match v.verdict {
                                CriticVerdict::Met => CriterionStatus::Met,
                                CriticVerdict::Unmet => CriterionStatus::Unmet,
                                CriticVerdict::Unclear => CriterionStatus::Unclear,
                            };
                        }
                        c.reason = Some(wk::clip(&v.reason, 200));
                    }
                }
                proof.critic.findings = a
                    .findings
                    .into_iter()
                    .take(50)
                    .map(|f| CriticFinding {
                        path: f.path,
                        line: f.line,
                        severity: if f.severity == "major" {
                            "major"
                        } else {
                            "minor"
                        }
                        .into(),
                        text: wk::clip(&f.text, 300),
                    })
                    .collect();
                proof.critic.status = CriticStatus::Done;
                proof.critic.error = None;
            }
            Err(e) => {
                proof.critic.status = CriticStatus::Failed;
                proof.critic.error = Some(format!("Critic failed: {}", wk::clip(&e, 300)));
            }
        }
        self.keep_turn_record(id, turn_id, &record);
        drop(records);
        if let Some(c) = cost.filter(|c| *c > 0.0) {
            self.record_turn_usage(
                id,
                &Turn {
                    id: format!("critic:{turn_id}"),
                    session_id: id.to_string(),
                    status: TurnStatus::Completed,
                    started_at: crate::now(),
                    ended_at: Some(crate::now()),
                    usage: Some(Usage {
                        total_cost_usd: Some(c),
                        ..Default::default()
                    }),
                    error: None,
                    stop_reason: None,
                    iteration: None,
                },
            );
            // The critic's spend counts in the envelopes; it is no turn of
            // the agent's, so it adds no minutes: only the check runs.
            self.envelopes_on_usage(
                id,
                &Event::ResultUpdated {
                    session_id: id.to_string(),
                    turn_id: turn_id.to_string(),
                },
            );
        }
        self.broadcast(Event::ResultUpdated {
            session_id: id.to_string(),
            turn_id: turn_id.to_string(),
        });
    }
}

/// The critic's answer.
#[derive(Debug, serde::Deserialize)]
struct CriticAnswer {
    #[serde(default)]
    criteria: Vec<CriticCriterion>,
    #[serde(default)]
    findings: Vec<CriticFindingIn>,
}

#[derive(Debug, serde::Deserialize)]
struct CriticCriterion {
    index: u32,
    verdict: CriticVerdict,
    #[serde(default)]
    reason: String,
}

#[derive(Debug, serde::Deserialize)]
struct CriticFindingIn {
    path: String,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    severity: String,
    text: String,
}

fn critic_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "object",
        "required": ["criteria", "findings"],
        "properties": {
            "criteria": {"type": "array", "items": {"type": "object", "required": ["index", "verdict", "reason"],
                "properties": {"index": {"type": "integer"}, "verdict": {"enum": ["met", "unmet", "unclear"]}, "reason": {"type": "string"}}}},
            "findings": {"type": "array", "items": {"type": "object", "required": ["path", "severity", "text"],
                "properties": {"path": {"type": "string"}, "line": {"type": "integer"}, "severity": {"enum": ["major", "minor"]}, "text": {"type": "string"}}}}
        }
    })
}

/// A unified diff from a turn's `file_change` items, for a folder git
/// cannot tell about.
fn file_change_diffs(items: &[Item]) -> String {
    let mut out = String::new();
    for i in items.iter().filter(|i| i.kind == ItemKind::FileChange) {
        for c in i
            .data
            .get("changes")
            .and_then(|c| c.as_array())
            .into_iter()
            .flatten()
        {
            let path = c.get("path").and_then(|p| p.as_str()).unwrap_or("");
            out.push_str(&format!("diff --git a/{path} b/{path}\n"));
            if c.get("kind").and_then(|k| k.as_str()) == Some("delete") {
                out.push_str("deleted file mode 100644\n");
            }
            out.push_str(c.get("diff").and_then(|d| d.as_str()).unwrap_or(""));
            out.push('\n');
            if out.len() > 4 * 1024 * 1024 {
                return out;
            }
        }
    }
    out
}
