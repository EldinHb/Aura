//! Work states (target-flow-spec §1-2): the transition table, driven by
//! agent events a test pushes itself.

use aura_core::*;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

type Sinks = Arc<Mutex<HashMap<String, EventSink>>>;

/// An agent that does nothing on its own: the test plays its events.
struct Quiet;

#[async_trait::async_trait]
impl Driver for Quiet {
    async fn send(&self, _input: Input) -> anyhow::Result<()> {
        Ok(())
    }
    async fn interrupt(&self) -> anyhow::Result<()> {
        Ok(())
    }
    async fn respond_approval(&self, _id: &str, _d: ApprovalDecision) -> anyhow::Result<()> {
        Ok(())
    }
    async fn respond_input(&self, _r: UserInputResponse) -> anyhow::Result<()> {
        Ok(())
    }
    async fn set(&self, _s: Setting) -> anyhow::Result<()> {
        Ok(())
    }
    async fn stop(&self) -> anyhow::Result<()> {
        Ok(())
    }
}

struct Agents {
    sinks: Sinks,
}

#[async_trait::async_trait]
impl Provider for Agents {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Claude
    }
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            kind: ProviderKind::Claude,
            display_name: "Fake".into(),
            available: true,
            version: None,
            binary: None,
            capabilities: CapabilitySet {
                structured: true,
                // Like Codex: a message may steer the running turn.
                steer: true,
                ..Default::default()
            },
            agents: vec![],
        }
    }
    async fn list_native(&self) -> anyhow::Result<Vec<NativeSession>> {
        Ok(vec![])
    }
    async fn start(
        &self,
        session: &Session,
        _fork: bool,
        sink: EventSink,
    ) -> anyhow::Result<Box<dyn Driver>> {
        self.sinks.lock().insert(session.id.clone(), sink);
        Ok(Box::new(Quiet))
    }
    fn terminal_command(&self, _s: &Session) -> Vec<String> {
        vec!["/bin/sh".into()]
    }
}

struct World {
    m: Manager,
    store: Arc<MemoryStore>,
    sinks: Sinks,
    dir: tempfile::TempDir,
}

fn world_with(store: Arc<MemoryStore>) -> World {
    let sinks: Sinks = Default::default();
    let m = Manager::new(
        store.clone(),
        vec![Arc::new(Agents {
            sinks: sinks.clone(),
        })],
        None,
    );
    World {
        m,
        store,
        sinks,
        dir: tempfile::tempdir().unwrap(),
    }
}

fn world() -> World {
    world_with(Arc::new(MemoryStore::default()))
}

impl World {
    async fn session(&self, opts: CreateSessionOpts) -> Session {
        self.m
            .create_session(CreateSessionOpts {
                provider: ProviderKind::Claude,
                cwd: self.dir.path().to_string_lossy().to_string(),
                ..opts
            })
            .await
            .unwrap()
    }

    fn emit(&self, id: &str, ev: Event) {
        self.sinks.lock().get(id).unwrap().send(ev).unwrap();
    }

    /// The user (or with `aura`, Aura) sends a message and the agent's turn
    /// runs: started, with `items`, ending `status`.
    async fn turn(&self, id: &str, aura: bool, items: Vec<Item>, status: TurnStatus) -> Turn {
        let input = Input {
            text: "go".into(),
            ..Default::default()
        };
        if aura {
            self.m.send_from_aura(id, input).await.unwrap();
        } else {
            self.m.send(id, input).await.unwrap();
        }
        self.play(id, items, status, None).await
    }

    /// The agent plays a turn nobody sent it a message for (a report turn).
    async fn play(
        &self,
        id: &str,
        items: Vec<Item>,
        status: TurnStatus,
        stop_reason: Option<&str>,
    ) -> Turn {
        let mut t = Turn {
            id: new_id(),
            session_id: id.into(),
            status: TurnStatus::Running,
            started_at: now(),
            ended_at: None,
            usage: None,
            error: None,
            stop_reason: None,
            iteration: None,
        };
        self.emit(
            id,
            Event::TurnStarted {
                session_id: id.into(),
                turn: t.clone(),
            },
        );
        for item in items {
            let item = Item {
                turn_id: Some(t.id.clone()),
                ..item
            };
            self.emit(
                id,
                Event::ItemCompleted {
                    session_id: id.into(),
                    item,
                },
            );
        }
        if status == TurnStatus::Running {
            return t;
        }
        t.status = status;
        t.ended_at = Some(now());
        t.error = (status == TurnStatus::Failed).then(|| "overloaded\nmore".into());
        t.stop_reason = stop_reason.map(str::to_string);
        self.emit(
            id,
            Event::TurnCompleted {
                session_id: id.into(),
                turn: t.clone(),
            },
        );
        t
    }

    /// Wait until the result under review has its Proof worked out.
    async fn proven(&self, id: &str) -> Session {
        self.until_with(id, |s| {
            s.review
                .as_ref()
                .is_some_and(|r| s.result.as_ref().is_some_and(|x| x.turn_id == r.turn_id))
        })
        .await
    }

    async fn until(&self, id: &str, want: WorkState) -> Session {
        self.until_with(id, |s| s.work_state == want).await
    }

    async fn until_with(&self, id: &str, ok: impl Fn(&Session) -> bool) -> Session {
        for _ in 0..100 {
            let s = self.m.get_session(id).unwrap();
            if ok(&s) {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let s = self.m.get_session(id).unwrap();
        panic!(
            "work state never came: {:?} {:?}",
            s.work_state, s.work_reason
        );
    }
}

fn reply(text: &str) -> Item {
    Item::new("x", None, ItemKind::AgentMessage)
        .with_text(text)
        .completed()
}

fn file_change() -> Item {
    Item::new("x", None, ItemKind::FileChange)
        .with_data(serde_json::json!({"changes": [{"path": "src/a.rs", "kind": "update", "diff": "+a\n+b\n-c"}]}))
        .completed()
}

fn pr(state: PrState, checks: ChecksState) -> PrFact {
    PrFact {
        url: "https://github.com/o/r/pull/7".into(),
        repo: "o/r".into(),
        number: 7,
        title: "Fix".into(),
        state,
        checks,
        checks_passed: 1,
        checks_total: 2,
        review: ReviewState::None,
        mergeable: Some(true),
        merge_queued: false,
        head_sha: None,
        head_ref: None,
        base_ref: Some("main".into()),
        merge_commit: (state == PrState::Merged).then(|| "abc".into()),
        source: String::new(),
        checked_at: now(),
    }
}

#[tokio::test]
async fn a_turn_that_never_started_ends_the_wait_and_ready_comes_with_its_result() {
    let w = world();
    let s = w.session(Default::default()).await;
    let mut rx = w.m.subscribe();
    // The user's turn runs; Aura sends a note meanwhile (an envelope's
    // wrap-up). Claude queues it into the running turn: no turn starts.
    let t1 = w.turn(&s.id, false, vec![], TurnStatus::Running).await;
    w.until_with(&s.id, |s| s.status == SessionStatus::Running)
        .await;
    w.m.send_from_aura(
        &s.id,
        Input {
            text: "[Aura] wrap up".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    w.emit(
        &s.id,
        Event::ItemCompleted {
            session_id: s.id.clone(),
            item: Item {
                turn_id: Some(t1.id.clone()),
                ..reply("Done with the work.")
            },
        },
    );
    w.emit(
        &s.id,
        Event::TurnCompleted {
            session_id: s.id.clone(),
            turn: Turn {
                status: TurnStatus::Completed,
                ended_at: Some(now()),
                ..t1.clone()
            },
        },
    );
    // Its answer ends as a turn that never said it started: nothing is
    // awaited after it, so the session does not stay working.
    w.emit(
        &s.id,
        Event::TurnCompleted {
            session_id: s.id.clone(),
            turn: Turn {
                id: new_id(),
                session_id: s.id.clone(),
                status: TurnStatus::Completed,
                started_at: now(),
                ended_at: Some(now()),
                usage: None,
                error: None,
                stop_reason: None,
                iteration: None,
            },
        },
    );
    let ready = w.until(&s.id, WorkState::Review).await;
    assert_eq!(ready.review.as_ref().unwrap().turn_id, t1.id);
    // Ready came with that turn's own result (what its notification says).
    let mut announced = None;
    while let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
        if let Event::WorkChanged {
            to: WorkState::Review,
            ..
        } = ev
        {
            announced = w.m.get_session(&s.id).unwrap().result.map(|r| r.turn_id);
            break;
        }
    }
    assert_eq!(announced, Some(t1.id));
}

#[tokio::test]
async fn turns_end_in_review_idle_or_needs_you_by_how_they_finished() {
    let w = world();
    let s = w.session(Default::default()).await;
    assert_eq!(s.work_state, WorkState::Idle);

    // A user's turn that finished: its result waits for review, with a summary.
    w.turn(
        &s.id,
        false,
        vec![file_change(), reply("Done.\nDetails")],
        TurnStatus::Completed,
    )
    .await;
    let r = w.until(&s.id, WorkState::Review).await;
    assert_eq!(r.work_reason, WorkReason::ResultReady);
    for _ in 0..50 {
        if w.m.get_session(&s.id).unwrap().result.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let result = w.m.get_session(&s.id).unwrap().result.unwrap();
    assert_eq!(
        (
            result.outcome_line.as_str(),
            result.files,
            result.added,
            result.deleted
        ),
        ("Done.", 1, 2, 1)
    );
    assert_eq!(
        w.m.work_result(&s.id, None).await.unwrap().file_stats.len(),
        1
    );

    // Interrupted by the user: idle, not finished, and no attention (bug 2).
    w.turn(&s.id, false, vec![], TurnStatus::Interrupted).await;
    let idle = w.until(&s.id, WorkState::Idle).await;
    assert_eq!(idle.attention, None);
    assert_eq!(idle.iteration, 1);

    // Failed: needs the user, with the first line of the error.
    w.turn(&s.id, false, vec![], TurnStatus::Failed).await;
    let failed = w.until(&s.id, WorkState::NeedsYou).await;
    assert_eq!(
        failed.work_reason,
        WorkReason::Failed {
            message: "overloaded".into()
        }
    );
    // "Review what's there": the last turn becomes the result, ready.
    let there = w.m.work_result_from_last_turn(&s.id).await.unwrap();
    assert_eq!((there.work_state, there.blocker), (WorkState::Review, None));
    // Each turn carries its iteration: 0 for the first, 1 for the
    // interrupted one after its review, still 1 for the failed one (no
    // review in between).
    let iterations: Vec<Option<u32>> =
        w.m.history(&s.id, 0, 1000)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e.event {
                Event::TurnStarted { turn, .. } => Some(turn.iteration),
                _ => None,
            })
            .collect();
    assert_eq!(iterations, vec![Some(0), Some(1), Some(1)]);

    // An ACP agent that hit its token limit stopped without finishing.
    w.m.send(&s.id, Input::default()).await.unwrap();
    w.play(&s.id, vec![], TurnStatus::Completed, Some("max_tokens"))
        .await;
    for _ in 0..50 {
        if matches!(
            w.m.get_session(&s.id).unwrap().work_reason,
            WorkReason::AgentStopped { .. }
        ) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        w.m.get_session(&s.id).unwrap().work_reason,
        WorkReason::AgentStopped {
            stop_reason: "max_tokens".into()
        }
    );
    w.m.work_dismiss(&s.id).unwrap();
    w.until(&s.id, WorkState::Idle).await;

    // From Aura (a PR follow-up, say): news only when it changed something.
    w.turn(
        &s.id,
        true,
        vec![reply("Nothing to do.")],
        TurnStatus::Completed,
    )
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(w.m.get_session(&s.id).unwrap().work_state, WorkState::Idle);
    w.turn(&s.id, true, vec![file_change()], TurnStatus::Completed)
        .await;
    w.until(&s.id, WorkState::Review).await;
}

#[tokio::test]
async fn an_orchestrator_works_until_its_workers_settle_and_a_workers_question_rolls_up() {
    let w = world();
    let o = w
        .session(CreateSessionOpts {
            orchestrator: true,
            ..Default::default()
        })
        .await;
    let worker = w
        .session(CreateSessionOpts {
            orchestrator_id: Some(o.id.clone()),
            ..Default::default()
        })
        .await;

    // The worker runs; the orchestrator ends the turn that dispatched it.
    w.turn(&worker.id, false, vec![], TurnStatus::Running).await;
    w.turn(
        &o.id,
        false,
        vec![reply("Dispatched.")],
        TurnStatus::Completed,
    )
    .await;
    w.until_with(&o.id, |s| {
        s.work_reason == WorkReason::WorkersRunning { count: 1 }
    })
    .await;

    // The worker asks the user: the orchestrator needs them, by the worker's name.
    w.emit(
        &worker.id,
        Event::UserInputRequested {
            session_id: worker.id.clone(),
            request: UserInputRequest {
                id: "q".into(),
                session_id: worker.id.clone(),
                turn_id: None,
                item_id: None,
                questions: vec![],
                created_at: now(),
            },
        },
    );
    let needs = w.until(&o.id, WorkState::NeedsYou).await;
    assert!(matches!(
        needs.work_reason,
        WorkReason::WorkerNeedsYou { count: 1, .. }
    ));
    w.m.respond_input(
        &worker.id,
        UserInputResponse {
            request_id: "q".into(),
            answers: Default::default(),
            declined: false,
        },
    )
    .await
    .unwrap();

    // The worker finishes; its report goes to the orchestrator, whose report
    // turn ends with everything settled: now it is ready.
    w.emit(
        &worker.id,
        Event::TurnCompleted {
            session_id: worker.id.clone(),
            turn: Turn {
                id: "wt".into(),
                session_id: worker.id.clone(),
                status: TurnStatus::Completed,
                started_at: now(),
                ended_at: Some(now()),
                usage: None,
                error: None,
                stop_reason: None,
                iteration: None,
            },
        },
    );
    w.until(&o.id, WorkState::Working).await;
    // Two reports (the question, then the finish): the first report turn
    // ends with the second on its way, so it is not ready yet.
    w.play(&o.id, vec![reply("Noted.")], TurnStatus::Completed, None)
        .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        w.m.get_session(&o.id).unwrap().work_state,
        WorkState::Working
    );
    w.play(&o.id, vec![reply("All done.")], TurnStatus::Completed, None)
        .await;
    w.until(&o.id, WorkState::Review).await;
    // The worker's own result stays inside its leader.
    assert_eq!(
        w.m.get_session(&worker.id).unwrap().work_state,
        WorkState::Review
    );
}

#[tokio::test]
async fn steering_reserves_no_turn_and_a_deferred_review_comes_once_the_tree_settles() {
    let w = world();
    let o = w
        .session(CreateSessionOpts {
            orchestrator: true,
            ..Default::default()
        })
        .await;
    // A message steered into the running turn starts no turn of its own: once
    // that turn ends, nothing is in flight and the result is ready.
    w.turn(&o.id, false, vec![], TurnStatus::Running).await;
    w.until_with(&o.id, |s| s.status == SessionStatus::Running)
        .await;
    w.m.send(
        &o.id,
        Input {
            text: "also this".into(),
            steer: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let running = w.sinks.lock().get(&o.id).cloned().unwrap();
    let turn_id = {
        // The test's turn: the one it started above.
        let ev = w.m.history(&o.id, 0, 1000).unwrap();
        ev.iter()
            .rev()
            .find_map(|e| match &e.event {
                Event::TurnStarted { turn, .. } => Some(turn.id.clone()),
                _ => None,
            })
            .unwrap()
    };
    running
        .send(Event::TurnCompleted {
            session_id: o.id.clone(),
            turn: Turn {
                id: turn_id,
                session_id: o.id.clone(),
                status: TurnStatus::Completed,
                started_at: now(),
                ended_at: Some(now()),
                usage: None,
                error: None,
                stop_reason: None,
                iteration: None,
            },
        })
        .unwrap();
    w.until(&o.id, WorkState::Review).await;

    // Its next turn ends while a worker runs: the review waits, and comes
    // when the tree settles, here by archiving the worker (no report turn).
    let worker = w
        .session(CreateSessionOpts {
            orchestrator_id: Some(o.id.clone()),
            ..Default::default()
        })
        .await;
    w.turn(&worker.id, false, vec![], TurnStatus::Running).await;
    w.turn(
        &o.id,
        false,
        vec![reply("Dispatched.")],
        TurnStatus::Completed,
    )
    .await;
    w.until_with(&o.id, |s| {
        s.work_reason == WorkReason::WorkersRunning { count: 1 }
    })
    .await;
    w.m.set_archived(&worker.id, true).await.unwrap();
    w.until(&o.id, WorkState::Review).await;
}

#[tokio::test]
async fn accept_and_merge_close_the_loop_and_viewing_changes_nothing() {
    let w = world();
    let s = w.session(Default::default()).await;
    // Its agent opened the PR: `gh pr create` printed its URL.
    let opened = Item::new("x", None, ItemKind::CommandExec)
        .with_data(serde_json::json!({
            "command": "bash -lc 'gh pr create --fill'",
            "output": "https://github.com/o/r/pull/7\n",
            "exit_code": 0
        }))
        .completed();
    w.turn(
        &s.id,
        false,
        vec![opened, reply("Ready.")],
        TurnStatus::Completed,
    )
    .await;
    w.until(&s.id, WorkState::Review).await;

    // Opening it is not reviewing it.
    let seen = w.m.mark_seen(&s.id).unwrap();
    assert_eq!(seen.work_state, WorkState::Review);
    assert!(seen.seen_at.is_some());
    // Marking it unread again is only the marker, too.
    let unread = w.m.mark_unread(&s.id).unwrap();
    assert_eq!(
        (unread.attention, unread.work_state),
        (Some(Attention::Done), WorkState::Review)
    );

    // Accept, undo, accept again.
    w.proven(&s.id).await;
    assert_eq!(
        w.m.work_accept(&s.id, false, vec![], vec![])
            .await
            .unwrap()
            .work_state,
        WorkState::Done
    );
    assert_eq!(
        w.m.work_unaccept(&s.id).await.unwrap().work_state,
        WorkState::Review
    );
    let err = w.m.work_bring_back(&s.id).unwrap_err();
    assert_eq!(err.downcast_ref::<WorkError>().unwrap().code, "not_later");

    // A merged PR an agent only added (not its branch, not opened by it)
    // accepts nothing.
    let other = w.session(Default::default()).await;
    w.turn(
        &other.id,
        false,
        vec![reply("Ready.")],
        TurnStatus::Completed,
    )
    .await;
    w.until(&other.id, WorkState::Review).await;
    w.m.report_pr(
        &other.id,
        pr(PrState::Merged, ChecksState::Passing),
        "pr-status",
    )
    .await
    .unwrap();
    assert_eq!(w.m.get_session(&other.id).unwrap().acceptance, None);
    // Nor one whose own `gh pr create` printed another PR (#77, not #7):
    // the identity is matched exactly, never as a substring.
    let near = w.session(Default::default()).await;
    let opened_77 = Item::new("x", None, ItemKind::CommandExec)
        .with_data(serde_json::json!({
            "command": "gh pr create --fill",
            "output": "https://github.com/o/r/pull/77\n",
            "exit_code": 0
        }))
        .completed();
    w.turn(&near.id, false, vec![opened_77], TurnStatus::Completed)
        .await;
    w.until(&near.id, WorkState::Review).await;
    w.m.report_pr(
        &near.id,
        pr(PrState::Merged, ChecksState::Passing),
        "pr-status",
    )
    .await
    .unwrap();
    assert_eq!(w.m.get_session(&near.id).unwrap().acceptance, None);

    // A merge of a never-accepted result counts as Accept, and is news.
    let mut rx = w.m.subscribe();
    w.m.report_pr(&s.id, pr(PrState::Open, ChecksState::Pending), "pr-status")
        .await
        .unwrap();
    // A merge reported with an older check than the fact kept is stale:
    // it accepts nothing, however much the PR is the session's own.
    let mut late = pr(PrState::Merged, ChecksState::Passing);
    late.checked_at = now() - chrono::Duration::hours(1);
    w.m.report_pr(&s.id, late, "pr-status").await.unwrap();
    assert_eq!(w.m.get_session(&s.id).unwrap().acceptance, None);
    assert!(w.m.session_verified_merges(&s.id).is_empty());
    assert_eq!(
        w.m.get_session(&s.id).unwrap().work_state,
        WorkState::Review
    );
    w.m.report_pr(
        &s.id,
        pr(PrState::Merged, ChecksState::Passing),
        "pr-status",
    )
    .await
    .unwrap();
    let done = w.m.get_session(&s.id).unwrap();
    assert_eq!(done.work_state, WorkState::Done);
    assert_eq!(w.m.session_verified_merges(&s.id).len(), 1);
    assert_eq!(done.acceptance.unwrap().by, AcceptedBy::Merge);
    assert!(matches!(done.work_reason, WorkReason::Merged { .. }));
    let mut merged = None;
    while let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
        if let Event::WorkChanged {
            to: WorkState::Done,
            notify,
            ..
        } = ev
        {
            merged = Some(notify);
        }
    }
    assert_eq!(merged, Some(true));
    // An older report than the one kept is ignored.
    let mut stale = pr(PrState::Open, ChecksState::Failing);
    stale.checked_at = now() - chrono::Duration::hours(1);
    w.m.report_pr(&s.id, stale, "pr-status").await.unwrap();
    assert_eq!(w.m.get_session(&s.id).unwrap().work_state, WorkState::Done);
    // The recap has it, once, and the other two still ready.
    let recap =
        w.m.work_recap(now() - chrono::Duration::minutes(5))
            .unwrap();
    assert_eq!((recap.done, recap.merged, recap.review), (1, 1, 2));
}

#[tokio::test]
async fn accept_refuses_what_is_open_and_its_undo_survives_a_restart() {
    let w = world();
    let code = |e: anyhow::Error| e.downcast_ref::<WorkError>().unwrap().code;

    // An open approval blocks Accept, also while the session is parked.
    let asking = w.session(Default::default()).await;
    let t = w.turn(&asking.id, false, vec![], TurnStatus::Running).await;
    w.emit(
        &asking.id,
        Event::ApprovalRequested {
            session_id: asking.id.clone(),
            approval: Approval {
                id: "ap".into(),
                session_id: asking.id.clone(),
                turn_id: Some(t.id),
                item_id: None,
                kind: ApprovalKind::Command,
                title: "ls".into(),
                description: None,
                payload: serde_json::json!({}),
                options: vec![ApprovalOption::Accept],
                created_at: now(),
            },
        },
    );
    w.until(&asking.id, WorkState::NeedsYou).await;
    assert_eq!(
        w.m.work_later(&asking.id, None).unwrap().work_state,
        WorkState::Later
    );
    assert_eq!(
        code(
            w.m.work_accept(&asking.id, true, vec![], vec![])
                .await
                .unwrap_err()
        ),
        "pending_open"
    );

    // A pull request that needs the user: Accept only with force.
    let s = w.session(Default::default()).await;
    w.turn(&s.id, false, vec![reply("Ready.")], TurnStatus::Completed)
        .await;
    w.until(&s.id, WorkState::Review).await;
    let since = w.m.get_session(&s.id).unwrap().review.unwrap().since;
    let mut ready = pr(PrState::Open, ChecksState::Passing);
    ready.review = ReviewState::Approved;
    w.m.report_pr(&s.id, ready, "pr-status").await.unwrap();
    assert!(matches!(
        w.m.get_session(&s.id).unwrap().work_reason,
        WorkReason::PrReadyToMerge { .. }
    ));
    w.proven(&s.id).await;
    assert_eq!(
        code(
            w.m.work_accept(&s.id, false, vec![], vec![])
                .await
                .unwrap_err()
        ),
        "needs_force"
    );
    let accepted = w.m.work_accept(&s.id, true, vec![], vec![]).await.unwrap();
    assert_eq!(
        accepted.acceptance.unwrap().previous_review.unwrap().since,
        since
    );

    // Undo never puts an older result over a newer one: here a turn from
    // Aura changed something after the Accept.
    let other = w.session(Default::default()).await;
    w.turn(
        &other.id,
        false,
        vec![reply("Ready.")],
        TurnStatus::Completed,
    )
    .await;
    w.until(&other.id, WorkState::Review).await;
    w.proven(&other.id).await;
    w.m.work_accept(&other.id, false, vec![], vec![])
        .await
        .unwrap();
    w.turn(&other.id, true, vec![file_change()], TurnStatus::Completed)
        .await;
    let newer = w.until_with(&other.id, |s| s.review.is_some()).await.review;
    assert_eq!(
        code(w.m.work_unaccept(&other.id).await.unwrap_err()),
        "stale"
    );
    assert_eq!(w.m.get_session(&other.id).unwrap().review, newer);

    // Undo works the same after a restart: the review comes back as it was.
    let again = world_with(w.store.clone());
    again.m.restore().unwrap();
    let back = again.m.work_unaccept(&s.id).await.unwrap();
    assert_eq!(back.review.unwrap().since, since);
    assert_eq!(back.acceptance, None);
}

#[tokio::test]
async fn accept_waits_for_the_results_proof() {
    let w = world();
    let s = w.session(Default::default()).await;
    w.turn(&s.id, false, vec![reply("Ready.")], TurnStatus::Completed)
        .await;
    let ready = w.proven(&s.id).await;
    let turn_id = ready.review.unwrap().turn_id;
    // Without the result's Proof (still being worked out, or lost), Accept
    // waits: the UI tries again.
    w.store
        .delete_feature_record(&format!("work_turns:{}", s.id), &turn_id)
        .unwrap();
    let err =
        w.m.work_accept(&s.id, false, vec![], vec![])
            .await
            .unwrap_err();
    assert_eq!(
        err.downcast_ref::<WorkError>().unwrap().code,
        "proof_pending"
    );
    assert_eq!(
        w.m.get_session(&s.id).unwrap().work_state,
        WorkState::Review
    );
    // Worked out again for the same turn, Accept goes through.
    w.m.work_result_from_last_turn(&s.id).await.unwrap();
    let mut proven = false;
    for _ in 0..100 {
        if w.m
            .work_result(&s.id, None)
            .await
            .is_ok_and(|r| r.proof.is_some())
        {
            proven = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(proven);
    let done = w.m.work_accept(&s.id, false, vec![], vec![]).await.unwrap();
    assert_eq!(done.work_state, WorkState::Done);
}

#[tokio::test]
async fn later_returns_on_time_and_wakes_early_only_to_need_you() {
    let w = world();
    let s = w.session(Default::default()).await;
    w.turn(&s.id, false, vec![reply("Ready.")], TurnStatus::Completed)
        .await;
    w.until(&s.id, WorkState::Review).await;

    let past =
        w.m.work_later(&s.id, Some(now() - chrono::Duration::minutes(1)));
    assert_eq!(
        past.unwrap_err().downcast_ref::<WorkError>().unwrap().code,
        "in_past"
    );
    let until = now() + chrono::Duration::minutes(1);
    assert_eq!(
        w.m.work_later(&s.id, Some(until)).unwrap().work_state,
        WorkState::Later
    );
    // Not yet; then the timer brings it back to where it was, with a notification.
    w.m.work_tick(now()).await;
    assert_eq!(w.m.get_session(&s.id).unwrap().work_state, WorkState::Later);
    let mut rx = w.m.subscribe();
    w.m.work_tick(until + chrono::Duration::seconds(1)).await;
    assert_eq!(
        w.m.get_session(&s.id).unwrap().work_state,
        WorkState::Review
    );
    let back = loop {
        match tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
            Ok(Ok(Event::WorkChanged {
                from: WorkState::Later,
                notify,
                ..
            })) => break notify,
            Ok(Ok(_)) => continue,
            _ => panic!("no WorkChanged out of Later"),
        }
    };
    assert!(back);

    // Parked until brought back: a new approval wakes it early.
    w.m.work_later(&s.id, None).unwrap();
    w.m.send(&s.id, Input::default()).await.unwrap();
    // A user message unparks it anyway; park it again mid-turn.
    let t = w.play(&s.id, vec![], TurnStatus::Running, None).await;
    w.until(&s.id, WorkState::Working).await;
    w.m.work_later(&s.id, None).unwrap();
    w.emit(
        &s.id,
        Event::ApprovalRequested {
            session_id: s.id.clone(),
            approval: Approval {
                id: "ap".into(),
                session_id: s.id.clone(),
                turn_id: Some(t.id),
                item_id: None,
                kind: ApprovalKind::Command,
                title: "rm -rf build".into(),
                description: None,
                payload: serde_json::json!({}),
                options: vec![ApprovalOption::Accept],
                created_at: now(),
            },
        },
    );
    let woke = w.until(&s.id, WorkState::NeedsYou).await;
    assert_eq!(woke.later, None);
    assert_eq!(
        woke.work_reason,
        WorkReason::Approval {
            title: "rm -rf build".into()
        }
    );
    let err =
        w.m.work_accept(&s.id, true, vec![], vec![])
            .await
            .unwrap_err();
    assert_eq!(
        err.downcast_ref::<WorkError>().unwrap().code,
        "pending_open"
    );
}

#[tokio::test]
async fn work_states_survive_a_restart_and_an_open_approval_becomes_a_blocker() {
    let store = Arc::new(MemoryStore::default());
    let w = world_with(store.clone());
    let ready = w.session(Default::default()).await;
    w.turn(
        &ready.id,
        false,
        vec![reply("Ready.")],
        TurnStatus::Completed,
    )
    .await;
    w.until(&ready.id, WorkState::Review).await;
    let asking = w.session(Default::default()).await;
    let t = w.turn(&asking.id, false, vec![], TurnStatus::Running).await;
    w.emit(
        &asking.id,
        Event::ApprovalRequested {
            session_id: asking.id.clone(),
            approval: Approval {
                id: "ap".into(),
                session_id: asking.id.clone(),
                turn_id: Some(t.id),
                item_id: None,
                kind: ApprovalKind::Command,
                title: "ls".into(),
                description: None,
                payload: serde_json::json!({}),
                options: vec![ApprovalOption::Accept],
                created_at: now(),
            },
        },
    );
    w.until(&asking.id, WorkState::NeedsYou).await;

    let again = world_with(w.store.clone());
    again.m.restore().unwrap();
    let r = again.m.get_session(&ready.id).unwrap();
    assert_eq!(
        (r.work_state, r.review.is_some()),
        (WorkState::Review, true)
    );
    let a = again.m.get_session(&asking.id).unwrap();
    assert_eq!(
        (a.work_state, a.work_reason),
        (WorkState::NeedsYou, WorkReason::StoppedOnRestart)
    );
    drop(store);
}
