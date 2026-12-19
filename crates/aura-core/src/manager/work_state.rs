//! Work states (see [`crate::work`]): the facts the manager keeps on each
//! session, their derivation into `work_state`, the user's work actions
//! (`work.*`) and the facts mods report.

use super::*;
use crate::work::{self as wk, Cause, Inputs, Origin, TreePr, WorkError, WorkerView};
use chrono::{DateTime, Duration, Utc};

/// Feature-record namespace prefix of what a session's turns did in git,
/// `work_turns:<session>`, by turn id.
const WORK_TURNS: &str = "work_turns";
/// Feature-record namespace of how long turns ran (`TurnSpan`), kept as long
/// as the work log.
const WORK_ACTIVE: &str = "work_active";

/// When a turn ran.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct TurnSpan {
    started_at: DateTime<Utc>,
    ended_at: DateTime<Utc>,
}

/// Turn records kept per session, the latest.
const KEEP_TURNS: usize = 50;
/// Events read for one turn's items, at most.
const TURN_EVENTS: usize = 20_000;
/// Events read looking for the `gh pr create` that opened a PR, at most.
const SCAN_EVENTS: usize = 100_000;
/// Feature-record namespace prefixes of evidence kept per session, key
/// [`EVIDENCE`]: the commits its branch had as tip, the PRs its own `gh pr
/// create` printed, and the merges verified as its own.
const WORK_TIPS: &str = "work_tips";
const WORK_CREATED: &str = "work_created";
const WORK_MERGES: &str = "work_merges";
const EVIDENCE: &str = "all";
/// Tips, created PRs and verified merges kept per session, the latest.
const KEEP_TIPS: usize = 500;
const KEEP_CREATED: usize = 100;
const KEEP_MERGES: usize = 50;
/// Most files a turn's record keeps, by churn.
const RECORD_FILES: usize = 200;
/// How deep a session tree is followed.
const MAX_DEPTH: usize = 16;

/// What a qualifying turn did in git, kept for `work.result`.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct TurnRecord {
    /// Where the turn starts in the stored history.
    #[serde(default)]
    pub(super) start_seq: Option<u64>,
    #[serde(default)]
    pub(super) ended_at: Option<DateTime<Utc>>,
    pub(super) head_before: Option<String>,
    pub(super) head_after: Option<String>,
    pub(super) branch: Option<String>,
    pub(super) file_stats: Vec<FileStat>,
    pub(super) files: u32,
    pub(super) added: u64,
    pub(super) deleted: u64,
    pub(super) files_truncated: bool,
    pub(super) commits: u32,
    /// The test commands that ran in the turn (for the next result's evidence).
    #[serde(default)]
    pub(super) tests: Vec<TestRun>,
    /// Criteria, evidence, gaps and the critic (Proof v1).
    #[serde(default)]
    pub(super) proof: Option<Proof>,
}

impl Manager {
    // ------------------------------------------------------------ derivation

    /// Work out the work state of `id` again, then of each session above it.
    pub(super) fn refresh_work(&self, id: &str, cause: Cause) {
        let mut seen = HashSet::new();
        {
            let _work = self.inner.work.lock();
            let mut cur = Some(id.to_string());
            while let Some(c) = cur.filter(|c| seen.insert(c.clone()) && seen.len() <= MAX_DEPTH) {
                self.derive_one(&c, cause);
                cur = self
                    .get_session(&c)
                    .ok()
                    .and_then(|s| s.orchestrator_id.clone());
            }
        }
        self.review_deferred(seen);
    }

    /// Orchestrators whose result waited for their tree: reviewed now if it
    /// settled and no newer turn began.
    fn review_deferred(&self, ids: impl IntoIterator<Item = String>) {
        for id in ids {
            let due = {
                let rts = self.inner.runtimes.lock();
                rts.get(&id)
                    .and_then(|rt| rt.deferred_review.clone())
                    .filter(|(_, seq)| rts.get(&id).is_some_and(|rt| rt.turn_seq == *seq))
            };
            let Some((turn, seq)) = due else { continue };
            let Ok(s) = self.get_session(&id) else {
                continue;
            };
            if !self.turn_is_latest(&id, seq) || !self.tree_settled(&s) {
                continue;
            }
            if let Some(rt) = self.inner.runtimes.lock().get_mut(&id) {
                rt.deferred_review = None;
            }
            self.set_review(&id, &turn, seq);
        }
    }

    /// Work out every session's work state again, workers before their leaders.
    pub(super) fn refresh_all_work(&self, cause: Cause) {
        let _work = self.inner.work.lock();
        let all = self.list_sessions();
        let by_id: HashMap<&str, &Session> = all.iter().map(|s| (s.id.as_str(), s)).collect();
        let depth = |s: &Session| {
            let mut d = 0;
            let mut cur = s.orchestrator_id.as_deref();
            while let Some(o) = cur.filter(|_| d < MAX_DEPTH) {
                d += 1;
                cur = by_id.get(o).and_then(|p| p.orchestrator_id.as_deref());
            }
            d
        };
        let mut order: Vec<(usize, &Session)> = all.iter().map(|s| (depth(s), s)).collect();
        order.sort_by_key(|o| std::cmp::Reverse(o.0));
        for (_, s) in &order {
            self.derive_one(&s.id, cause);
        }
        drop(_work);
        self.review_deferred(all.iter().filter(|s| s.orchestrator).map(|s| s.id.clone()));
    }

    /// Derive one session's work state from its facts and the runtime;
    /// store it and announce a change. Called with `work` held.
    fn derive_one(&self, id: &str, cause: Cause) {
        let Ok(s) = self.get_session(id) else { return };
        let inputs = self.work_inputs(&s);
        let under = wk::derive(&s, &inputs);
        // Later wakes early for a new reason to need the user (§2.3).
        // Facts are told apart by identity: a second approval of the same
        // kind wakes it, one that was there when it was parked does not.
        let keys = wk::needs_keys(&s, &inputs);
        let woke = {
            let mut rts = self.inner.runtimes.lock();
            let rt = rts.entry(id.to_string()).or_default();
            let woke = s.later.is_some()
                && cause != Cause::Restore
                && under.0 == WorkState::NeedsYou
                && rt
                    .work_basis
                    .as_ref()
                    .is_some_and(|before| keys.iter().any(|k| !before.contains(k)));
            rt.work_basis = Some(keys);
            woke
        };
        let now = crate::now();
        let mut announce = None;
        let mut moved = None;
        let _ = self.change_session(id, false, |x| {
            if woke {
                x.later = None;
            }
            let (to, reason) = wk::with_later(x, under.clone());
            if to == x.work_state && reason == x.work_reason && x.work_since.is_some() {
                return woke;
            }
            let from = x.work_state;
            let from_reason = std::mem::replace(&mut x.work_reason, reason.clone());
            let new_kind = to == WorkState::NeedsYou && from_reason.kind() != reason.kind();
            if from != to || new_kind || x.work_since.is_none() {
                x.work_since = Some(now);
            }
            if to == WorkState::Done {
                if from != WorkState::Done || x.done_at.is_none() {
                    x.done_at = Some(now);
                }
            } else {
                x.done_at = None;
            }
            x.work_state = to;
            moved = Some((from, to));
            if wk::announces(from, &from_reason, to, &reason) {
                announce = Some((from, to, reason));
            }
            true
        });
        // Collisions are between sessions at work: one that starts or stops
        // being so is compared, or no longer, at once rather than on the tick.
        if let Some((from, to)) = moved {
            if Self::collides_in(from) != Self::collides_in(to) {
                self.collisions_touch(id);
            }
        }
        if let Some((from, to, reason)) = announce {
            let cause = if woke { Cause::Event } else { cause };
            self.announce_work(&s, from, to, reason, cause, now);
        }
    }

    /// Emit `WorkChanged` and keep it in the work log.
    fn announce_work(
        &self,
        s: &Session,
        from: WorkState,
        to: WorkState,
        reason: WorkReason,
        cause: Cause,
        at: DateTime<Utc>,
    ) {
        let leader_id = self.leader_of(&s.id);
        let worker = leader_id != s.id;
        let notify = wk::notifies(cause, worker, to, &reason);
        let target = notify.then(|| self.work_target(&s.id, &reason));
        let entry = wk::WorkLogEntry {
            session_id: s.id.clone(),
            leader_id: leader_id.clone(),
            at,
            from,
            to,
            reason: reason.clone(),
        };
        if let Err(e) = self.inner.store.append_work_log(&entry) {
            tracing::warn!("keep work change of {}: {e:#}", s.id);
        }
        self.broadcast(Event::WorkChanged {
            session_id: s.id.clone(),
            leader_id,
            from,
            to,
            reason,
            at,
            notify,
            target,
        });
    }

    /// The top of the session's tree: itself for a leader.
    pub(super) fn leader_of(&self, id: &str) -> String {
        let mut top = id.to_string();
        for _ in 0..MAX_DEPTH {
            match self.get_session(&top).ok().and_then(|s| s.orchestrator_id) {
                Some(o) if self.get_session(&o).is_ok() => top = o,
                _ => break,
            }
        }
        top
    }

    /// The card a notification for `reason` on `id` opens: for a worker
    /// that needs the user, the card on that worker.
    fn work_target(&self, id: &str, reason: &WorkReason) -> WorkTarget {
        let mut session_id = id.to_string();
        let mut reason = reason.clone();
        for _ in 0..MAX_DEPTH {
            if !matches!(reason, WorkReason::WorkerNeedsYou { .. }) {
                break;
            }
            let Some(w) = self
                .workers_of(&session_id)
                .into_iter()
                .find(|w| !w.archived && w.work_state == WorkState::NeedsYou)
            else {
                break;
            };
            session_id = w.id;
            reason = w.work_reason;
        }
        WorkTarget::Session {
            session_id,
            card: wk::card_for(&reason),
        }
    }

    /// What the derivation of `s` reads besides its own facts.
    fn work_inputs(&self, s: &Session) -> Inputs {
        let mut open_ids: Vec<String> = vec![];
        let (pending, live) = {
            let rts = self.inner.runtimes.lock();
            match rts.get(&s.id) {
                Some(rt) => {
                    open_ids.extend(rt.pending_approvals.keys().map(|k| format!("approval:{k}")));
                    open_ids.extend(rt.pending_inputs.keys().map(|k| format!("input:{k}")));
                    let approval = rt
                        .pending_approvals
                        .values()
                        .min_by_key(|a| a.created_at)
                        .map(|a| {
                            (
                                a.created_at,
                                WorkReason::Approval {
                                    title: wk::clip(&a.title, 120),
                                },
                            )
                        });
                    let question =
                        rt.pending_inputs
                            .values()
                            .min_by_key(|r| r.created_at)
                            .map(|r| {
                                let text = r
                                    .questions
                                    .first()
                                    .map(|q| wk::clip(&wk::first_line(&q.question), 120))
                                    .unwrap_or_default();
                                (r.created_at, WorkReason::Question { text })
                            });
                    let pending = [approval, question]
                        .into_iter()
                        .flatten()
                        .min_by_key(|(at, _)| *at)
                        .map(|(_, r)| r);
                    let live = rt.current_turn.is_some()
                        || rt.awaiting()
                        || rt
                            .result_pending
                            .as_ref()
                            .is_some_and(|(_, review)| *review);
                    (pending, live)
                }
                None => (None, false),
            }
        };
        let running = s.mode == SessionMode::Structured
            && (s.status == SessionStatus::Running || live || self.aura_in_flight(&s.id));
        let feature = s.feature_owner.then(|| self.feature(&s.id).ok()).flatten();
        if let Some(f) = &feature {
            open_ids.extend(
                f.questions
                    .iter()
                    .filter(|q| q.open())
                    .map(|q| format!("question:{}", q.id)),
            );
        }
        let feature_ask = feature.and_then(|f| {
            f.questions
                .iter()
                .filter(|q| q.open())
                .min_by_key(|q| q.asked_at)
                .map(|q| {
                    let title = wk::clip(&wk::first_line(&q.question), 120);
                    if q.kind == crate::features::QuestionKind::Checkpoint {
                        WorkReason::Checkpoint { title }
                    } else {
                        WorkReason::Decision { title }
                    }
                })
        });
        let workers = self
            .workers_of(&s.id)
            .into_iter()
            .filter(|w| !w.archived)
            .map(|w| WorkerView {
                id: w.id,
                title: w.title,
                state: w.work_state,
                reason: w.work_reason,
                since: w.work_since,
            })
            .collect();
        let prs = self
            .tree(&s.id)
            .into_iter()
            .flat_map(|m| {
                let busy = m.status == SessionStatus::Running;
                m.prs.into_iter().map(move |pr| TreePr { pr, busy })
            })
            .collect();
        Inputs {
            pending,
            feature_ask,
            running,
            workers,
            prs,
            open_ids,
        }
    }

    /// `id` and every session under it that is not archived (`id` even if it is).
    fn tree(&self, id: &str) -> Vec<Session> {
        let Ok(root) = self.get_session(id) else {
            return vec![];
        };
        let mut out = vec![root];
        let mut i = 0;
        while i < out.len() && out.len() < 1000 {
            let next: Vec<Session> = self
                .workers_of(&out[i].id)
                .into_iter()
                .filter(|w| !w.archived && !out.iter().any(|o| o.id == w.id))
                .collect();
            out.extend(next);
            i += 1;
        }
        out
    }

    /// An orchestrator with nothing going on under it: no worker runs, no
    /// message is on its way and no report waits (§2.2).
    fn tree_settled(&self, s: &Session) -> bool {
        self.tree(&s.id).iter().all(|m| {
            let live = self
                .inner
                .runtimes
                .lock()
                .get(&m.id)
                .is_some_and(|rt| (m.id != s.id && rt.current_turn.is_some()) || rt.awaiting());
            !live
                && (m.id == s.id || m.status != SessionStatus::Running)
                && !self.aura_in_flight(&m.id)
        })
    }

    // ------------------------------------------------------------ events

    /// Set a blocker on a session and work its state out again.
    pub(super) fn set_blocker(&self, id: &str, blocker: Blocker) {
        let _ = self.change_session(id, false, |s| {
            if s.archived {
                return false;
            }
            s.blocker = Some(blocker);
            true
        });
        self.refresh_work(id, Cause::Event);
    }

    /// After an agent event was applied: what it means for work states.
    pub(super) fn work_after_event(&self, ev: &Event, report_turn: bool, answered: bool) {
        let sid = ev.session_id();
        match ev {
            Event::TurnStarted { turn, .. } => {
                self.read_turn_head(sid, &turn.id);
                self.refresh_work(sid, Cause::Event);
            }
            Event::TurnCompleted { turn, .. } => {
                self.note_turn_span(sid, turn);
                self.turn_ended(sid, turn, report_turn && !answered);
                self.refresh_work(sid, Cause::Event);
            }
            Event::ApprovalRequested { .. }
            | Event::ApprovalResolved { .. }
            | Event::UserInputRequested { .. }
            | Event::UserInputResolved { .. }
            | Event::ProcessExited { .. } => self.refresh_work(sid, Cause::Event),
            // A PR the session's agent opened: evidence that it is its own.
            Event::ItemCompleted { item, .. }
                if item.kind == ItemKind::CommandExec
                    && wk::exit_code_of(item) == Some(0)
                    && wk::command_of(item)
                        .is_some_and(|c| wk::runs_command(&c, "gh pr create")) =>
            {
                let prs = wk::created_prs(
                    item.data
                        .get("output")
                        .and_then(|o| o.as_str())
                        .unwrap_or(""),
                );
                if !prs.is_empty() {
                    self.note_evidence(WORK_CREATED, sid, KEEP_CREATED, prs);
                }
            }
            _ => {}
        }
    }

    /// Note HEAD as a turn starts, off the event loop.
    fn read_turn_head(&self, id: &str, turn_id: &str) {
        let Some(backend) = self.inner.worktrees.clone() else {
            return;
        };
        let Ok(s) = self.get_session(id) else { return };
        if s.folderless || s.mode != SessionMode::Structured {
            return;
        }
        let me = self.clone();
        let (id, turn_id, cwd) = (id.to_string(), turn_id.to_string(), s.cwd);
        tokio::spawn(async move {
            let (head, baseline) = tokio::task::spawn_blocking(move || {
                let head = backend.head(&cwd);
                // What was changed already (untracked files included), so
                // the result counts only what the turn changed.
                let files: wk::Baseline = head
                    .as_deref()
                    .and_then(|h| backend.changes_since(&cwd, h))
                    .map(|(files, _)| {
                        files
                            .into_iter()
                            .map(|f| {
                                let t = file_time(&cwd, &f.path);
                                (f.path, (f.added, f.deleted, t))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                // And what in it already skipped or removed tests.
                let weakening = head
                    .as_deref()
                    .filter(|_| !files.is_empty())
                    .and_then(|h| backend.diff_since(&cwd, h))
                    .map(|d| {
                        crate::work::proof::weakening_marks(&d)
                            .into_iter()
                            .map(|(_, m)| m)
                            .collect()
                    })
                    .unwrap_or_default();
                (head, wk::TurnBaseline { files, weakening })
            })
            .await
            .unwrap_or_default();
            if let Some(h) = &head {
                me.note_tip(&id, h);
            }
            if let Some(rt) = me.inner.runtimes.lock().get_mut(&id) {
                let current = rt.current_turn.as_ref().map(|t| t.id.as_str());
                // Kept for the turn's end even when that came first.
                if current == Some(turn_id.as_str()) || current.is_none() {
                    rt.turn_baseline = Some((turn_id.clone(), baseline));
                    rt.turn_head = Some((turn_id, head));
                }
            }
        });
    }

    /// HEAD at the start of `turn_id`, if it was read.
    fn head_before(&self, id: &str, turn_id: &str) -> Option<String> {
        self.inner
            .runtimes
            .lock()
            .get(id)
            .and_then(|rt| rt.turn_head.clone())
            .filter(|(t, _)| t == turn_id)
            .and_then(|(_, h)| h)
    }

    /// A turn ended: does its result wait for the user (§2.2)?
    fn turn_ended(&self, id: &str, turn: &Turn, report_turn: bool) {
        let Ok(s) = self.get_session(id) else { return };
        let (origin, changed, seq) = {
            let mut rts = self.inner.runtimes.lock();
            let Some(rt) = rts.get_mut(id) else { return };
            (
                rt.turn_origin.take().unwrap_or(Origin::User),
                std::mem::take(&mut rt.turn_changed),
                rt.turn_seq,
            )
        };
        let stopped = turn
            .stop_reason
            .as_deref()
            .is_some_and(|r| wk::STOPPED_REASONS.contains(&r));
        // Terminals never; feature owners only by delivering; an interrupted,
        // failed or stopped turn has no result.
        if s.mode == SessionMode::Terminal
            || s.feature_owner
            || s.archived
            || turn.status != TurnStatus::Completed
            || stopped
        {
            return;
        }
        let settled = !s.orchestrator || self.tree_settled(&s);
        let user = origin == Origin::User;
        let worth = user || changed || (s.orchestrator && report_turn);
        if worth && !settled {
            // Reviewed once the tree settles (see `review_deferred`).
            if let Some(rt) = self.inner.runtimes.lock().get_mut(id) {
                rt.deferred_review = Some((turn.clone(), seq));
            }
            return;
        }
        if worth {
            self.set_review(id, turn, seq);
            return;
        }
        if user || !settled {
            return;
        }
        // From Aura or a schedule, with no change seen: did it commit?
        let scheduled = origin == Origin::Scheduled;
        let before = self.head_before(id, &turn.id);
        match (self.inner.worktrees.clone(), before) {
            (Some(backend), Some(before)) => {
                let me = self.clone();
                let (id, turn, cwd) = (id.to_string(), turn.clone(), s.cwd.clone());
                tokio::spawn(async move {
                    let after = tokio::task::spawn_blocking(move || backend.head(&cwd))
                        .await
                        .ok()
                        .flatten();
                    if after.is_some() && after.as_deref() != Some(before.as_str()) {
                        me.set_review(&id, &turn, seq);
                    } else if scheduled {
                        me.auto_accept(&id, &turn, seq);
                    }
                });
            }
            _ if scheduled => self.auto_accept(id, turn, seq),
            _ => {}
        }
    }

    /// Whether `seq` is still the session's latest turn and none runs.
    fn turn_is_latest(&self, id: &str, seq: u64) -> bool {
        self.inner
            .runtimes
            .lock()
            .get(id)
            .is_some_and(|rt| rt.turn_seq == seq && rt.current_turn.is_none())
    }

    /// The turn's result waits for the user.
    fn set_review(&self, id: &str, turn: &Turn, seq: u64) {
        if !self.turn_is_latest(id, seq) {
            return;
        }
        let head_before = self.head_before(id, &turn.id);
        let start_seq = {
            let mut rts = self.inner.runtimes.lock();
            let Some(rt) = rts.get_mut(id) else { return };
            // Ready (and its notification) only with this turn's result.
            rt.result_pending = Some((turn.id.clone(), true));
            rt.turn_start_seq
        };
        let Ok(s) = self.get_session(id) else { return };
        self.refresh_work(id, Cause::Event);
        self.record_result_with(&s, turn.clone(), head_before, start_seq, None, Some(seq));
    }

    /// A scheduled run that changed nothing is done on its own.
    fn auto_accept(&self, id: &str, turn: &Turn, seq: u64) {
        if !self.turn_is_latest(id, seq) {
            return;
        }
        let _ = self.change_session(id, false, |s| {
            if s.acceptance.is_some() || s.review.is_some() {
                return false;
            }
            s.acceptance = Some(Acceptance {
                by: AcceptedBy::Auto,
                at: crate::now(),
                head: None,
                turn_id: Some(turn.id.clone()),
                previous_review: None,
                previous_review_base: s.review_base.clone(),
                acknowledged_gaps: vec![],
                checked_criteria: vec![],
            });
            true
        });
        self.refresh_work(id, Cause::Event);
    }

    /// A feature owner delivered: its report waits for the user.
    pub(super) fn work_delivered(&self, owner: &str, report: &crate::features::DeliveryReport) {
        let turn_id = self
            .inner
            .runtimes
            .lock()
            .get(owner)
            .and_then(|rt| rt.current_turn.as_ref().map(|t| t.id.clone()))
            .unwrap_or_else(|| format!("delivery:{}", report.delivered_at.timestamp_millis()));
        let (turn, start_seq, head_before) = {
            let rts = self.inner.runtimes.lock();
            let rt = rts.get(owner);
            let turn = rt.and_then(|rt| rt.current_turn.clone());
            let start = rt
                .and_then(|rt| rt.turn_start_seq)
                .filter(|_| turn.is_some());
            let head = rt
                .and_then(|rt| rt.turn_head.clone())
                .filter(|(t, _)| *t == turn_id)
                .and_then(|(_, h)| h);
            (turn, start, head)
        };
        let Ok(s) = self.change_session(owner, false, |s| {
            s.review = Some(ReviewPending {
                turn_id: turn_id.clone(),
                since: crate::now(),
            });
            s.acceptance = None;
            s.result = Some(ResultSummary {
                turn_id: turn_id.clone(),
                iteration: s.iteration,
                ended_at: report.delivered_at,
                outcome_line: wk::clip(&wk::first_line(&report.what), 140),
                files: 0,
                added: 0,
                deleted: 0,
                files_truncated: false,
                tests_run: 0,
                tests_failed: 0,
                tests_unknown: 0,
                pr: None,
                gaps: vec![],
            });
            true
        }) else {
            return;
        };
        self.refresh_work(owner, Cause::Event);
        // The Proof of what the feature changed, with the delivery's words.
        let turn = turn.unwrap_or_else(|| Turn {
            id: turn_id.clone(),
            session_id: owner.to_string(),
            status: TurnStatus::Completed,
            started_at: report.delivered_at,
            ended_at: Some(report.delivered_at),
            usage: None,
            error: None,
            stop_reason: None,
            iteration: Some(s.iteration),
        });
        if let Some(rt) = self.inner.runtimes.lock().get_mut(owner) {
            rt.result_pending = Some((turn.id.clone(), false));
        }
        self.record_result_with(
            &s,
            turn,
            head_before,
            start_seq,
            Some(wk::clip(&wk::first_line(&report.what), 140)),
            None,
        );
    }

    // ------------------------------------------------------------ results

    /// Work out the result of a turn that waits for review, off the event
    /// loop, and keep it on the session (`result`) and in the turn record.
    fn record_result(
        &self,
        s: &Session,
        turn: Turn,
        head_before: Option<String>,
        start_seq: Option<u64>,
    ) {
        if let Some(rt) = self.inner.runtimes.lock().get_mut(&s.id) {
            rt.result_pending = Some((turn.id.clone(), false));
        }
        self.record_result_with(s, turn, head_before, start_seq, None, None);
    }

    /// [`Manager::record_result`]; `outcome`, when given, is the row's
    /// outcome line (a feature owner's delivery).
    /// `review`: the turn's `turn_seq`, when the result is to become the
    /// review once ready (and only if no newer turn began meanwhile).
    fn record_result_with(
        &self,
        s: &Session,
        turn: Turn,
        head_before: Option<String>,
        start_seq: Option<u64>,
        outcome: Option<String>,
        review: Option<u64>,
    ) {
        let me = self.clone();
        let id = s.id.clone();
        let iteration = turn.iteration.unwrap_or(s.iteration);
        let baseline = self
            .inner
            .runtimes
            .lock()
            .get(&s.id)
            .and_then(|rt| rt.turn_baseline.clone())
            .filter(|(t, _)| *t == turn.id)
            .map(|(_, b)| b);
        tokio::spawn(async move {
            let me2 = me.clone();
            let id2 = id.clone();
            let turn2 = turn.clone();
            let computed = tokio::task::spawn_blocking(move || {
                me2.compute_result(&id2, &turn2, head_before, iteration, start_seq, baseline)
            })
            .await;
            let Ok(Ok((mut summary, mut record))) = computed else {
                // Whatever went wrong, a review due is not lost.
                me.finish_result(&id, &turn, None, review);
                return;
            };
            if let Some(line) = outcome {
                summary.outcome_line = line;
            }
            // The same turn reviewed again keeps the user's ticks and the
            // critic's review; the critic reviews a turn at most once.
            let earlier = me.turn_record(&id, &turn.id).and_then(|r| r.proof);
            let mut critic = false;
            if let Some(proof) = record.proof.as_mut() {
                let carried = earlier
                    .as_ref()
                    .is_some_and(|o| o.critic.status != CriticStatus::Off);
                if let Some(old) = &earlier {
                    me.carry_over(old, proof);
                }
                // A review carried over (done, failed or under way) stands.
                if proof.critic.status == CriticStatus::Running && !carried {
                    if me.claim_critic(&id, &turn.id) {
                        critic = true;
                    } else {
                        proof.critic.status = CriticStatus::Off;
                    }
                }
                summary.gaps = proof.gaps.iter().map(|g| g.kind().to_string()).collect();
            }
            me.keep_turn_record(&id, &turn.id, &record);
            if critic {
                me.run_critic(&id, &turn.id);
            }
            me.finish_result(&id, &turn, Some(summary), review);
        });
    }

    /// Keep a turn's result on the session, with its review when one is due
    /// (one change: Ready comes with its own result), and end the wait.
    fn finish_result(
        &self,
        id: &str,
        turn: &Turn,
        summary: Option<ResultSummary>,
        review: Option<u64>,
    ) {
        let review = review.is_some_and(|seq| self.turn_is_latest(id, seq));
        let _ = self.change_session(id, false, |s| {
            let mut changed = false;
            if let Some(summary) = &summary {
                let newer = s
                    .result
                    .as_ref()
                    .is_some_and(|r| r.turn_id != summary.turn_id && r.ended_at > summary.ended_at);
                if !newer {
                    s.result = Some(summary.clone());
                    changed = true;
                }
            }
            if review {
                s.review = Some(ReviewPending {
                    turn_id: turn.id.clone(),
                    since: crate::now(),
                });
                if s.acceptance
                    .as_ref()
                    .is_some_and(|a| a.by == AcceptedBy::Auto)
                {
                    s.acceptance = None;
                }
                changed = true;
            }
            changed
        });
        if let Some(rt) = self.inner.runtimes.lock().get_mut(id) {
            if rt
                .result_pending
                .as_ref()
                .is_some_and(|(t, _)| *t == turn.id)
            {
                rt.result_pending = None;
            }
        }
        self.refresh_work(id, Cause::Event);
    }

    /// Keep what a turn did, and only the latest [`KEEP_TURNS`] of the session's.
    pub(super) fn keep_turn_record(&self, id: &str, turn_id: &str, record: &TurnRecord) {
        let ns = format!("{WORK_TURNS}:{id}");
        let saved = serde_json::to_string(record)
            .map_err(anyhow::Error::from)
            .and_then(|json| self.inner.store.save_feature_record(&ns, turn_id, &json));
        if let Err(e) = saved {
            tracing::warn!("keep the result of turn {id}:{turn_id}: {e:#}");
            return;
        }
        let Ok(all) = self.inner.store.feature_records(&ns) else {
            return;
        };
        if all.len() <= KEEP_TURNS {
            return;
        }
        let mut dated: Vec<(Option<DateTime<Utc>>, String)> = all
            .into_iter()
            .map(|(k, json)| {
                let at = serde_json::from_str::<TurnRecord>(&json)
                    .ok()
                    .and_then(|r| r.ended_at);
                (at, k)
            })
            .collect();
        dated.sort();
        for (_, k) in dated.iter().take(dated.len() - KEEP_TURNS) {
            let _ = self.inner.store.delete_feature_record(&ns, k);
        }
    }

    /// What was kept of a turn, if anything.
    pub(super) fn turn_record(&self, id: &str, turn_id: &str) -> Option<TurnRecord> {
        self.inner
            .store
            .feature_records(&format!("{WORK_TURNS}:{id}"))
            .ok()?
            .into_iter()
            .find(|(k, _)| k == turn_id)
            .and_then(|(_, json)| serde_json::from_str(&json).ok())
    }

    /// Whether any completed item among the session's latest
    /// [`SCAN_EVENTS`] events (read a page at a time) satisfies `f`.
    fn any_item(&self, id: &str, mut f: impl FnMut(&Item) -> bool) -> bool {
        const PAGE: usize = 2000;
        let mut after = 0;
        let mut read = 0;
        while read < SCAN_EVENTS {
            let Ok(page) = self.inner.store.events(id, after, PAGE) else {
                return false;
            };
            let Some(last) = page.last().map(|e| e.seq) else {
                return false;
            };
            read += page.len();
            after = last;
            let found = page.iter().any(|e| {
                matches!(&e.event, Event::ItemCompleted { item, .. } if item.parent_id.is_none() && f(item))
            });
            if found {
                return true;
            }
            if page.len() < PAGE {
                return false;
            }
        }
        false
    }

    /// The completed top-level items of one turn, and the turn as it ended,
    /// read from where the turn starts (`start_seq`), at most
    /// [`TURN_EVENTS`] events; nothing without a start.
    pub(super) fn turn_items(
        &self,
        id: &str,
        turn_id: &str,
        start_seq: Option<u64>,
    ) -> Result<(Vec<Item>, Option<Turn>)> {
        let mut items = vec![];
        let mut ended = None;
        let Some(start) = start_seq else {
            return Ok((items, ended));
        };
        for e in self
            .inner
            .store
            .events(id, start.saturating_sub(1), TURN_EVENTS)?
        {
            match e.event {
                Event::ItemCompleted { item, .. }
                    if item.parent_id.is_none() && item.turn_id.as_deref() == Some(turn_id) =>
                {
                    items.push(item)
                }
                Event::TurnCompleted { turn, .. } if turn.id == turn_id => {
                    ended = Some(turn);
                    break;
                }
                _ => {}
            }
        }
        Ok((items, ended))
    }

    /// A turn's result summary and git record. Blocking.
    fn compute_result(
        &self,
        id: &str,
        turn: &Turn,
        head_before: Option<String>,
        iteration: u32,
        start_seq: Option<u64>,
        baseline: Option<wk::TurnBaseline>,
    ) -> Result<(ResultSummary, TurnRecord)> {
        let s = self.get_session(id)?;
        let (items, _) = self.turn_items(id, &turn.id, start_seq)?;
        let outcome = items
            .iter()
            .rev()
            .find(|i| i.kind == ItemKind::AgentMessage && !i.text.trim().is_empty());
        let tests = self.tests_of(&items);
        let mut record = TurnRecord {
            start_seq,
            ended_at: turn.ended_at,
            head_before: head_before.clone(),
            ..Default::default()
        };
        let backend = self
            .inner
            .worktrees
            .clone()
            .filter(|_| !s.folderless && s.mode == SessionMode::Structured);
        let mut stats = None;
        let mut cut = false;
        if let Some(b) = &backend {
            record.head_after = b.head(&s.cwd);
            if let Some(h) = &record.head_after {
                self.note_tip(id, h);
            }
            record.branch = b.branch(&s.cwd);
            if let Some(before) = &head_before {
                if let Some((files, truncated)) = b.changes_since(&s.cwd, before) {
                    stats = Some(files);
                    cut = truncated;
                }
                if let Some(after) = &record.head_after {
                    record.commits = b.commits_between(&s.cwd, before, after).unwrap_or(0);
                }
            }
        }
        let mut stats = match (stats, &baseline) {
            (Some(stats), Some(base)) => {
                wk::changed_since_baseline(stats, &base.files, |p| file_time(&s.cwd, p))
            }
            (Some(stats), None) => stats,
            (None, _) => file_changes(&items),
        };
        stats.sort_by_key(|f| std::cmp::Reverse(f.added + f.deleted));
        record.files = stats.len() as u32;
        record.added = stats.iter().map(|f| u64::from(f.added)).sum();
        record.deleted = stats.iter().map(|f| u64::from(f.deleted)).sum();
        record.files_truncated = cut || stats.len() > RECORD_FILES;
        let all_files = stats.clone();
        stats.truncate(RECORD_FILES);
        record.file_stats = stats;
        record.tests = tests.clone();
        let proof = self.build_proof(
            &s,
            &turn.id,
            &items,
            &record,
            &all_files,
            baseline.as_ref().map(|b| &b.weakening),
        );
        let gaps: Vec<String> = proof.gaps.iter().map(|g| g.kind().to_string()).collect();
        // The row's test counts are the Proof's: per test command, its last run.
        let count = |k: EvidenceKind| proof.evidence.iter().filter(|e| e.kind == k).count() as u32;
        let (tests_run, tests_failed, tests_unknown) = (
            proof.evidence.len() as u32,
            count(EvidenceKind::Fails),
            count(EvidenceKind::Unknown),
        );
        record.proof = Some(proof);
        let summary = ResultSummary {
            turn_id: turn.id.clone(),
            iteration,
            ended_at: turn.ended_at.unwrap_or_else(crate::now),
            outcome_line: outcome
                .map(|i| wk::clip(&wk::first_line(&i.text), 140))
                .unwrap_or_default(),
            files: record.files,
            added: record.added,
            deleted: record.deleted,
            files_truncated: record.files_truncated,
            tests_run,
            tests_failed,
            tests_unknown,
            pr: self.main_pr(id),
            gaps,
        };
        Ok((summary, record))
    }

    /// The test commands that ran in these items.
    fn tests_of(&self, items: &[Item]) -> Vec<TestRun> {
        let patterns = wk::test_patterns(
            self.inner
                .store
                .get_setting(wk::TEST_PATTERNS_KEY)
                .ok()
                .flatten()
                .as_deref(),
        );
        crate::work::proof::test_runs(items, &patterns)
    }

    /// The pull request a session's row shows: an open one in its tree,
    /// else the latest checked.
    pub(super) fn main_pr(&self, id: &str) -> Option<PrFact> {
        let prs: Vec<PrFact> = self.tree(id).into_iter().flat_map(|m| m.prs).collect();
        prs.iter()
            .filter(|p| matches!(p.state, PrState::Open | PrState::Draft))
            .max_by_key(|p| p.checked_at)
            .or_else(|| prs.iter().max_by_key(|p| p.checked_at))
            .cloned()
    }

    /// The full Result card of a turn: the latest result's when `turn_id` is None.
    pub async fn work_result(&self, id: &str, turn_id: Option<&str>) -> Result<TurnResult> {
        let s = self.known(id)?;
        // A turn that just ended: its result is being worked out.
        let pending = self
            .inner
            .runtimes
            .lock()
            .get(id)
            .and_then(|rt| rt.result_pending.as_ref().map(|(t, _)| t.clone()));
        if let Some(t) = pending.filter(|t| turn_id.is_none_or(|want| want == t)) {
            let _ = t;
            return Err(WorkError::new(
                "proof_pending",
                "the result is still being worked out; try again in a moment",
            )
            .into());
        }
        let turn_id = match turn_id.or(s.result.as_ref().map(|r| r.turn_id.as_str())) {
            Some(t) => t.to_string(),
            None => return Err(no_result()),
        };
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.build_result(&s, &turn_id))
            .await
            .map_err(|e| anyhow!(e))?
    }

    /// `work.result`, blocking.
    pub(super) fn build_result(&self, s: &Session, turn_id: &str) -> Result<TurnResult> {
        let kept = self.turn_record(&s.id, turn_id);
        let start_seq = kept.as_ref().and_then(|r| r.start_seq);
        let (items, turn) = self.turn_items(&s.id, turn_id, start_seq)?;
        let delivery = s
            .feature_owner
            .then(|| self.feature(&s.id).ok().and_then(|f| f.report))
            .flatten();
        let summary = match (&s.result, &turn) {
            (Some(r), _) if r.turn_id == turn_id => r.clone(),
            (_, Some(t)) => {
                self.compute_result(
                    &s.id,
                    t,
                    None,
                    t.iteration.unwrap_or(s.iteration),
                    start_seq,
                    None,
                )?
                .0
            }
            _ => return Err(no_result()),
        };
        let record = kept.unwrap_or_else(|| TurnRecord {
            file_stats: file_changes(&items),
            ..Default::default()
        });
        let outcome = items
            .iter()
            .rev()
            .find(|i| i.kind == ItemKind::AgentMessage && !i.text.trim().is_empty());
        let since_review = match (&s.review_base, &self.inner.worktrees) {
            (Some(base), Some(b)) if !s.folderless => {
                b.changes_since(&s.cwd, base).map(|(stats, _)| DiffTotals {
                    files: stats.len() as u32,
                    added: stats.iter().map(|f| u64::from(f.added)).sum(),
                    deleted: stats.iter().map(|f| u64::from(f.deleted)).sum(),
                })
            }
            _ => None,
        };
        let pushed = items.iter().any(|i| {
            i.kind == ItemKind::CommandExec
                && wk::exit_code_of(i) == Some(0)
                && wk::command_of(i).is_some_and(|c| c.contains("git push"))
        });
        let workers = if s.orchestrator {
            self.workers_of(&s.id)
                .into_iter()
                .filter(|w| !w.archived)
                .map(|w| {
                    let r = w.result.clone();
                    WorkerResult {
                        pr: self.main_pr(&w.id),
                        session_id: w.id,
                        title: w.title,
                        work_state: w.work_state,
                        files: r.as_ref().map_or(0, |r| r.files),
                        added: r.as_ref().map_or(0, |r| r.added),
                        deleted: r.as_ref().map_or(0, |r| r.deleted),
                    }
                })
                .collect()
        } else {
            vec![]
        };
        let (duration_ms, cost_usd) = match &turn {
            Some(t) => (
                t.ended_at
                    .map(|e| (e - t.started_at).num_milliseconds().max(0) as u64)
                    .unwrap_or(0),
                t.usage.as_ref().and_then(|u| u.total_cost_usd),
            ),
            None => (0, None),
        };
        Ok(TurnResult {
            summary,
            outcome: match (outcome, &delivery) {
                (Some(i), _) => wk::clip(&wk::first_paragraph(&i.text), 1200),
                (None, Some(d)) => wk::clip(&d.what, 1200),
                (None, None) => String::new(),
            },
            outcome_item_id: outcome.map(|i| i.id.clone()),
            duration_ms,
            cost_usd,
            head_before: record.head_before,
            head_after: record.head_after,
            commits: record.commits,
            pushed,
            branch: record
                .branch
                .or_else(|| s.worktree.as_ref().map(|w| w.branch.clone())),
            file_stats: record.file_stats,
            since_review,
            tests: self.tests_of(&items),
            prs: self.tree(&s.id).into_iter().flat_map(|m| m.prs).collect(),
            workers,
            delivery,
            proof: record.proof,
        })
    }

    // ------------------------------------------------------------ actions

    /// Accept the session's work (`work.accept`). With `force`, also when a
    /// blocker holds it in `needs_you`; never with something open for the
    /// user (an approval, a question, a decision, a worker's).
    /// `acknowledged_gaps` (Gap kinds) and `checked_criteria` (indexes) are
    /// kept on the acceptance.
    pub async fn work_accept(
        &self,
        id: &str,
        force: bool,
        acknowledged_gaps: Vec<String>,
        checked_criteria: Vec<u32>,
    ) -> Result<Session> {
        let s = self.known(id)?;
        if s.archived {
            return Err(archived());
        }
        // What the user accepts: checked again before anything is changed.
        let seen = (
            s.review.clone(),
            s.acceptance.clone(),
            self.turn_generation(id),
        );
        let head = match (&self.inner.worktrees, s.folderless) {
            (Some(b), false) => {
                let (b, cwd) = (b.clone(), s.cwd.clone());
                tokio::task::spawn_blocking(move || b.head(&cwd))
                    .await
                    .ok()
                    .flatten()
            }
            _ => None,
        };
        if let Some(h) = &head {
            self.note_tip(id, h);
        }
        // Checked and made under the session's gate (no message starts a
        // turn meanwhile) and the derivation lock; the row is checked again
        // as it is changed, so an event in between makes it stale.
        let _gate = self.gate(id).await;
        {
            let _work = self.inner.work.lock();
            let s = self.known(id)?;
            if s.archived {
                return Err(archived());
            }
            if (
                s.review.clone(),
                s.acceptance.clone(),
                self.turn_generation(id),
            ) != seen
            {
                return Err(stale_error());
            }
            // The result's deterministic Proof first: its gaps decide.
            if let Some(r) = &s.review {
                let ready = s.result.as_ref().is_some_and(|x| x.turn_id == r.turn_id)
                    && self
                        .turn_record(id, &r.turn_id)
                        .is_some_and(|t| t.proof.is_some());
                if !ready {
                    return Err(WorkError::new(
                        "proof_pending",
                        "the result's checks are still being worked out; try again in a moment",
                    )
                    .into());
                }
            }
            let gaps_seen = s.result.as_ref().map(|r| r.gaps.clone());
            if s.work_state == WorkState::Done
                && s.acceptance
                    .as_ref()
                    .is_some_and(|a| a.by == AcceptedBy::User)
            {
                return Ok(s);
            }
            let inputs = self.work_inputs(&s);
            accept_allowed(&s, &inputs, force)?;
            // A result with serious gaps is accepted only knowingly (§2.3).
            let serious: Vec<&str> = s
                .result
                .as_ref()
                .filter(|r| s.review.as_ref().is_some_and(|v| v.turn_id == r.turn_id))
                .map(|r| {
                    r.gaps
                        .iter()
                        .map(String::as_str)
                        .filter(|g| crate::work::proof::SERIOUS_GAPS.contains(g))
                        .collect()
                })
                .unwrap_or_default();
            if !serious.is_empty() && !force {
                return Err(WorkError::new(
                    "needs_force",
                    format!(
                        "the result has open gaps ({}); accept with force to accept anyway",
                        serious.join(", ")
                    ),
                )
                .into());
            }
            let mut stale = false;
            self.change_session_stored(id, false, |x| {
                if x.archived
                    || x.review != s.review
                    || x.result.as_ref().map(|r| r.gaps.clone()) != gaps_seen
                    || x.acceptance != s.acceptance
                    || x.blocker != s.blocker
                    || x.pending_count > 0
                    || x.status == SessionStatus::Running
                {
                    stale = true;
                    return false;
                }
                let turn_id = x
                    .review
                    .as_ref()
                    .map(|r| r.turn_id.clone())
                    .or_else(|| x.result.as_ref().map(|r| r.turn_id.clone()));
                x.acceptance = Some(Acceptance {
                    by: AcceptedBy::User,
                    at: crate::now(),
                    head: head.clone(),
                    turn_id,
                    previous_review: x.review.clone(),
                    previous_review_base: x.review_base.clone(),
                    acknowledged_gaps: acknowledged_gaps.clone(),
                    checked_criteria: checked_criteria.clone(),
                });
                if head.is_some() {
                    x.review_base = head.clone();
                }
                x.review = None;
                x.later = None;
                if force {
                    x.blocker = None;
                }
                true
            })?;
            if stale {
                return Err(stale_error());
            }
        }
        self.refresh_work(id, Cause::User);
        self.get_session(id)
    }

    /// Undo the user's Accept (`work.unaccept`): back to Ready for review,
    /// with the review and baseline the acceptance kept (also after a restart).
    pub async fn work_unaccept(&self, id: &str) -> Result<Session> {
        let before = self.known(id)?;
        let seen = (before.acceptance.clone(), self.turn_generation(id));
        let _gate = self.gate(id).await;
        {
            let _work = self.inner.work.lock();
            let s = self.known(id)?;
            let Some(a) = s.acceptance.clone().filter(|a| a.by == AcceptedBy::User) else {
                return Err(WorkError::new("not_accepted", "the user has not accepted it").into());
            };
            if (s.acceptance.clone(), self.turn_generation(id)) != seen {
                return Err(stale_error());
            }
            let mut stale = false;
            self.change_session_stored(id, false, |x| {
                // A newer result (an Aura turn that changed something since)
                // is not overwritten by the older one.
                if x.acceptance.as_ref() != Some(&a) || x.review.is_some() {
                    stale = true;
                    return false;
                }
                x.review = a.previous_review.clone().or_else(|| {
                    a.turn_id.clone().map(|turn_id| ReviewPending {
                        turn_id,
                        since: a.at,
                    })
                });
                x.review_base = a.previous_review_base.clone();
                x.acceptance = None;
                true
            })?;
            if stale {
                return Err(stale_error());
            }
        }
        self.refresh_work(id, Cause::User);
        self.get_session(id)
    }

    /// Park the session until `until`, or until brought back (`work.later`).
    pub fn work_later(&self, id: &str, until: Option<DateTime<Utc>>) -> Result<Session> {
        let s = self.known(id)?;
        if s.archived {
            return Err(archived());
        }
        if until.is_some_and(|u| u <= crate::now()) {
            return Err(WorkError::new("in_past", "pick a time in the future").into());
        }
        self.change_session_stored(id, false, |x| {
            x.later = Some(Later {
                until,
                set_at: crate::now(),
            });
            true
        })?;
        self.refresh_work(id, Cause::User);
        self.get_session(id)
    }

    /// Bring a parked session back (`work.bring_back`).
    pub fn work_bring_back(&self, id: &str) -> Result<Session> {
        let s = self.known(id)?;
        if s.later.is_none() {
            return Err(WorkError::new("not_later", "it is not parked").into());
        }
        self.change_session_stored(id, false, |x| x.later.take().is_some())?;
        self.refresh_work(id, Cause::User);
        self.get_session(id)
    }

    /// Clear the session's blocker (`work.dismiss`).
    pub fn work_dismiss(&self, id: &str) -> Result<Session> {
        let s = self.known(id)?;
        if s.blocker.is_none() {
            return Err(WorkError::new("no_blocker", "nothing stopped it").into());
        }
        self.change_session_stored(id, false, |x| x.blocker.take().is_some())?;
        self.refresh_work(id, Cause::User);
        self.get_session(id)
    }

    /// What happened since `since`: leaders only, the latest change per session.
    pub fn work_recap(&self, since: DateTime<Utc>) -> Result<Recap> {
        let entries = self.inner.store.work_log_since(since)?;
        let mut recap = wk::recap(since, entries, |id| {
            self.get_session(id).ok().map(|s| s.title)
        });
        recap.spend_by_session = self.spend_by_session(since)?;
        // What everything cost since: known only when every turn is priced.
        let mut total = 0.0;
        let mut known = true;
        for r in self.inner.store.usage_records(Some(since), None, None)? {
            match r.cost() {
                Some((c, _)) => total += c,
                None => known = false,
            }
        }
        recap.spend_usd = known.then_some(total);
        recap.active_minutes = self.active_minutes(since, crate::now());
        recap.running = self
            .list_sessions()
            .into_iter()
            .filter(|s| {
                s.orchestrator_id.is_none() && !s.archived && s.work_state == WorkState::Working
            })
            .map(|s| s.id)
            .collect();
        recap.airlock_staged = self
            .airlock_list(crate::airlock::AirlockFilter {
                session_id: None,
                leader_id: None,
                status: Some(crate::airlock::AirlockStatus::Staged),
            })
            .map(|a| a.len() as u32)
            .unwrap_or(0);
        recap.envelopes_warned = self
            .envelope_list()
            .unwrap_or_default()
            .into_iter()
            .filter(|e| matches!(e.state, EnvelopeState::WrapUp | EnvelopeState::Reached))
            .map(|e| e.scope)
            .collect();
        Ok(recap)
    }

    /// Keep how long a turn ran, for the recap's active minutes.
    fn note_turn_span(&self, id: &str, turn: &Turn) {
        let Some(ended) = turn.ended_at else { return };
        let key = format!("{:020}:{id}:{}", ended.timestamp_millis(), turn.id);
        let span = TurnSpan {
            started_at: turn.started_at,
            ended_at: ended,
        };
        if let Ok(json) = serde_json::to_string(&span) {
            if let Err(e) = self
                .inner
                .store
                .save_feature_record(WORK_ACTIVE, &key, &json)
            {
                tracing::warn!("keep the time of turn {}: {e:#}", turn.id);
            }
        }
    }

    /// Minutes agents ran between `since` and `now`: finished turns and
    /// the ones running, the part of each in the period.
    fn active_minutes(&self, since: DateTime<Utc>, now: DateTime<Utc>) -> f64 {
        let part = |a: DateTime<Utc>, b: DateTime<Utc>| {
            let (a, b) = (a.max(since), b.min(now));
            ((b - a).num_milliseconds().max(0) as f64) / 60_000.0
        };
        let mut minutes: f64 = self
            .inner
            .store
            .feature_records(WORK_ACTIVE)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(_, json)| serde_json::from_str::<TurnSpan>(&json).ok())
            .filter(|t| t.ended_at >= since)
            .map(|t| part(t.started_at, t.ended_at))
            .sum();
        minutes += self
            .inner
            .runtimes
            .lock()
            .values()
            .filter_map(|rt| rt.current_turn.as_ref().map(|t| t.started_at))
            .map(|start| part(start, now))
            .sum::<f64>();
        (minutes * 10.0).round() / 10.0
    }

    /// The sessions that spent the most since `since`, priced as the
    /// feature cost is (the agent's own cost, else an estimate from tokens).
    fn spend_by_session(&self, since: DateTime<Utc>) -> Result<Vec<SessionSpend>> {
        let mut by: HashMap<String, SessionSpend> = HashMap::new();
        for r in self.inner.store.usage_records(Some(since), None, None)? {
            let Some((cost, estimated)) = r.cost() else {
                continue;
            };
            let e = by
                .entry(r.session_id.clone())
                .or_insert_with(|| SessionSpend {
                    title: self
                        .get_session(&r.session_id)
                        .map(|s| s.title)
                        .unwrap_or_else(|_| r.session_title.clone()),
                    session_id: r.session_id.clone(),
                    cost_usd: 0.0,
                    estimated: false,
                });
            e.cost_usd += cost;
            e.estimated |= estimated;
        }
        let mut out: Vec<SessionSpend> = by.into_values().filter(|s| s.cost_usd > 0.0).collect();
        out.sort_by(|a, b| b.cost_usd.total_cmp(&a.cost_usd));
        out.truncate(10);
        Ok(out)
    }

    /// Give a turn the iteration it belongs to: a user's turn after a
    /// review or an Accept starts the next one (as `work::event_facts`
    /// counts it); a turn that ends keeps its start's.
    pub(super) fn number_iteration(&self, id: &str, ev: &mut Event) {
        match ev {
            Event::TurnStarted { turn, .. } => {
                let Ok(s) = self.get_session(id) else { return };
                let user = self
                    .inner
                    .runtimes
                    .lock()
                    .get(id)
                    .and_then(|rt| rt.next_origin)
                    .unwrap_or(Origin::User)
                    == Origin::User
                    && !self.delivering_to(id);
                let next = user && (s.review.is_some() || s.acceptance.is_some());
                turn.iteration = Some(s.iteration + u32::from(next));
            }
            Event::TurnCompleted { turn, .. } if turn.iteration.is_none() => {
                turn.iteration = self.inner.runtimes.lock().get(id).and_then(|rt| {
                    rt.current_turn
                        .as_ref()
                        .filter(|t| t.id == turn.id)
                        .and_then(|t| t.iteration)
                });
            }
            _ => {}
        }
    }

    /// Make the session's last turn its result, as it is (`work.result_from_last_turn`):
    /// "Review what's there", e.g. after an envelope stopped it. The session
    /// becomes Ready; what stopped it is dismissed.
    pub async fn work_result_from_last_turn(&self, id: &str) -> Result<Session> {
        let s = self.known(id)?;
        if s.archived {
            return Err(archived());
        }
        // The same session kinds as a turn's own end (§2.2).
        if s.mode == SessionMode::Terminal {
            return Err(
                WorkError::new("not_reviewable", "a terminal has no result to review").into(),
            );
        }
        if s.feature_owner {
            return Err(WorkError::new(
                "not_reviewable",
                "a feature owner's result is its delivery report",
            )
            .into());
        }
        let _gate = self.gate(id).await;
        if s.orchestrator && !self.tree_settled(&s) {
            return Err(WorkError::new(
                "working",
                "its workers are still working; review it once they stop",
            )
            .into());
        }
        let (busy, last, head) = {
            let rts = self.inner.runtimes.lock();
            match rts.get(id) {
                Some(rt) => (
                    rt.current_turn.is_some() || rt.awaiting(),
                    rt.last_turn.clone(),
                    rt.turn_head.clone(),
                ),
                None => (false, None, None),
            }
        };
        if busy {
            return Err(
                WorkError::new("working", "it is still working; review it once it stops").into(),
            );
        }
        let (turn, start_seq) = match last {
            Some(t) => t,
            None => self.find_last_turn(id).ok_or_else(|| {
                anyhow::Error::from(WorkError::new("no_turn", "it has no turn to review yet"))
            })?,
        };
        let head_before = head.filter(|(t, _)| *t == turn.id).and_then(|(_, h)| h);
        let pending =
            self.inner.runtimes.lock().get(id).is_some_and(|rt| {
                !rt.pending_approvals.is_empty() || !rt.pending_inputs.is_empty()
            });
        let mut open = pending;
        let mut gone = false;
        let s = self.change_session_stored(id, false, |x| {
            if x.archived {
                gone = true;
                return false;
            }
            if open || x.pending_count > 0 {
                open = true;
                return false;
            }
            x.review = Some(ReviewPending {
                turn_id: turn.id.clone(),
                since: crate::now(),
            });
            x.blocker = None;
            x.later = None;
            if x.acceptance
                .as_ref()
                .is_some_and(|a| a.by == AcceptedBy::Auto)
            {
                x.acceptance = None;
            }
            true
        })?;
        if gone {
            return Err(archived());
        }
        if open {
            return Err(WorkError::new(
                "pending_open",
                "answer the open approval or question first",
            )
            .into());
        }
        self.refresh_work(id, Cause::User);
        self.record_result(&s, turn, head_before, start_seq);
        self.get_session(id)
    }

    /// The latest turn that ended, from the stored history (after a
    /// restart), looked up from its end, with where that turn starts.
    fn find_last_turn(&self, id: &str) -> Option<(Turn, Option<u64>)> {
        let store = &self.inner.store;
        let done = store.last_event(id, "turn_completed", None).ok()??;
        let Event::TurnCompleted { turn, .. } = done.event else {
            return None;
        };
        let start = store
            .last_event(id, "turn_started", Some(done.seq))
            .ok()
            .flatten()
            .filter(|e| matches!(&e.event, Event::TurnStarted { turn: t, .. } if t.id == turn.id))
            .map(|e| e.seq);
        Some((turn, start))
    }

    // ------------------------------------------------------------ PRs

    /// A mod reports a pull request's state for a session. `source` is the
    /// mod's id; it replaces whatever the fact says. An older report than
    /// the one kept (by `checked_at`) is ignored. A merge counts as Accept.
    pub async fn report_pr(&self, id: &str, mut pr: PrFact, source: &str) -> Result<Session> {
        let s = self.known(id)?;
        if pr.url.trim().is_empty() {
            bail!("a pull request needs its url");
        }
        pr.source = source.to_string();
        // A merge counts as Accept only when it is news (not a report of a
        // merge already known, which comes again after a new turn) and the
        // pull request is the session's own: from its branch, or opened by
        // its agent. Never for the sessions above it: they have their own.
        let newly_merged = pr.state == PrState::Merged
            && !s
                .prs
                .iter()
                .any(|p| p.url.eq_ignore_ascii_case(&pr.url) && p.state == PrState::Merged);
        let owned = newly_merged && self.owns_pr(&s, &pr).await;
        let merge_commit = pr.merge_commit.clone();
        let mut verified = None;
        // Checked again as the fact is stored, after the ownership lookup
        // (which awaited): only a fresh report (not older than the one kept)
        // of a merge still new for this very PR accepts and counts.
        self.change_session(id, false, |s| {
            if let Some(old) = s.prs.iter().find(|p| p.url == pr.url) {
                if old.checked_at > pr.checked_at || *old == pr {
                    return false;
                }
            }
            let still_new = pr.state == PrState::Merged
                && !s
                    .prs
                    .iter()
                    .any(|p| p.url.eq_ignore_ascii_case(&pr.url) && p.state == PrState::Merged);
            s.prs.retain(|p| p.url != pr.url);
            s.prs.push(pr.clone());
            if owned
                && still_new
                && wk::pr_identity(&pr.url)
                    .is_some_and(|(r, n)| r == pr.repo.to_ascii_lowercase() && n == pr.number)
            {
                merge_accept(s, merge_commit.clone());
                verified = Some(wk::VerifiedMerge {
                    repo: pr.repo.to_ascii_lowercase(),
                    number: pr.number,
                    head_sha: pr.head_sha.clone(),
                    base_ref: pr.base_ref.clone(),
                });
            }
            true
        })?;
        if let Some(v) = verified {
            self.note_evidence(WORK_MERGES, id, KEEP_MERGES, vec![v]);
        }
        self.refresh_work(id, Cause::Event);
        self.get_session(id)
    }

    /// Whether `pr` is the session's own, matched exactly by owner/repo and
    /// number: its agent opened it (its `gh pr create` printed that very
    /// URL), or it is from the session's repository and branch and its head
    /// commit was a tip of the session's branch at some point (a branch
    /// name reused for an old PR is not enough). A URL merely added is not.
    async fn owns_pr(&self, s: &Session, pr: &PrFact) -> bool {
        let Some(identity) = wk::pr_identity(&pr.url) else {
            return false;
        };
        if identity.0 != pr.repo.to_ascii_lowercase() || identity.1 != pr.number {
            return false;
        }
        let me = self.clone();
        let (s, pr) = (s.clone(), pr.clone());
        tokio::task::spawn_blocking(move || {
            let created: Vec<(String, u64)> = me.evidence(WORK_CREATED, &s.id);
            if created.contains(&identity) {
                return true;
            }
            if let (Some(b), false, Some(head)) =
                (&me.inner.worktrees, s.folderless, pr.head_sha.as_deref())
            {
                let branch = s
                    .worktree
                    .as_ref()
                    .map(|w| w.branch.clone())
                    .or_else(|| b.branch(&s.cwd));
                let same_repo = b
                    .github_repo(&s.cwd)
                    .is_some_and(|r| r.to_ascii_lowercase() == identity.0);
                if let Some(now) = b.head(&s.cwd) {
                    me.note_tip(&s.id, &now);
                }
                let tips: Vec<String> = me.evidence(WORK_TIPS, &s.id);
                if same_repo
                    && branch.is_some()
                    && branch == pr.head_ref
                    && tips.iter().any(|t| t == head)
                {
                    return true;
                }
            }
            // From before Aura kept what `gh pr create` printed.
            me.any_item(&s.id, |i| {
                i.kind == ItemKind::CommandExec
                    && wk::exit_code_of(i) == Some(0)
                    && wk::command_of(i).is_some_and(|c| wk::runs_command(&c, "gh pr create"))
                    && wk::created_prs(i.data.get("output").and_then(|o| o.as_str()).unwrap_or(""))
                        .contains(&identity)
            })
        })
        .await
        .unwrap_or(false)
    }

    /// The commit `sha` is (or was) the tip of the session's branch.
    fn note_tip(&self, id: &str, sha: &str) {
        self.note_evidence(WORK_TIPS, id, KEEP_TIPS, vec![sha.to_string()]);
    }

    /// Add `new` to a session's evidence list `ns` (once each), keeping the latest `keep`.
    pub(super) fn note_evidence<T>(&self, ns: &str, id: &str, keep: usize, new: Vec<T>)
    where
        T: serde::Serialize + serde::de::DeserializeOwned + PartialEq,
    {
        let _guard = self.inner.work_evidence.lock();
        let mut list: Vec<T> = self.evidence(ns, id);
        let before = list.len();
        for n in new {
            if !list.contains(&n) {
                list.push(n);
            }
        }
        if list.len() == before {
            return;
        }
        let drop = list.len().saturating_sub(keep);
        list.drain(..drop);
        let saved = serde_json::to_string(&list)
            .map_err(anyhow::Error::from)
            .and_then(|json| {
                self.inner
                    .store
                    .save_feature_record(&format!("{ns}:{id}"), EVIDENCE, &json)
            });
        if let Err(e) = saved {
            tracing::warn!("keep {ns} of {id}: {e:#}");
        }
    }

    /// A session's evidence list `ns`.
    pub(super) fn evidence<T: serde::de::DeserializeOwned>(&self, ns: &str, id: &str) -> Vec<T> {
        self.inner
            .store
            .feature_records(&format!("{ns}:{id}"))
            .ok()
            .and_then(|r| r.into_iter().find(|(k, _)| k == EVIDENCE))
            .and_then(|(_, json)| serde_json::from_str(&json).ok())
            .unwrap_or_default()
    }

    /// The merges verified as this session's own.
    pub fn session_verified_merges(&self, id: &str) -> Vec<wk::VerifiedMerge> {
        self.evidence(WORK_MERGES, id)
    }

    /// Merges verified as a session's own, for every session with a worktree:
    /// what worktree cleanup may count as a squash merge.
    pub fn verified_merges(&self) -> Vec<(WorktreeInfo, wk::VerifiedMerge)> {
        self.list_sessions()
            .into_iter()
            .filter_map(|s| Some((s.worktree?, s.id)))
            .flat_map(|(w, id)| {
                self.evidence::<wk::VerifiedMerge>(WORK_MERGES, &id)
                    .into_iter()
                    .map(move |m| (w.clone(), m))
            })
            .collect()
    }

    /// A mod forgets a pull request of a session (Unlink).
    pub fn clear_pr(&self, id: &str, url: &str) -> Result<Session> {
        self.known(id)?;
        self.change_session(id, false, |s| {
            let before = s.prs.len();
            s.prs.retain(|p| p.url != url);
            s.prs.len() != before
        })?;
        self.refresh_work(id, Cause::Event);
        self.get_session(id)
    }

    // ------------------------------------------------------------ timers

    /// Bring back sessions whose Later time came, work every state out again
    /// (what nothing announced: a message that never started a turn, say),
    /// archive done work that is old enough, and prune the work log. Run
    /// from the idle sweep.
    pub async fn work_tick(&self, now: DateTime<Utc>) {
        for s in self.list_sessions() {
            if s.later
                .as_ref()
                .is_some_and(|l| l.until.is_some_and(|u| u <= now))
            {
                // The deadline as it is now: parked again meanwhile for
                // longer, or brought back, it stays as it is.
                let mut cleared = false;
                let _ = self.change_session(&s.id, false, |x| {
                    let due = x
                        .later
                        .as_ref()
                        .is_some_and(|l| l.until.is_some_and(|u| u <= now));
                    if due {
                        x.later = None;
                        cleared = true;
                    }
                    due
                });
                if cleared {
                    self.refresh_work(&s.id, Cause::Timer);
                }
            }
        }
        self.refresh_all_work(Cause::Event);
        self.archive_done(now).await;
        let prune = {
            let mut last = self.inner.work_log_pruned.lock();
            let due = last.is_none_or(|l| now - l > Duration::hours(1));
            if due {
                *last = Some(now);
            }
            due
        };
        if prune {
            let before = now - Duration::days(wk::WORK_LOG_DAYS);
            if let Err(e) = self.inner.store.prune_work_log(before) {
                tracing::warn!("prune the work log: {e:#}");
            }
            // Turn times, by when they ended (the key's start).
            let cut = format!("{:020}", before.timestamp_millis());
            for (k, _) in self
                .inner
                .store
                .feature_records(WORK_ACTIVE)
                .unwrap_or_default()
            {
                if k < cut {
                    let _ = self.inner.store.delete_feature_record(WORK_ACTIVE, &k);
                }
            }
        }
    }

    /// Days after which done work is archived; 0 never.
    pub fn done_archive_days(&self) -> u32 {
        match self.inner.store.get_setting(wk::DONE_ARCHIVE_DAYS_KEY) {
            Ok(Some(v)) => v.trim().parse().unwrap_or(wk::DONE_ARCHIVE_DAYS_DEFAULT),
            _ => wk::DONE_ARCHIVE_DAYS_DEFAULT,
        }
    }

    /// Archive leaders done for `work.done_archive_days`, with their
    /// workers: not a tree with a pinned session, a live agent or terminal,
    /// a turn running or on its way, or something waiting on the user.
    /// Checked for the whole tree, then again for each session under its
    /// gate right before it is archived.
    async fn archive_done(&self, now: DateTime<Utc>) {
        let days = self.done_archive_days();
        if days == 0 {
            return;
        }
        let old_done = |s: &Session| {
            s.orchestrator_id.is_none()
                && !s.archived
                && !s.pinned
                && s.work_state == WorkState::Done
                && s.done_at
                    .is_some_and(|d| d + Duration::days(i64::from(days)) <= now)
        };
        let due: Vec<Session> = self.list_sessions().into_iter().filter(old_done).collect();
        'tree: for leader in due {
            let tree = self.tree(&leader.id);
            if !tree.iter().all(|m| self.may_archive(m)) {
                continue;
            }
            // Workers first, the leader last.
            for m in tree.iter().rev() {
                let _gate = self.gate(&m.id).await;
                let still = self.get_session(&leader.id).is_ok_and(|l| old_done(&l))
                    && self.get_session(&m.id).is_ok_and(|s| self.may_archive(&s));
                if !still {
                    continue 'tree;
                }
                if let Err(e) = self.set_archived_gated(&m.id, true).await {
                    tracing::warn!("archive done session {}: {e:#}", m.id);
                    continue 'tree;
                }
            }
        }
    }

    /// Nothing about `s` is going on or open: it may be archived on its own.
    fn may_archive(&self, s: &Session) -> bool {
        let quiet = self.inner.runtimes.lock().get(&s.id).is_none_or(|rt| {
            rt.driver.is_none()
                && rt.pty.is_none()
                && rt.current_turn.is_none()
                && rt.awaiting_turn.is_none()
                && rt.pending_approvals.is_empty()
                && rt.pending_inputs.is_empty()
        });
        quiet
            && !s.pinned
            && s.pending_count == 0
            && s.status != SessionStatus::Running
            && !self.aura_in_flight(&s.id)
    }

    // ------------------------------------------------------------ follows

    /// `session.create {follows, follow_mode}`: check the followed session
    /// and, with no folder of its own, put the new one where it says.
    pub(super) fn resolve_follows(&self, opts: &mut CreateSessionOpts) -> Result<()> {
        let Some(f) = opts.follows.clone().filter(|f| !f.is_empty()) else {
            opts.follows = None;
            return Ok(());
        };
        let orig = self.known(&f)?;
        if opts.worktree.is_some() || orig.folderless {
            return Ok(());
        }
        match opts.follow_mode.unwrap_or(FollowMode::SameWorktree) {
            FollowMode::SameWorktree => {
                if opts.cwd.trim().is_empty() {
                    opts.cwd = orig.cwd.clone();
                }
            }
            FollowMode::NewBranch => {
                if opts.cwd.trim().is_empty() {
                    opts.cwd = orig
                        .worktree
                        .as_ref()
                        .map(|w| w.repo_root.clone())
                        .unwrap_or_else(|| orig.cwd.clone());
                }
                opts.worktree = Some(WorktreeOpts {
                    branch: fix_branch(&orig.title),
                    base: orig
                        .worktree
                        .as_ref()
                        .and_then(|w| w.base_ref.clone())
                        .filter(|b| b != "HEAD"),
                    path: None,
                });
            }
        }
        Ok(())
    }

    /// The session, or `unknown_session`.
    pub(super) fn known(&self, id: &str) -> Result<Session> {
        self.get_session(id)
            .map_err(|_| WorkError::new("unknown_session", format!("unknown session {id}")).into())
    }
}

/// A merge counts as Accept when nothing was accepted yet.
fn merge_accept(s: &mut Session, merge_commit: Option<String>) -> bool {
    if s.acceptance.is_some() {
        return false;
    }
    s.acceptance = Some(Acceptance {
        by: AcceptedBy::Merge,
        at: crate::now(),
        head: merge_commit,
        turn_id: s.review.as_ref().map(|r| r.turn_id.clone()),
        previous_review: s.review.clone(),
        previous_review_base: s.review_base.clone(),
        acknowledged_gaps: vec![],
        checked_criteria: vec![],
    });
    s.review = None;
    true
}

/// Files and lines changed, from a turn's `file_change` items, for a folder
/// git cannot tell about.
fn file_changes(items: &[Item]) -> Vec<FileStat> {
    let mut out: Vec<FileStat> = vec![];
    for i in items.iter().filter(|i| i.kind == ItemKind::FileChange) {
        let Some(changes) = i.data.get("changes").and_then(|c| c.as_array()) else {
            continue;
        };
        for c in changes {
            let Some(path) = c.get("path").and_then(|p| p.as_str()) else {
                continue;
            };
            let diff = c.get("diff").and_then(|d| d.as_str()).unwrap_or("");
            let added = diff
                .lines()
                .filter(|l| l.starts_with('+') && !l.starts_with("+++"))
                .count() as u32;
            let deleted = diff
                .lines()
                .filter(|l| l.starts_with('-') && !l.starts_with("---"))
                .count() as u32;
            match out.iter_mut().find(|f| f.path == path) {
                Some(f) => {
                    f.added += added;
                    f.deleted += deleted;
                }
                None => out.push(FileStat {
                    path: path.to_string(),
                    added,
                    deleted,
                }),
            }
        }
    }
    out
}

/// A branch for a fix of `title`: `fix/<slug>-<random>`.
fn fix_branch(title: &str) -> String {
    let mut slug = String::new();
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    let tag = &crate::new_id()[..6];
    if slug.is_empty() {
        format!("fix/{tag}")
    } else {
        format!("fix/{slug}-{tag}")
    }
}

/// Whether Accept may go ahead (target-flow-spec §3.2): never with
/// something open for the user, even while parked; a blocker or a pull
/// request that needs the user only with `force`; not while it works.
fn accept_allowed(s: &Session, inputs: &Inputs, force: bool) -> Result<()> {
    let (state, reason) = wk::derive(s, inputs);
    if s.pending_count > 0 || inputs.pending.is_some() {
        return Err(
            WorkError::new("pending_open", "answer the open approval or question first").into(),
        );
    }
    match (state, &reason) {
        (
            WorkState::NeedsYou,
            WorkReason::Failed { .. }
            | WorkReason::Crashed { .. }
            | WorkReason::UsageLimit { .. }
            | WorkReason::AgentStopped { .. }
            | WorkReason::StoppedOnRestart
            | WorkReason::EnvelopeReached { .. },
        ) if !force => Err(WorkError::new(
            "needs_force",
            "the last turn did not finish; accept with force to accept anyway",
        )
        .into()),
        (
            WorkState::NeedsYou,
            WorkReason::PrChangesRequested { .. }
            | WorkReason::PrChecksFailing { .. }
            | WorkReason::PrConflict { .. }
            | WorkReason::PrClosed { .. }
            | WorkReason::PrReadyToMerge { .. },
        ) if !force => Err(WorkError::new(
            "needs_force",
            "its pull request needs you; accept with force to accept anyway",
        )
        .into()),
        (
            WorkState::NeedsYou,
            WorkReason::Approval { .. }
            | WorkReason::Question { .. }
            | WorkReason::Decision { .. }
            | WorkReason::Checkpoint { .. }
            | WorkReason::WorkerNeedsYou { .. },
        ) => Err(WorkError::new(
            "pending_open",
            format!("answer what is open first ({})", reason.kind()),
        )
        .into()),
        (WorkState::Working, _) => {
            Err(WorkError::new("working", "it is still working; accept once it stops").into())
        }
        _ => Ok(()),
    }
}

impl Manager {
    /// How many turns the session has started: a turn started since means
    /// what the user acted on is gone.
    fn turn_generation(&self, id: &str) -> u64 {
        self.inner
            .runtimes
            .lock()
            .get(id)
            .map_or(0, |rt| rt.turn_seq)
    }
}

fn stale_error() -> anyhow::Error {
    WorkError::new("stale", "it changed meanwhile; look again before accepting").into()
}

fn no_result() -> anyhow::Error {
    WorkError::new("no_result", "this session has no result yet").into()
}

fn archived() -> anyhow::Error {
    WorkError::new("archived", "the session is archived").into()
}

/// When a file of `cwd` was last modified, if it exists.
fn file_time(cwd: &str, path: &str) -> Option<std::time::SystemTime> {
    std::fs::metadata(std::path::Path::new(cwd).join(path))
        .and_then(|m| m.modified())
        .ok()
}
