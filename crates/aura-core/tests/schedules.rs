//! The scheduler with a fake agent and a clock the tests move.

use aura_core::*;
use chrono::{DateTime, Duration, Utc};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::broadcast;

/// Prompts the fake agent got, by session.
type Prompts = Arc<Mutex<Vec<(String, String)>>>;
/// Sessions whose fake agent process was stopped.
type Stops = Arc<Mutex<Vec<String>>>;
/// Sessions whose fake agent was started, with the sink of each start.
type Starts = Arc<Mutex<Vec<(String, EventSink)>>>;

/// A stop that waits: the next agent stopped says so on `entered`, waits
/// for `release`, and then exits, as a process that takes its time.
#[derive(Default)]
struct Hold {
    armed: Mutex<bool>,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

struct Agent {
    sink: EventSink,
    session: String,
    prompts: Prompts,
    stops: Stops,
    hold: Arc<Hold>,
}

#[async_trait::async_trait]
impl Driver for Agent {
    async fn send(&self, input: Input) -> anyhow::Result<()> {
        self.prompts
            .lock()
            .push((self.session.clone(), input.text.clone()));
        let turn = Turn {
            id: new_id(),
            session_id: self.session.clone(),
            status: TurnStatus::Running,
            started_at: now(),
            ended_at: None,
            usage: None,
            error: None,
            stop_reason: None,
            iteration: None,
        };
        let _ = self.sink.send(Event::TurnStarted {
            session_id: self.session.clone(),
            turn: turn.clone(),
        });
        // A prompt with "ask" asks the user a question and waits.
        if input.text.contains("ask") {
            let _ = self.sink.send(Event::UserInputRequested {
                session_id: self.session.clone(),
                request: UserInputRequest {
                    id: new_id(),
                    session_id: self.session.clone(),
                    turn_id: Some(turn.id.clone()),
                    item_id: None,
                    questions: vec![],
                    created_at: now(),
                },
            });
        }
        // A prompt with "quick" finishes at once, as an orchestrator's turn
        // on a worker report does; others keep working.
        if input.text.contains("quick") || input.text.contains("Worker report") {
            let _ = self.sink.send(Event::TurnCompleted {
                session_id: self.session.clone(),
                turn: Turn {
                    status: TurnStatus::Completed,
                    ended_at: Some(now()),
                    ..turn
                },
            });
        }
        Ok(())
    }
    async fn interrupt(&self) -> anyhow::Result<()> {
        Ok(())
    }
    async fn respond_approval(&self, _: &str, _: ApprovalDecision) -> anyhow::Result<()> {
        Ok(())
    }
    async fn respond_input(&self, _: UserInputResponse) -> anyhow::Result<()> {
        Ok(())
    }
    async fn set(&self, _: Setting) -> anyhow::Result<()> {
        Ok(())
    }
    async fn stop(&self) -> anyhow::Result<()> {
        self.stops.lock().push(self.session.clone());
        let held = std::mem::take(&mut *self.hold.armed.lock());
        if held {
            let released = self.hold.release.notified();
            self.hold.entered.notify_one();
            released.await;
            let _ = self.sink.send(Event::ProcessExited {
                session_id: self.session.clone(),
                exit_code: Some(0),
                message: None,
            });
        }
        Ok(())
    }
}

struct Fake {
    prompts: Prompts,
    stops: Stops,
    starts: Starts,
    hold: Arc<Hold>,
}

#[async_trait::async_trait]
impl Provider for Fake {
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
        // A session titled "Broken …" cannot start its agent, as when aurad is out of files.
        if session.title.starts_with("Broken") {
            anyhow::bail!("spawn /bin/claude: Too many open files (os error 24)");
        }
        self.starts.lock().push((session.id.clone(), sink.clone()));
        Ok(Box::new(Agent {
            sink,
            session: session.id.clone(),
            prompts: self.prompts.clone(),
            stops: self.stops.clone(),
            hold: self.hold.clone(),
        }))
    }
    fn terminal_command(&self, _: &Session) -> Vec<String> {
        vec![]
    }
}

/// Worktrees in a folder of the test's, without git.
struct Trees(std::path::PathBuf);

impl WorktreeBackend for Trees {
    fn create(&self, cwd: &str, opts: &WorktreeOpts) -> anyhow::Result<WorktreeInfo> {
        let path = self.0.join(opts.branch.replace('/', "-"));
        std::fs::create_dir_all(&path)?;
        Ok(WorktreeInfo {
            repo_root: cwd.into(),
            path: path.to_string_lossy().into_owned(),
            branch: opts.branch.clone(),
            base_ref: None,
        })
    }
    fn remove(&self, _: &WorktreeInfo) -> anyhow::Result<()> {
        Ok(())
    }
}

struct World {
    m: Manager,
    store: Arc<MemoryStore>,
    svc: Arc<ScheduleService>,
    clock: Arc<Mutex<DateTime<Utc>>>,
    prompts: Prompts,
    stops: Stops,
    starts: Starts,
    hold: Arc<Hold>,
    events: broadcast::Receiver<Value>,
    dir: tempfile::TempDir,
}

impl World {
    fn new() -> Self {
        Self::on(Arc::new(MemoryStore::default()))
    }

    /// A daemon on `store`, as after a restart.
    fn on(store: Arc<MemoryStore>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let prompts: Prompts = Default::default();
        let stops: Stops = Default::default();
        let starts: Starts = Default::default();
        let hold: Arc<Hold> = Default::default();
        let m = Manager::new(
            store.clone(),
            vec![Arc::new(Fake {
                prompts: prompts.clone(),
                stops: stops.clone(),
                starts: starts.clone(),
                hold: hold.clone(),
            })],
            Some(Arc::new(Trees(dir.path().join("trees")))),
        );
        m.restore().unwrap();
        let clock = Arc::new(Mutex::new(
            "2026-11-18T08:00:30Z".parse::<DateTime<Utc>>().unwrap(),
        ));
        let (tx, events) = broadcast::channel(64);
        let c = clock.clone();
        let svc =
            ScheduleService::with_clock(m.clone(), store.clone(), tx, Arc::new(move || *c.lock()));
        Self {
            m,
            store,
            svc,
            clock,
            prompts,
            stops,
            starts,
            hold,
            events,
            dir,
        }
    }

    fn cwd(&self) -> String {
        self.dir.path().to_string_lossy().into_owned()
    }

    fn now(&self) -> DateTime<Utc> {
        *self.clock.lock()
    }

    fn advance(&self, d: Duration) {
        *self.clock.lock() += d;
    }

    /// Move the clock to the task's next run.
    fn to_next_run(&self, id: &str) {
        let next = self.svc.get(id).unwrap().next_run.unwrap();
        *self.clock.lock() = next;
    }

    fn input(&self, prompt: &str, schedule: Schedule) -> ScheduledTaskInput {
        ScheduledTaskInput {
            name: Some("Nightly check".into()),
            prompt: Some(prompt.into()),
            agent: Some("claude".into()),
            cwd: Some(self.cwd()),
            schedule: Some(schedule),
            ..Default::default()
        }
    }

    fn task(&self, prompt: &str, schedule: Schedule) -> ScheduledTask {
        self.svc
            .create(self.input(prompt, schedule), &Editor::User)
            .unwrap()
    }

    fn changes(&mut self) -> Vec<Value> {
        let mut out = vec![];
        while let Ok(v) = self.events.try_recv() {
            out.push(v);
        }
        out
    }
}

fn every_hour() -> Schedule {
    Schedule::Hours { every: 1 }
}

async fn settle() {
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
}

#[tokio::test]
async fn a_task_starts_a_normal_session_with_its_prompt_when_its_time_comes() {
    let mut w = World::new();
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                model: Some("opus".into()),
                effort: Some("high".into()),
                group: Some("Chores".into()),
                permission_mode: Some("acceptEdits".into()),
                ..w.input("quick: check the build", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    // The hour counts from the minute it was set.
    assert_eq!(
        t.next_run.unwrap(),
        "2026-11-18T09:00:00Z".parse::<DateTime<Utc>>().unwrap()
    );
    assert_eq!(
        w.changes(),
        [json!({ "method": "schedules.changed", "params": { "id": t.id } })]
    );

    // Not yet.
    w.advance(Duration::minutes(30));
    assert!(w.svc.tick().await.unwrap().is_empty());

    w.to_next_run(&t.id);
    let runs = w.svc.tick().await.unwrap();
    assert_eq!(runs.len(), 1);
    let run = &runs[0];
    assert_eq!(run.result, RunResult::Started);
    assert_eq!(run.trigger, RunTrigger::Schedule);
    assert_eq!(run.slot, t.next_run);
    let s = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert!(s.title.starts_with("Nightly check · "), "{}", s.title);
    assert_eq!(run.session_title.as_deref(), Some(s.title.as_str()));
    assert_eq!(s.cwd, w.cwd());
    assert_eq!(s.group.as_deref(), Some("Chores"));
    assert_eq!(s.model.as_deref(), Some("opus"));
    assert_eq!(s.effort.as_deref(), Some("high"));
    assert_eq!(s.permission_mode.as_deref(), Some("acceptEdits"));
    assert!(
        !s.orchestrator && s.orchestrator_id.is_none(),
        "a normal session"
    );
    assert_eq!(s.scheduled_task_id.as_deref(), Some(t.id.as_str()));
    assert_eq!(s.scheduled_task_name.as_deref(), Some("Nightly check"));
    assert_eq!(
        w.prompts.lock().clone(),
        [(s.id.clone(), "quick: check the build".to_string())]
    );

    let t = w.svc.get(&t.id).unwrap();
    assert_eq!(t.last_run.as_ref(), Some(run));
    assert_eq!(
        t.next_run.unwrap(),
        "2026-11-18T10:00:00Z".parse::<DateTime<Utc>>().unwrap()
    );
    assert_eq!(w.svc.runs(&t.id, 10).unwrap(), std::slice::from_ref(run));
    assert!(!w.changes().is_empty(), "the run is announced");
    // Nothing more is due at the same moment.
    assert!(w.svc.tick().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_run_is_skipped_while_the_previous_one_still_works_unless_overlap_is_allowed() {
    let w = World::new();
    let t = w.task("a long job", Schedule::Minutes { every: 10 });
    w.to_next_run(&t.id);
    let first = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(first.result, RunResult::Started);
    settle().await;
    let busy = first.session_id.clone().unwrap();
    assert_eq!(
        w.m.get_session(&busy).unwrap().status,
        SessionStatus::Running
    );

    w.to_next_run(&t.id);
    let second = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(second.result, RunResult::Skipped);
    assert!(
        second.message.as_deref().unwrap().contains("still working"),
        "{second:?}"
    );
    assert_eq!(
        second.session_id.as_deref(),
        Some(busy.as_str()),
        "links the busy one"
    );
    assert_eq!(w.m.list_sessions().len(), 1);
    // Run now holds to the same rule.
    let manual = w.svc.run_now(&t.id).await.unwrap();
    assert_eq!(manual.result, RunResult::Skipped);
    assert_eq!(manual.trigger, RunTrigger::Manual);

    w.svc
        .update(
            &t.id,
            ScheduledTaskInput {
                allow_overlap: Some(true),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    w.to_next_run(&t.id);
    let third = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(third.result, RunResult::Started);
    assert_ne!(third.session_id.as_deref(), Some(busy.as_str()));
    assert_eq!(w.m.list_sessions().len(), 2);
    let results: Vec<RunResult> = w
        .svc
        .runs(&t.id, 10)
        .unwrap()
        .iter()
        .map(|r| r.result)
        .collect();
    assert_eq!(
        results,
        [
            RunResult::Started,
            RunResult::Skipped,
            RunResult::Skipped,
            RunResult::Started
        ]
    );
}

#[tokio::test]
async fn a_finished_previous_run_does_not_hold_up_the_next() {
    let w = World::new();
    let t = w.task("quick look", Schedule::Minutes { every: 5 });
    w.to_next_run(&t.id);
    let first = w.svc.tick().await.unwrap().remove(0);
    settle().await;
    assert_eq!(
        w.m.get_session(first.session_id.as_deref().unwrap())
            .unwrap()
            .status,
        SessionStatus::Idle
    );
    w.to_next_run(&t.id);
    assert_eq!(
        w.svc.tick().await.unwrap().remove(0).result,
        RunResult::Started
    );
    // A deleted session does not hold it up either.
    let ids: Vec<String> = w.m.list_sessions().into_iter().map(|s| s.id).collect();
    for id in ids {
        w.m.delete(&id, false).await.unwrap();
    }
    assert_eq!(
        w.svc.run_now(&t.id).await.unwrap().result,
        RunResult::Started
    );
}

#[tokio::test]
async fn runs_missed_while_aura_was_down_run_once_without_piling_up() {
    let store = Arc::new(MemoryStore::default());
    // The first daemon's folder stays; the daemon itself is gone.
    let before = World::on(store.clone());
    let t = before.task("quick: summarise", every_hour());
    let (id, started) = (t.id.clone(), before.now());
    before.svc.shutdown();
    // Aura comes back five and a half hours later.
    let w = World::on(store);
    *w.clock.lock() = started + Duration::minutes(5 * 60 + 30);
    let t = w.svc.get(&id).unwrap();
    assert!(t.next_run.unwrap() < w.now(), "kept across the restart");
    let runs = w.svc.tick().await.unwrap();
    assert_eq!(runs.len(), 1, "once, not five times");
    let run = &runs[0];
    assert_eq!(run.result, RunResult::Started);
    assert_eq!(run.trigger, RunTrigger::CatchUp);
    assert_eq!(
        run.slot.unwrap(),
        "2026-11-18T13:00:00Z".parse::<DateTime<Utc>>().unwrap(),
        "for the latest time that came due"
    );
    assert!(
        run.message
            .as_deref()
            .unwrap()
            .starts_with("5 runs went by"),
        "{run:?}"
    );
    assert_eq!(w.prompts.lock().len(), 1);
    assert_eq!(
        w.svc.get(&id).unwrap().next_run.unwrap(),
        "2026-11-18T14:00:00Z".parse::<DateTime<Utc>>().unwrap()
    );
    assert!(w.svc.tick().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_task_set_to_skip_missed_runs_records_the_skip_and_waits_for_its_next_time() {
    let w = World::new();
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                missed: Some(MissedRuns::Skip),
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    // The computer slept from before 09:00 to 11:20.
    w.advance(Duration::minutes(200));
    let run = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(run.result, RunResult::Skipped);
    assert_eq!(run.trigger, RunTrigger::CatchUp);
    assert!(
        run.message
            .as_deref()
            .unwrap()
            .starts_with("3 runs went by"),
        "{run:?}"
    );
    assert!(w.m.list_sessions().is_empty());
    assert_eq!(
        w.svc.get(&t.id).unwrap().next_run.unwrap(),
        "2026-11-18T12:00:00Z".parse::<DateTime<Utc>>().unwrap()
    );
    // On time again: it runs.
    w.to_next_run(&t.id);
    assert_eq!(
        w.svc.tick().await.unwrap().remove(0).result,
        RunResult::Started
    );
}

#[tokio::test]
async fn a_disabled_task_does_not_run_and_owes_nothing_when_enabled_again() {
    let w = World::new();
    let t = w.task("quick", every_hour());
    let off = w.svc.set_enabled(&t.id, false, &Editor::User).unwrap();
    assert_eq!(off.next_run, None);
    w.advance(Duration::hours(5));
    assert!(w.svc.tick().await.unwrap().is_empty());
    let on = w.svc.set_enabled(&t.id, true, &Editor::User).unwrap();
    assert!(on.next_run.unwrap() > w.now());
    assert!(
        w.svc.tick().await.unwrap().is_empty(),
        "no catch-up for the time it was off"
    );
    // Run now works on a disabled task too.
    w.svc.set_enabled(&t.id, false, &Editor::User).unwrap();
    assert_eq!(
        w.svc.run_now(&t.id).await.unwrap().result,
        RunResult::Started
    );
}

#[tokio::test]
async fn run_now_leaves_the_schedule_alone_and_a_failed_start_is_recorded() {
    let w = World::new();
    let t = w.task(
        "quick",
        Schedule::Days {
            every: 1,
            at: "23:00".parse().unwrap(),
        },
    );
    let run = w.svc.run_now(&t.id).await.unwrap();
    assert_eq!(run.result, RunResult::Started);
    assert_eq!(run.trigger, RunTrigger::Manual);
    assert_eq!(run.slot, None);
    assert_eq!(w.svc.get(&t.id).unwrap().next_run, t.next_run);

    // The folder went away: the run fails, with the reason.
    let gone = w.dir.path().join("gone");
    std::fs::create_dir(&gone).unwrap();
    let t2 = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: Some(gone.to_string_lossy().into_owned()),
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    std::fs::remove_dir(&gone).unwrap();
    let failed = w.svc.run_now(&t2.id).await.unwrap();
    assert_eq!(failed.result, RunResult::Failed);
    assert!(
        failed
            .message
            .as_deref()
            .unwrap()
            .contains("does not exist"),
        "{failed:?}"
    );
    assert_eq!(failed.session_id, None);
    assert_eq!(w.svc.get(&t2.id).unwrap().last_run, Some(failed));
}

#[tokio::test]
async fn each_run_can_work_in_a_worktree_of_its_own() {
    let w = World::new();
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                worktree: Some(true),
                allow_overlap: Some(true),
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    let a = w.svc.run_now(&t.id).await.unwrap();
    w.advance(Duration::seconds(1));
    let b = w.svc.run_now(&t.id).await.unwrap();
    let branch = |r: &ScheduledRun| {
        w.m.get_session(r.session_id.as_deref().unwrap())
            .unwrap()
            .worktree
            .unwrap()
            .branch
    };
    assert!(
        branch(&a).starts_with("scheduled/nightly-check-"),
        "{}",
        branch(&a)
    );
    assert_ne!(branch(&a), branch(&b));
    w.svc
        .update(
            &t.id,
            ScheduledTaskInput {
                branch_prefix: Some("chore/nightly".into()),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    w.advance(Duration::seconds(1));
    let c = w.svc.run_now(&t.id).await.unwrap();
    assert!(branch(&c).starts_with("chore/nightly-"), "{}", branch(&c));
}

#[tokio::test]
async fn tasks_that_cannot_run_are_refused() {
    let w = World::new();
    let ok = || w.input("p", every_hour());
    let refused = |input: ScheduledTaskInput, why: &str| {
        let e = w.svc.create(input, &Editor::User).unwrap_err().to_string();
        assert!(e.contains(why), "{e} does not say {why}");
    };
    refused(
        ScheduledTaskInput {
            name: Some(" ".into()),
            ..ok()
        },
        "`name` is required",
    );
    refused(
        ScheduledTaskInput {
            prompt: None,
            ..ok()
        },
        "`prompt` is required",
    );
    refused(
        ScheduledTaskInput {
            agent: Some("codex".into()),
            ..ok()
        },
        "not an agent Aura can start here",
    );
    refused(
        ScheduledTaskInput {
            agent: Some("terminal".into()),
            ..ok()
        },
        "not terminals",
    );
    refused(
        ScheduledTaskInput {
            cwd: Some("relative/dir".into()),
            ..ok()
        },
        "absolute path",
    );
    refused(
        ScheduledTaskInput {
            cwd: Some("/no/such/folder".into()),
            ..ok()
        },
        "is not a folder",
    );
    refused(
        ScheduledTaskInput {
            schedule: Some(Schedule::Minutes { every: 0 }),
            ..ok()
        },
        "out of range",
    );
    refused(
        ScheduledTaskInput {
            branch_prefix: Some("has space".into()),
            ..ok()
        },
        "git branch",
    );
    assert!(w.svc.list().unwrap().is_empty());
    // A change that cannot run leaves the task as it was.
    let t = w.task("p", every_hour());
    assert!(w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                prompt: Some("".into()),
                ..Default::default()
            },
            &Editor::User
        )
        .is_err());
    assert_eq!(w.svc.get(&t.id).unwrap(), t);
}

#[tokio::test]
async fn changing_the_schedule_starts_counting_again_and_other_changes_keep_the_next_run() {
    let w = World::new();
    let t = w.task("p", every_hour());
    w.advance(Duration::minutes(20));
    let renamed = w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                name: Some("Renamed".into()),
                model: Some("".into()),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(renamed.next_run, t.next_run);
    assert_eq!(renamed.name, "Renamed");
    let resched = w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                schedule: Some(Schedule::Minutes { every: 15 }),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(
        resched.next_run.unwrap(),
        w.now().with_second0() + Duration::minutes(15)
    );
    // Deleting takes the history with it.
    w.svc.run_now(&t.id).await.unwrap();
    w.svc.delete(&t.id).unwrap();
    assert!(w.svc.get(&t.id).is_err());
    assert!(w.store.scheduled_runs(&t.id, 10).unwrap().is_empty());
}

trait Second0 {
    fn with_second0(self) -> Self;
}
impl Second0 for DateTime<Utc> {
    fn with_second0(self) -> Self {
        DateTime::from_timestamp(self.timestamp() / 60 * 60, 0).unwrap()
    }
}

/// An orchestrator session in the store, restored so no agent runs.
fn orchestrator(w: &World, permission: Option<&str>) -> Session {
    let mut s = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: w.cwd(),
        title: Some("Lead".into()),
        orchestrator: true,
        permission_mode: permission.map(str::to_string),
        ..Default::default()
    });
    s.status = SessionStatus::Idle;
    w.store.upsert_session(&s).unwrap();
    w.m.restore().unwrap();
    w.m.get_session(&s.id).unwrap()
}

#[tokio::test]
async fn the_apps_methods_and_an_orchestrators_tools_share_one_path() {
    let mut w = World::new();
    let lead = orchestrator(&w, Some("acceptEdits"));
    let o = json!(lead.id);
    let schedule = json!({ "unit": "days", "every": 1, "at": "09:00" });
    let created: ScheduledTask = serde_json::from_value(
        w.svc
            .handle(
                "orchestrator.schedules.create",
                json!({ "orchestrator": o, "name": "Triage", "prompt": "quick triage", "agent": "claude", "cwd": w.cwd(), "schedule": schedule }),
            )
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        created.created_by,
        Some(ScheduleSource {
            orchestrator: lead.id.clone(),
            orchestrator_title: "Lead".into()
        })
    );
    assert_eq!(
        created.permission_mode.as_deref(),
        Some("acceptEdits"),
        "its own mode, as its workers get"
    );
    // The app sees it, and the change was announced.
    let listed = w
        .svc
        .handle("schedules.list", json!({}))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(listed[0]["id"], json!(created.id));
    assert!(!w.changes().is_empty());

    // Permission modes are the user's to choose.
    let e = w
        .svc
        .handle(
            "orchestrator.schedules.update",
            json!({ "orchestrator": o, "id": created.id, "permission_mode": "bypassPermissions" }),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("the user's to choose"), "{e}");
    w.svc
        .handle(
            "schedules.update",
            json!({ "id": created.id, "permission_mode": "bypassPermissions" }),
        )
        .await
        .unwrap();
    // Turning it off and on keeps the user's choice; changing what it does does not.
    let off = w
        .svc
        .handle(
            "orchestrator.schedules.set_enabled",
            json!({ "orchestrator": o, "id": created.id, "enabled": false }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(off["enabled"], json!(false));
    assert_eq!(off["permission_mode"], json!("bypassPermissions"));
    let changed = w
        .svc
        .handle(
            "orchestrator.schedules.update",
            json!({ "orchestrator": o, "id": created.id, "prompt": "quick: something else" }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(changed["permission_mode"], json!("acceptEdits"));

    let run = w
        .svc
        .handle(
            "orchestrator.schedules.run",
            json!({ "orchestrator": o, "id": created.id }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(run["result"], json!("started"));
    let runs = w
        .svc
        .handle(
            "orchestrator.schedules.runs",
            json!({ "orchestrator": o, "id": created.id }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(runs.as_array().unwrap().len(), 1);
    let got = w
        .svc
        .handle("schedules.get", json!({ "id": created.id }))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(got["runs"][0]["id"], run["id"]);
    let preview = w
        .svc
        .handle(
            "schedules.preview",
            json!({ "schedule": schedule, "count": 3 }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(preview.as_array().unwrap().len(), 3);

    // Only an orchestrator has these tools.
    let plain = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: w.cwd(),
        ..Default::default()
    });
    w.store.upsert_session(&plain).unwrap();
    w.m.restore().unwrap();
    let e = w
        .svc
        .handle(
            "orchestrator.schedules.list",
            json!({ "orchestrator": plain.id }),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("not an orchestrator"), "{e}");

    w.svc
        .handle(
            "orchestrator.schedules.delete",
            json!({ "orchestrator": o, "id": created.id }),
        )
        .await
        .unwrap();
    assert!(w.svc.list().unwrap().is_empty());
    assert_eq!(w.svc.handle("reviews.list", json!({})).await.unwrap(), None);
}

#[tokio::test]
async fn the_daemons_loop_fires_on_its_own() {
    let store = Arc::new(MemoryStore::default());
    let dir = tempfile::tempdir().unwrap();
    let prompts: Prompts = Default::default();
    let stops: Stops = Default::default();
    let m = Manager::new(
        store.clone(),
        vec![Arc::new(Fake {
            prompts: prompts.clone(),
            stops: stops.clone(),
            starts: Default::default(),
            hold: Default::default(),
        })],
        None,
    );
    let (tx, _rx) = broadcast::channel(16);
    let svc = ScheduleService::new(m.clone(), store.clone(), tx);
    let mut t = svc
        .create(
            ScheduledTaskInput {
                name: Some("t".into()),
                prompt: Some("quick".into()),
                agent: Some("claude".into()),
                cwd: Some(dir.path().to_string_lossy().into_owned()),
                schedule: Some(every_hour()),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    // Set an hour and a minute ago: its first run came due a minute ago.
    t.anchor = Utc::now() - Duration::minutes(61);
    store.save_scheduled_task(&t).unwrap();
    svc.launch();
    for _ in 0..200 {
        if !prompts.lock().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    svc.shutdown();
    assert!(!prompts.lock().is_empty(), "the loop never fired");
}

#[tokio::test]
async fn a_task_runs_as_an_orchestrator_or_a_feature_owner_like_one_started_by_hand() {
    let w = World::new();
    w.m.enable_orchestrator_dirs(w.dir.path().join("orchestrators"));
    // A session needs a folder; an orchestrator does not, but then no worktree.
    let e = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: None,
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap_err();
    assert!(e.to_string().contains("`cwd` is required"), "{e}");
    let e = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: None,
                run_as: Some(RunAs::Orchestrator),
                worktree: Some(true),
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap_err();
    assert!(e.to_string().contains("cannot have a worktree"), "{e}");

    let lead = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: None,
                run_as: Some(RunAs::Orchestrator),
                // Only a feature owner keeps these.
                feature_goal: Some("ignored".into()),
                ..w.input("quick: plan the week", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(lead.run_as, RunAs::Orchestrator);
    assert_eq!(
        (lead.cwd.as_str(), lead.feature_goal.as_deref()),
        ("", None)
    );
    let run = w.svc.run_now(&lead.id).await.unwrap();
    assert_eq!(run.result, RunResult::Started, "{run:?}");
    let o = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert!(o.orchestrator && !o.feature_owner && o.folderless);
    assert!(
        o.cwd
            .starts_with(&*w.dir.path().join("orchestrators").to_string_lossy()),
        "its own directory, as by hand: {}",
        o.cwd
    );
    assert_eq!(o.scheduled_task_id.as_deref(), Some(lead.id.as_str()));
    settle().await;

    // Its workers are its own, as usual.
    let worker =
        w.m.start_worker(
            &o.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "a long job".into(),
                cwd: Some(w.cwd()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(worker.orchestrator_id.as_deref(), Some(o.id.as_str()));
    assert_eq!(
        worker.scheduled_task_id, None,
        "started by the orchestrator, not the task"
    );
    settle().await;
    assert_eq!(w.m.get_session(&o.id).unwrap().status, SessionStatus::Idle);
    assert_eq!(
        w.m.get_session(&worker.id).unwrap().status,
        SessionStatus::Running
    );
    // The orchestrator is idle, but its run goes on while a worker works.
    w.to_next_run(&lead.id);
    let next = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(next.result, RunResult::Skipped, "{next:?}");
    assert_eq!(next.session_id.as_deref(), Some(o.id.as_str()));
    // Once the worker is gone, the next run starts.
    w.m.delete(&worker.id, false).await.unwrap();
    assert_eq!(
        w.svc.run_now(&lead.id).await.unwrap().result,
        RunResult::Started
    );

    let autonomy = Autonomy {
        level: AutonomyLevel::Checkpoints,
        checkpoints: vec![Checkpoint::BeforeDelivery],
    };
    let owner = w
        .svc
        .create(
            ScheduledTaskInput {
                run_as: Some(RunAs::FeatureOwner),
                feature_goal: Some("A weekly changelog for the users".into()),
                autonomy: Some(Some(autonomy.clone())),
                ..w.input("quick: write this week's changelog", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(owner.cwd, w.cwd(), "a feature owner may keep a folder");
    let run = w.svc.run_now(&owner.id).await.unwrap();
    let f = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert!(f.orchestrator && f.feature_owner && !f.folderless);
    assert_eq!(f.cwd, w.cwd());
    let feature = w.m.feature(&f.id).unwrap();
    assert_eq!(feature.goal, "A weekly changelog for the users");
    assert_eq!(feature.autonomy, Some(autonomy));
    assert!(w
        .prompts
        .lock()
        .iter()
        .any(|(id, p)| *id == f.id && p == "quick: write this week's changelog"));

    // Back to a session: the feature fields go, and a folder is needed again.
    let e = w
        .svc
        .update(
            &lead.id,
            ScheduledTaskInput {
                run_as: Some(RunAs::Session),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap_err();
    assert!(e.to_string().contains("`cwd` is required"), "{e}");
    let plain = w
        .svc
        .update(
            &owner.id,
            ScheduledTaskInput {
                run_as: Some(RunAs::Session),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!((plain.feature_goal, plain.autonomy), (None, None));
    // Null clears a feature owner's own autonomy; missing keeps it.
    let t: ScheduledTaskInput = serde_json::from_value(json!({ "autonomy": null })).unwrap();
    assert_eq!(t.autonomy, Some(None));
    let t: ScheduledTaskInput = serde_json::from_value(json!({})).unwrap();
    assert_eq!(t.autonomy, None);
}

#[tokio::test]
async fn an_orchestrator_schedules_only_what_it_could_start_itself() {
    let w = World::new();
    let lead = orchestrator(&w, None);
    let o = json!(lead.id);
    let schedule = json!({ "unit": "hours", "every": 1 });
    for (extra, want) in [
        (
            json!({ "run_as": "orchestrator" }),
            "only the user can schedule an orchestrator or a feature owner",
        ),
        (
            json!({ "run_as": "feature_owner", "feature_goal": "x" }),
            "only the user can schedule an orchestrator or a feature owner",
        ),
        (
            json!({ "feature_goal": "x" }),
            "`feature_goal` and `autonomy` are for a feature owner",
        ),
        (
            json!({ "autonomy": null }),
            "`feature_goal` and `autonomy` are for a feature owner",
        ),
    ] {
        let mut p = json!({ "orchestrator": o, "name": "T", "prompt": "quick", "agent": "claude", "cwd": w.cwd(), "schedule": schedule });
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let e = w
            .svc
            .handle("orchestrator.schedules.create", p)
            .await
            .unwrap_err();
        assert!(e.to_string().contains(want), "{e}");
    }
    assert!(w.svc.list().unwrap().is_empty());
    // A session it may schedule, saying so or not.
    let ok = w
        .svc
        .handle(
            "orchestrator.schedules.create",
            json!({ "orchestrator": o, "name": "T", "prompt": "quick", "agent": "claude", "cwd": w.cwd(), "schedule": schedule, "run_as": "session" }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ok["run_as"], json!("session"));
    // It cannot turn one into an orchestrator either.
    let e = w
        .svc
        .handle(
            "orchestrator.schedules.update",
            json!({ "orchestrator": o, "id": ok["id"], "run_as": "orchestrator", "cwd": "" }),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("only the user can schedule"), "{e}");

    // The user's orchestrator task: it may manage it, not change what it does.
    let users = w
        .svc
        .create(
            ScheduledTaskInput {
                run_as: Some(RunAs::FeatureOwner),
                feature_goal: Some("goal".into()),
                ..w.input("quick", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    for change in [
        json!({ "prompt": "something else" }),
        json!({ "agent": "claude", "model": "opus" }),
        json!({ "run_as": "session" }),
        json!({ "feature_goal": "another goal" }),
    ] {
        let mut p = json!({ "orchestrator": o, "id": users.id });
        p.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        let e = w
            .svc
            .handle("orchestrator.schedules.update", p)
            .await
            .unwrap_err();
        assert!(
            e.to_string().contains("not change what it does")
                || e.to_string().contains("only the user"),
            "{change}: {e}"
        );
    }
    let renamed = w
        .svc
        .handle(
            "orchestrator.schedules.update",
            json!({ "orchestrator": o, "id": users.id, "name": "Renamed", "schedule": { "unit": "hours", "every": 2 } }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(renamed["name"], json!("Renamed"));
    assert_eq!(renamed["run_as"], json!("feature_owner"));
    assert_eq!(renamed["feature_goal"], json!("goal"));
}

/// Whether the session's agent was stopped.
fn stopped(w: &World, id: &str) -> bool {
    w.stops.lock().iter().any(|s| s == id)
}

fn past_grace() -> DateTime<Utc> {
    Utc::now() + FINISHED_RUN_GRACE + Duration::seconds(1)
}

#[tokio::test]
async fn a_finished_run_releases_its_agent_and_one_waiting_on_the_user_keeps_it() {
    let w = World::new();
    let done = w
        .svc
        .run_now(&w.task("quick: check", every_hour()).id)
        .await
        .unwrap();
    let asks = w
        .svc
        .run_now(&w.task("ask: which branch?", every_hour()).id)
        .await
        .unwrap();
    let works = w
        .svc
        .run_now(&w.task("a long job", every_hour()).id)
        .await
        .unwrap();
    settle().await;
    let (done, asks, works) = (
        done.session_id.unwrap(),
        asks.session_id.unwrap(),
        works.session_id.unwrap(),
    );
    assert_eq!(w.m.get_session(&done).unwrap().status, SessionStatus::Idle);
    assert_eq!(
        w.m.get_session(&asks).unwrap().status,
        SessionStatus::WaitingInput
    );
    // Within the grace period nothing is stopped.
    assert!(w.m.stop_idle_agents(Utc::now()).await.is_empty());
    // After it, the finished run's agent goes; the session and its history stay.
    assert_eq!(
        w.m.stop_idle_agents(past_grace()).await,
        std::slice::from_ref(&done)
    );
    assert!(stopped(&w, &done) && !stopped(&w, &asks) && !stopped(&w, &works));
    let s = w.m.get_session(&done).unwrap();
    assert_eq!(s.status, SessionStatus::Idle);
    assert_eq!(
        s.attention,
        Some(Attention::Done),
        "still news for the user"
    );
    // Nothing more to stop: the others work or wait on the user, also hours later.
    assert!(w
        .m
        .stop_idle_agents(Utc::now() + Duration::hours(1))
        .await
        .is_empty());
    // A new message resumes it, and its next end releases it again.
    w.m.send(
        &done,
        Input {
            text: "quick: and again".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    settle().await;
    assert_eq!(
        w.prompts
            .lock()
            .iter()
            .filter(|(id, _)| *id == done)
            .count(),
        2
    );
    assert_eq!(w.m.stop_idle_agents(past_grace()).await, [done]);
}

#[tokio::test]
async fn a_released_run_no_longer_counts_as_running_for_the_next() {
    let w = World::new();
    let t = w.task("quick", Schedule::Minutes { every: 10 });
    let first = w.svc.run_now(&t.id).await.unwrap();
    settle().await;
    w.m.stop_idle_agents(past_grace()).await;
    assert!(stopped(&w, first.session_id.as_deref().unwrap()));
    w.to_next_run(&t.id);
    assert_eq!(
        w.svc.tick().await.unwrap().remove(0).result,
        RunResult::Started
    );
}

#[tokio::test]
async fn an_orchestrator_run_is_released_once_it_and_all_its_workers_are_quiet() {
    let w = World::new();
    w.m.enable_orchestrator_dirs(w.dir.path().join("orchestrators"));
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: None,
                run_as: Some(RunAs::Orchestrator),
                ..w.input("quick: plan", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    let o = w.svc.run_now(&t.id).await.unwrap().session_id.unwrap();
    settle().await;
    let worker =
        w.m.start_worker(
            &o,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "a long job".into(),
                cwd: Some(w.cwd()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    settle().await;
    // The orchestrator is idle, but its worker works: neither is stopped.
    assert_eq!(w.m.get_session(&o).unwrap().status, SessionStatus::Idle);
    assert!(w.m.stop_idle_agents(past_grace()).await.is_empty());
    // The worker asks the user something: still nothing.
    w.m.interrupt(&worker.id).await.unwrap();
    w.m.send(
        &worker.id,
        Input {
            text: "ask: may I push?".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    settle().await;
    assert!(w.m.stop_idle_agents(past_grace()).await.is_empty());
    assert!(!stopped(&w, &o) && !stopped(&w, &worker.id));
    // A second worker finishes at once and is quiet, but stays with its orchestra.
    let quick =
        w.m.start_worker(
            &o,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "quick: lint".into(),
                cwd: Some(w.cwd()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    settle().await;
    assert!(w.m.stop_idle_agents(past_grace()).await.is_empty());
    // Once the asking worker is gone and every report is in, the whole run goes.
    w.m.delete(&worker.id, false).await.unwrap();
    settle().await;
    let mut released = w.m.stop_idle_agents(Utc::now() + Duration::hours(1)).await;
    released.sort();
    let mut want = vec![o.clone(), quick.id.clone()];
    want.sort();
    assert_eq!(released, want);
}

#[tokio::test]
async fn sessions_by_hand_are_stopped_only_after_the_idle_timeout_which_can_be_off() {
    let w = World::new();
    let s =
        w.m.create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: w.cwd(),
            initial_prompt: Some("quick".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    settle().await;
    let now = Utc::now();
    assert_eq!(w.m.idle_stop_hours(), IDLE_STOP_DEFAULT_HOURS);
    // A session started by hand keeps its agent well past a run's grace period.
    assert!(w
        .m
        .stop_idle_agents(now + Duration::hours(1))
        .await
        .is_empty());
    w.store.set_setting(IDLE_STOP_KEY, "0").unwrap();
    assert!(w
        .m
        .stop_idle_agents(now + Duration::days(30))
        .await
        .is_empty());
    w.store.set_setting(IDLE_STOP_KEY, "2").unwrap();
    assert!(w
        .m
        .stop_idle_agents(now + Duration::minutes(119))
        .await
        .is_empty());
    assert_eq!(
        w.m.stop_idle_agents(now + Duration::minutes(121)).await,
        std::slice::from_ref(&s.id)
    );
    assert!(stopped(&w, &s.id));
}

/// How many agents were started for session `id`.
fn starts(w: &World, id: &str) -> usize {
    w.starts.lock().iter().filter(|(s, _)| s == id).count()
}

/// A session started by hand, its first turn done.
async fn by_hand(w: &World) -> Session {
    let s =
        w.m.create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: w.cwd(),
            initial_prompt: Some("quick".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    settle().await;
    s
}

fn text(t: &str) -> Input {
    Input {
        text: t.into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_message_during_an_idle_stop_waits_for_it_and_starts_one_agent() {
    let w = World::new();
    let s = by_hand(&w).await;
    assert_eq!(starts(&w, &s.id), 1);
    // The sweep stops the agent, whose process takes its time to exit.
    *w.hold.armed.lock() = true;
    let entered = w.hold.entered.notified();
    let m = w.m.clone();
    let sweep =
        tokio::spawn(async move { m.stop_idle_agents(Utc::now() + Duration::days(1)).await });
    entered.await;
    // Meanwhile a message comes in (from the user, or a worker's report).
    let m = w.m.clone();
    let id = s.id.clone();
    let send = tokio::spawn(async move { m.send(&id, text("a long job")).await });
    settle().await;
    w.hold.release.notify_one();
    assert_eq!(sweep.await.unwrap(), std::slice::from_ref(&s.id));
    send.await.unwrap().unwrap();
    settle().await;
    // One new agent took the message and works on it; the old one's exit
    // did not take it down.
    assert_eq!(starts(&w, &s.id), 2);
    assert_eq!(
        w.m.get_session(&s.id).unwrap().status,
        SessionStatus::Running
    );
    // The next message goes to that agent: no third one starts.
    w.m.send(&s.id, text("and more")).await.unwrap();
    settle().await;
    assert_eq!(starts(&w, &s.id), 2);
    assert_eq!(
        w.stops.lock().iter().filter(|x| **x == s.id).count(),
        1,
        "only the first agent was stopped"
    );
}

#[tokio::test]
async fn a_stopped_agent_exiting_late_leaves_the_agent_started_after_it_alone() {
    let w = World::new();
    let s = by_hand(&w).await;
    assert_eq!(
        w.m.stop_idle_agents(Utc::now() + Duration::days(1)).await,
        std::slice::from_ref(&s.id)
    );
    let old = w.starts.lock()[0].1.clone();
    w.m.send(&s.id, text("a long job")).await.unwrap();
    settle().await;
    assert_eq!(starts(&w, &s.id), 2);
    // Only now does the first process report its (killed) exit.
    old.send(Event::ProcessExited {
        session_id: s.id.clone(),
        exit_code: None,
        message: Some("killed after its grace period".into()),
    })
    .unwrap();
    settle().await;
    let now = w.m.get_session(&s.id).unwrap();
    assert_eq!(now.status, SessionStatus::Running);
    assert_eq!(now.last_error, None);
    w.m.send(&s.id, text("and more")).await.unwrap();
    settle().await;
    assert_eq!(
        starts(&w, &s.id),
        2,
        "the agent started after it still runs"
    );
}

/// A feature owner task, every ten minutes, at checkpoint autonomy that
/// stops before delivery; its first run started and its turn done.
async fn owner_run(w: &World) -> (ScheduledTask, String) {
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                run_as: Some(RunAs::FeatureOwner),
                feature_goal: Some("A weekly changelog".into()),
                autonomy: Some(Some(Autonomy {
                    level: AutonomyLevel::Checkpoints,
                    checkpoints: vec![Checkpoint::BeforeDelivery],
                })),
                ..w.input(
                    "quick: write the changelog",
                    Schedule::Minutes { every: 10 },
                )
            },
            &Editor::User,
        )
        .unwrap();
    let o = w.svc.run_now(&t.id).await.unwrap().session_id.unwrap();
    settle().await;
    let s = w.m.get_session(&o).unwrap();
    assert_eq!(s.status, SessionStatus::Idle);
    assert!(!w.m.waiting_on_user(&s));
    (t, o)
}

/// With the owner waiting on the user, its agent stays and the next run is
/// skipped; once answered, it no longer waits.
async fn waits_on_the_user(w: &World, t: &ScheduledTask, o: &str) {
    let s = w.m.get_session(o).unwrap();
    // Its turn ended and nothing is pending at its agent: only the feature says so.
    assert_eq!(s.status, SessionStatus::Idle);
    assert!(w.m.waiting_on_user(&s));
    assert!(w
        .m
        .stop_idle_agents(Utc::now() + Duration::hours(1))
        .await
        .is_empty());
    assert!(!stopped(w, o));
    w.to_next_run(&t.id);
    let next = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(next.result, RunResult::Skipped, "{next:?}");
    assert_eq!(next.session_id.as_deref(), Some(o));
}

#[tokio::test]
async fn a_feature_owner_run_with_an_open_decision_keeps_its_agent_and_blocks_the_next() {
    let w = World::new();
    let (t, o) = owner_run(&w).await;
    let q =
        w.m.ask_user(
            &o,
            AskSpec {
                question: "Which audience?".into(),
                options: vec![
                    DecisionOption {
                        label: "Users".into(),
                        description: None,
                    },
                    DecisionOption {
                        label: "Developers".into(),
                        description: None,
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();
    waits_on_the_user(&w, &t, &o).await;
    w.m.answer_question(&o, &q.id, Some("Users".into()), String::new())
        .unwrap();
    assert!(!w.m.waiting_on_user(&w.m.get_session(&o).unwrap()));
}

#[tokio::test]
async fn a_feature_owner_run_with_an_open_checkpoint_review_keeps_its_agent_and_blocks_the_next() {
    let w = World::new();
    let (t, o) = owner_run(&w).await;
    let review =
        w.m.checkpoint(
            &o,
            Checkpoint::BeforeDelivery,
            "The changelog is in CHANGELOG.md",
        )
        .unwrap()
        .review
        .expect("the user reviews before delivery");
    waits_on_the_user(&w, &t, &o).await;
    w.m.answer_question(&o, &review.id, Some("Approve".into()), String::new())
        .unwrap();
    assert!(!w.m.waiting_on_user(&w.m.get_session(&o).unwrap()));
}

#[tokio::test]
async fn clearing_the_history_after_a_restart_keeps_a_run_that_still_works_from_overlapping() {
    let store = Arc::new(MemoryStore::default());
    let before = World::on(store.clone());
    let t = before.task("a long job", Schedule::Minutes { every: 10 });
    let first = before.svc.run_now(&t.id).await.unwrap();
    let id = first.session_id.unwrap();
    // After a restart the run is resumed (a message, a worker's report)
    // and works again; then the history is cleared.
    let w = World::on(store);
    w.m.send(&id, text("go on")).await.unwrap();
    settle().await;
    assert_eq!(w.m.get_session(&id).unwrap().status, SessionStatus::Running);
    w.svc.clear_history(&t.id, ClearHistory::All).unwrap();
    assert!(w.svc.runs(&t.id, 10).unwrap().is_empty());
    w.to_next_run(&t.id);
    let next = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(next.result, RunResult::Skipped, "{next:?}");
    assert_eq!(next.session_id.as_deref(), Some(id.as_str()));
}

fn broken(w: &World) -> ScheduledTask {
    w.svc
        .create(
            ScheduledTaskInput {
                name: Some("Broken round".into()),
                group: Some("Tasks".into()),
                ..w.input("quick: review", every_hour())
            },
            &Editor::User,
        )
        .unwrap()
}

#[tokio::test]
async fn a_run_whose_agent_does_not_start_keeps_its_session_linked_both_ways() {
    let w = World::new();
    let t = broken(&w);
    let run = w.svc.run_now(&t.id).await.unwrap();
    assert_eq!(run.result, RunResult::Failed);
    assert!(
        run.message
            .as_deref()
            .unwrap()
            .contains("Too many open files"),
        "{run:?}"
    );
    // The entry links the session, which is on the task's tab with the error.
    let id = run
        .session_id
        .clone()
        .expect("the failed entry links its session");
    let s = w.m.get_session(&id).unwrap();
    assert_eq!(run.session_title.as_deref(), Some(s.title.as_str()));
    assert_eq!(s.scheduled_task_id.as_deref(), Some(t.id.as_str()));
    assert_eq!(s.scheduled_task_name.as_deref(), Some("Broken round"));
    assert_eq!(s.status, SessionStatus::Error);
    assert!(s.last_error.unwrap().contains("Too many open files"));
    assert_eq!(s.attention, Some(Attention::Failed));
    assert_eq!(w.svc.get(&t.id).unwrap().last_run, Some(run.clone()));
    // It holds no agent, so there is nothing to release, and the sweep passes it by.
    assert!(w.m.stop_idle_agents(past_grace()).await.is_empty());
    assert!(!stopped(&w, &id));
    // Nor does it count as running: the next run is tried.
    w.to_next_run(&t.id);
    let next = w.svc.tick().await.unwrap().remove(0);
    assert_eq!(next.result, RunResult::Failed);
    assert_ne!(next.session_id, Some(id));
}

#[tokio::test]
async fn an_orchestrator_run_is_released_with_a_worker_that_failed_to_start() {
    let w = World::new();
    w.m.enable_orchestrator_dirs(w.dir.path().join("orchestrators"));
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                cwd: None,
                run_as: Some(RunAs::Orchestrator),
                ..w.input("quick: plan", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    let o = w.svc.run_now(&t.id).await.unwrap().session_id.unwrap();
    settle().await;
    let e =
        w.m.start_worker(
            &o,
            WorkerSpec {
                agent: "claude".into(),
                title: Some("Broken worker".into()),
                prompt: "a long job".into(),
                cwd: Some(w.cwd()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("Too many open files"), "{e}");
    let worker =
        w.m.list_sessions()
            .into_iter()
            .find(|s| s.orchestrator_id.as_deref() == Some(o.as_str()))
            .unwrap();
    assert_eq!(worker.status, SessionStatus::Error);
    settle().await;
    // The worker in error holds no agent and waits on nothing: the run goes.
    assert_eq!(w.m.stop_idle_agents(past_grace()).await, [o]);
}

#[tokio::test]
async fn sessions_of_failed_runs_from_before_are_linked_to_their_task_at_start() {
    let store = Arc::new(MemoryStore::default());
    let before = World::on(store.clone());
    let t = broken(&before);
    let run = before.svc.run_now(&t.id).await.unwrap();
    let id = run.session_id.clone().unwrap();
    // As 0.2.23 and before left them: no link either way.
    let mut s = before.m.get_session(&id).unwrap();
    s.scheduled_task_id = None;
    s.scheduled_task_name = None;
    s.created_at = run.at - Duration::milliseconds(300);
    store.upsert_session(&s).unwrap();
    store
        .add_scheduled_run(
            &ScheduledRun {
                session_id: None,
                session_title: None,
                ..run.clone()
            },
            200,
        )
        .unwrap();
    let mut t2 = before.svc.get(&t.id).unwrap();
    t2.last_run.as_mut().unwrap().session_id = None;
    store.save_scheduled_task(&t2).unwrap();
    // Look-alikes that must stay as they are: made too early, in another group,
    // and one by hand with another title.
    let mut early = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: before.cwd(),
        title: Some(format!("{} · earlier", t.name)),
        group: Some("Tasks".into()),
        ..Default::default()
    });
    early.created_at = run.at - Duration::seconds(5);
    let mut other_group = early.clone();
    other_group.id = new_id();
    other_group.group = Some("Elsewhere".into());
    other_group.created_at = s.created_at;
    let mut by_hand = early.clone();
    by_hand.id = new_id();
    by_hand.title = "Review the round".into();
    by_hand.created_at = s.created_at;
    for x in [&early, &other_group, &by_hand] {
        store.upsert_session(x).unwrap();
    }
    before.svc.shutdown();

    let w = World::on(store);
    assert_eq!(w.svc.link_failed_runs().unwrap(), 1);
    let s = w.m.get_session(&id).unwrap();
    assert_eq!(s.scheduled_task_id.as_deref(), Some(t.id.as_str()));
    assert_eq!(s.scheduled_task_name.as_deref(), Some("Broken round"));
    let entry = &w.svc.runs(&t.id, 10).unwrap()[0];
    assert_eq!(entry.session_id.as_deref(), Some(id.as_str()));
    assert_eq!(
        w.svc
            .get(&t.id)
            .unwrap()
            .last_run
            .unwrap()
            .session_id
            .as_deref(),
        Some(id.as_str())
    );
    for x in [&early, &other_group, &by_hand] {
        assert_eq!(w.m.get_session(&x.id).unwrap().scheduled_task_id, None);
    }
    // Once is enough.
    assert_eq!(w.svc.link_failed_runs().unwrap(), 0);
}

/// Make a failed run as 0.2.23 left it: neither its session nor its entry
/// links the other. The session dates from `ago` before the entry.
fn unlink(w: &World, store: &MemoryStore, run: &ScheduledRun, ago: Duration) -> Session {
    let mut s = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    s.scheduled_task_id = None;
    s.scheduled_task_name = None;
    s.created_at = run.at - ago;
    store.upsert_session(&s).unwrap();
    store
        .add_scheduled_run(
            &ScheduledRun {
                session_id: None,
                session_title: None,
                ..run.clone()
            },
            200,
        )
        .unwrap();
    s
}

#[tokio::test]
async fn a_session_that_could_be_of_several_failed_runs_is_linked_to_none() {
    let store = Arc::new(MemoryStore::default());
    let before = World::on(store.clone());
    let t = broken(&before);
    let first = before.svc.run_now(&t.id).await.unwrap();
    let second = before.svc.run_now(&t.id).await.unwrap();
    let s = unlink(&before, &store, &first, Duration::milliseconds(300));
    // The second run's session is gone, and its entry came right after the
    // first: the one session left is within a second of both entries.
    let gone = unlink(&before, &store, &second, Duration::milliseconds(300));
    store.delete_session(&gone.id).unwrap();
    store
        .add_scheduled_run(
            &ScheduledRun {
                at: first.at + Duration::milliseconds(200),
                session_id: None,
                session_title: None,
                ..second.clone()
            },
            200,
        )
        .unwrap();
    before.svc.shutdown();

    let w = World::on(store);
    assert_eq!(w.svc.link_failed_runs().unwrap(), 0);
    assert_eq!(w.m.get_session(&s.id).unwrap().scheduled_task_id, None);
    assert!(w
        .svc
        .runs(&t.id, 10)
        .unwrap()
        .iter()
        .all(|r| r.session_id.is_none()));
}

#[tokio::test]
async fn a_link_interrupted_between_the_session_and_the_entry_is_finished_at_the_next_start() {
    let store = Arc::new(MemoryStore::default());
    let before = World::on(store.clone());
    let t = broken(&before);
    let run = before.svc.run_now(&t.id).await.unwrap();
    let mut s = unlink(&before, &store, &run, Duration::milliseconds(300));
    // A pass linked the session, then stopped before it linked the entry.
    s.scheduled_task_id = Some(t.id.clone());
    s.scheduled_task_name = Some(t.name.clone());
    store.upsert_session(&s).unwrap();
    before.svc.shutdown();

    let w = World::on(store);
    assert_eq!(w.svc.link_failed_runs().unwrap(), 1);
    let entry = &w.svc.runs(&t.id, 10).unwrap()[0];
    assert_eq!(entry.session_id.as_deref(), Some(s.id.as_str()));
    assert_eq!(entry.session_title.as_deref(), Some(s.title.as_str()));
    assert_eq!(w.svc.link_failed_runs().unwrap(), 0);
}

#[tokio::test]
async fn the_history_counts_cover_every_entry_kept_not_only_those_listed() {
    let w = World::new();
    let t = w.task("a long job", Schedule::Minutes { every: 10 });
    assert_eq!(
        w.svc.history_counts(&t.id).unwrap(),
        HistoryCounts::default()
    );
    w.svc.run_now(&t.id).await.unwrap();
    settle().await;
    // The first still works: every run after it is skipped.
    for _ in 0..70 {
        assert_eq!(
            w.svc.run_now(&t.id).await.unwrap().result,
            RunResult::Skipped
        );
    }
    assert_eq!(w.svc.runs(&t.id, 50).unwrap().len(), 50);
    let want = HistoryCounts {
        started: 1,
        failed: 0,
        skipped: 70,
        all: 71,
    };
    assert_eq!(w.svc.history_counts(&t.id).unwrap(), want);
    let got = w
        .svc
        .handle("schedules.history_counts", json!({ "id": t.id }))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(got, json!(want));
    // What Clear removes is what the counts said.
    assert_eq!(
        w.svc.clear_history(&t.id, ClearHistory::Skipped).unwrap(),
        70
    );
    assert_eq!(
        w.svc.history_counts(&t.id).unwrap(),
        HistoryCounts {
            started: 1,
            all: 1,
            ..Default::default()
        }
    );
}

#[tokio::test]
async fn a_last_run_left_behind_its_history_by_a_stop_is_brought_up_to_date_at_start() {
    let store = Arc::new(MemoryStore::default());
    let before = World::on(store.clone());
    // Linking: the entry got its session, the daemon stopped before the task did.
    let linked = broken(&before);
    let run = before.svc.run_now(&linked.id).await.unwrap();
    let mut stale = before.svc.get(&linked.id).unwrap();
    stale.last_run.as_mut().unwrap().session_id = None;
    stale.last_run.as_mut().unwrap().session_title = None;
    store.save_scheduled_task(&stale).unwrap();
    // Recording: a newer entry is in the history, the task still names the one before.
    let recorded = before.task("quick", Schedule::Minutes { every: 10 });
    let first = before.svc.run_now(&recorded.id).await.unwrap();
    before.advance(Duration::minutes(1));
    settle().await;
    let second = before.svc.run_now(&recorded.id).await.unwrap();
    let mut behind = before.svc.get(&recorded.id).unwrap();
    behind.last_run = Some(first);
    store.save_scheduled_task(&behind).unwrap();
    // Clearing: the history is empty, the task still has a last run.
    let cleared = before.task("quick", every_hour());
    before.svc.run_now(&cleared.id).await.unwrap();
    let gone = before.svc.get(&cleared.id).unwrap();
    store
        .delete_scheduled_runs(&cleared.id, &[gone.last_run.as_ref().unwrap().id.clone()])
        .unwrap();
    store.save_scheduled_task(&gone).unwrap();
    before.svc.shutdown();

    let w = World::on(store);
    // The failed entry already has its session: linking has nothing to do.
    assert_eq!(w.svc.link_failed_runs().unwrap(), 0);
    // What the daemon does when it starts.
    w.svc.launch();
    w.svc.shutdown();
    assert_eq!(w.svc.get(&linked.id).unwrap().last_run, Some(run));
    assert_eq!(w.svc.get(&recorded.id).unwrap().last_run, Some(second));
    assert_eq!(w.svc.get(&cleared.id).unwrap().last_run, None);
    assert_eq!(w.svc.repair_last_runs().unwrap(), 0, "once is enough");
}

#[tokio::test]
async fn a_tasks_history_is_cleared_whole_or_only_what_failed_or_was_skipped() {
    let w = World::new();
    let lead = orchestrator(&w, None);
    let t = w.task("a long job", Schedule::Minutes { every: 10 });
    let started = w.svc.run_now(&t.id).await.unwrap();
    settle().await;
    let skipped = w.svc.run_now(&t.id).await.unwrap();
    assert_eq!(skipped.result, RunResult::Skipped);
    let b = broken(&w);
    w.svc.run_now(&b.id).await.unwrap();
    w.svc.run_now(&b.id).await.unwrap();
    w.svc.run_now(&t.id).await.unwrap(); // skipped again: the first still works
    assert_eq!(w.svc.runs(&t.id, 10).unwrap().len(), 3);

    // Only skipped entries go; the last run is the latest that is left.
    assert_eq!(
        w.svc.clear_history(&t.id, ClearHistory::Skipped).unwrap(),
        2
    );
    let left = w.svc.runs(&t.id, 10).unwrap();
    assert_eq!(left, std::slice::from_ref(&started));
    assert_eq!(w.svc.get(&t.id).unwrap().last_run, Some(started.clone()));
    // Through an orchestrator's tool, the same code: failed ones of the other task.
    let v = w
        .svc
        .handle(
            "orchestrator.schedules.clear_history",
            json!({ "orchestrator": lead.id, "id": b.id, "only": "failed_and_skipped" }),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(v["removed"], json!(2));
    assert_eq!(v["task"]["last_run"], Value::Null);
    let e = w
        .svc
        .handle(
            "schedules.clear_history",
            json!({ "id": t.id, "only": "everything" }),
        )
        .await
        .unwrap_err();
    assert!(e.to_string().contains("`only` is one of"), "{e}");
    // All of it; the session the run started stays.
    let v = w
        .svc
        .handle("schedules.clear_history", json!({ "id": t.id }))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(v["removed"], json!(1));
    assert!(w.svc.runs(&t.id, 10).unwrap().is_empty());
    assert!(w
        .m
        .get_session(started.session_id.as_deref().unwrap())
        .is_ok());
}

#[tokio::test]
async fn a_tasks_runs_belong_to_its_workspace() {
    let w = World::new();
    let default = w.m.list_workspaces().unwrap()[0].id.clone();
    let chores = w.m.create_workspace("Chores").unwrap();
    let elsewhere = w.m.create_workspace("Elsewhere").unwrap();

    // The user's task goes where the user works, unless it names a workspace.
    w.m.touch_workspace(&chores.id).unwrap();
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                // Each run below starts while the one before still works.
                allow_overlap: Some(true),
                ..w.input("quick: check", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(t.workspace, chores.id);
    let named = w
        .svc
        .create(
            ScheduledTaskInput {
                workspace: Some(elsewhere.id.clone()),
                ..w.input("quick: check", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(named.workspace, elsewhere.id);
    for bad in ["nope", ""] {
        assert!(w
            .svc
            .create(
                ScheduledTaskInput {
                    workspace: Some(bad.into()),
                    ..w.input("quick: check", every_hour())
                },
                &Editor::User,
            )
            .is_err());
    }

    // Its runs are in its workspace, wherever the user is now.
    w.m.touch_workspace(&default).unwrap();
    let run = w.svc.run_now(&t.id).await.unwrap();
    let s = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert_eq!(s.workspace, chores.id);

    // The user moves it in the Schedules dialog; an unknown one is refused.
    let moved = w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                workspace: Some(elsewhere.id.clone()),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();
    assert_eq!(moved.workspace, elsewhere.id);
    assert!(w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                workspace: Some("nope".into()),
                ..Default::default()
            },
            &Editor::User,
        )
        .is_err());
    let run = w.svc.run_now(&t.id).await.unwrap();
    let s = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert_eq!(s.workspace, elsewhere.id);

    // Deleting its workspace moves it along.
    w.m.delete_workspace(&elsewhere.id, Some(&chores.id))
        .unwrap();
    assert_eq!(w.svc.get(&t.id).unwrap().workspace, chores.id);

    // One whose workspace is gone anyway runs in the default workspace.
    let mut stray = w.svc.get(&t.id).unwrap();
    stray.workspace = "gone".into();
    w.store.save_scheduled_task(&stray).unwrap();
    w.m.touch_workspace(&chores.id).unwrap();
    let run = w.svc.run_now(&t.id).await.unwrap();
    let s = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert_eq!(s.workspace, default);
}

#[tokio::test]
async fn an_orchestrators_tasks_go_in_its_workspace_and_only_the_user_moves_them() {
    let w = World::new();
    let lead = orchestrator(&w, None);
    let team = w.m.create_workspace("Team").unwrap();
    w.m.set_session_workspace(&lead.id, &team.id).unwrap();
    w.m.touch_workspace(&w.m.list_workspaces().unwrap()[0].id)
        .unwrap();
    let by = Editor::Orchestrator(Box::new(w.m.get_session(&lead.id).unwrap()));
    let t = w
        .svc
        .create(w.input("quick: triage", every_hour()), &by)
        .unwrap();
    assert_eq!(t.workspace, team.id);
    let err = w
        .svc
        .update(
            &t.id,
            ScheduledTaskInput {
                workspace: Some(team.id.clone()),
                ..Default::default()
            },
            &by,
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("the user's to choose"), "{err}");
}

#[tokio::test]
async fn a_run_goes_where_its_task_is_when_its_session_is_placed() {
    let w = World::new();
    let default = w.m.list_workspaces().unwrap()[0].id.clone();
    let task_in = |ws: &str| {
        w.svc
            .create(
                ScheduledTaskInput {
                    workspace: Some(ws.into()),
                    allow_overlap: Some(true),
                    ..w.input("quick: check", every_hour())
                },
                &Editor::User,
            )
            .unwrap()
    };

    // The scheduler read the task (collect_due, run_now) and made the run's
    // options; then the task's workspace was deleted and the task moved.
    let a = w.m.create_workspace("A").unwrap().id;
    let b = w.m.create_workspace("B").unwrap().id;
    let t = task_in(&a);
    let opts = w.svc.session_opts(&w.svc.get(&t.id).unwrap());
    w.m.delete_workspace(&a, Some(&b)).unwrap();
    let s = w.m.create_session(opts).await.unwrap();
    assert_eq!(s.workspace, b, "where the task is now, not the default one");

    // The task deleted meanwhile: the workspace it was read with.
    let c = w.m.create_workspace("C").unwrap().id;
    let t = task_in(&c);
    let opts = w.svc.session_opts(&w.svc.get(&t.id).unwrap());
    w.svc.delete(&t.id).unwrap();
    assert_eq!(w.m.create_session(opts).await.unwrap().workspace, c);

    // The task and its workspace deleted: the default one, and the run starts.
    let d = w.m.create_workspace("D").unwrap().id;
    let t = task_in(&d);
    let opts = w.svc.session_opts(&w.svc.get(&t.id).unwrap());
    w.svc.delete(&t.id).unwrap();
    w.m.delete_workspace(&d, None).unwrap();
    assert_eq!(w.m.create_session(opts).await.unwrap().workspace, default);
}

#[tokio::test]
async fn tasks_moved_out_of_a_deleted_workspace_are_announced() {
    let mut w = World::new();
    let old = w.m.create_workspace("Old").unwrap().id;
    let target = w.m.create_workspace("Target").unwrap().id;
    let moved = w
        .svc
        .create(
            ScheduledTaskInput {
                workspace: Some(old.clone()),
                ..w.input("quick: check", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    let stays = w.task("quick: other", every_hour());
    w.changes();
    w.m.delete_workspace(&old, Some(&target)).unwrap();
    assert_eq!(
        w.changes(),
        [json!({ "method": "schedules.changed", "params": { "id": moved.id } })]
    );
    assert_eq!(w.svc.get(&moved.id).unwrap().workspace, target);
    assert_ne!(w.svc.get(&stays.id).unwrap().workspace, target);
}

type Hook = Box<dyn FnOnce() + Send>;

/// A store that, when a scheduled run's session is first written, runs
/// `hook` and records the session's workspace next to its task's as stored
/// at that moment.
#[derive(Default)]
struct RunWrites {
    inner: MemoryStore,
    hook: Mutex<Option<Hook>>,
    seen: Mutex<Vec<(String, String)>>,
}

impl Store for RunWrites {
    fn feature_records(&self, namespace: &str) -> anyhow::Result<Vec<(String, String)>> {
        self.inner.feature_records(namespace)
    }
    fn save_feature_record(&self, namespace: &str, id: &str, value: &str) -> anyhow::Result<()> {
        self.inner.save_feature_record(namespace, id, value)
    }
    fn delete_feature_record(&self, namespace: &str, id: &str) -> anyhow::Result<()> {
        self.inner.delete_feature_record(namespace, id)
    }
    fn upsert_session(&self, s: &Session) -> anyhow::Result<()> {
        if let Some(task) = &s.scheduled_task_id {
            let hook = self.hook.lock().take();
            if let Some(hook) = hook {
                hook();
                let task = self
                    .inner
                    .scheduled_tasks()?
                    .into_iter()
                    .find(|t| &t.id == task)
                    .map(|t| t.workspace)
                    .unwrap_or_default();
                self.seen.lock().push((s.workspace.clone(), task));
            }
        }
        self.inner.upsert_session(s)
    }
    fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        self.inner.delete_session(id)
    }
    fn list_sessions(&self) -> anyhow::Result<Vec<Session>> {
        self.inner.list_sessions()
    }
    fn append_event(&self, id: &str, event: &Event) -> anyhow::Result<u64> {
        self.inner.append_event(id, event)
    }
    fn events(&self, id: &str, after: u64, limit: usize) -> anyhow::Result<Vec<StoredEvent>> {
        self.inner.events(id, after, limit)
    }
    fn search(&self, query: &str, limit: usize) -> anyhow::Result<Vec<SearchHit>> {
        self.inner.search(query, limit)
    }
    fn get_setting(&self, key: &str) -> anyhow::Result<Option<String>> {
        self.inner.get_setting(key)
    }
    fn set_setting(&self, key: &str, value: &str) -> anyhow::Result<()> {
        self.inner.set_setting(key, value)
    }
    fn save_scrollback(&self, id: &str, data: &[u8]) -> anyhow::Result<()> {
        self.inner.save_scrollback(id, data)
    }
    fn load_scrollback(&self, id: &str) -> anyhow::Result<Option<Vec<u8>>> {
        self.inner.load_scrollback(id)
    }
}

#[tokio::test]
async fn a_task_moved_while_its_run_is_placed_waits_until_the_run_is_stored() {
    let store = Arc::new(RunWrites::default());
    let m = Manager::new(
        store.clone(),
        vec![Arc::new(Fake {
            prompts: Default::default(),
            stops: Default::default(),
            starts: Default::default(),
            hold: Default::default(),
        })],
        None,
    );
    m.restore().unwrap();
    let (tx, _events) = broadcast::channel(64);
    let svc = ScheduleService::new(m.clone(), store.clone(), tx);
    let dir = tempfile::tempdir().unwrap();
    let a = m.create_workspace("A").unwrap().id;
    let b = m.create_workspace("B").unwrap().id;
    let t = svc
        .create(
            ScheduledTaskInput {
                name: Some("Nightly check".into()),
                prompt: Some("quick: check".into()),
                agent: Some("claude".into()),
                cwd: Some(dir.path().to_string_lossy().into_owned()),
                schedule: Some(every_hour()),
                workspace: Some(a.clone()),
                ..Default::default()
            },
            &Editor::User,
        )
        .unwrap();

    // While the run's session is first written, the user moves the task to
    // B, and is given every chance to finish before the write.
    let mover: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> = Default::default();
    {
        let (svc, id, b, mover) = (svc.clone(), t.id.clone(), b.clone(), mover.clone());
        *store.hook.lock() = Some(Box::new(move || {
            let (done, moved) = std::sync::mpsc::channel();
            *mover.lock() = Some(std::thread::spawn(move || {
                svc.update(
                    &id,
                    ScheduledTaskInput {
                        workspace: Some(b),
                        ..Default::default()
                    },
                    &Editor::User,
                )
                .unwrap();
                let _ = done.send(());
            }));
            let _ = moved.recv_timeout(std::time::Duration::from_millis(300));
        }));
    }
    let run = svc.run_now(&t.id).await.unwrap();
    mover.lock().take().unwrap().join().unwrap();

    // The move waited for the run: when its session was written, the task
    // was still where the run went.
    assert_eq!(*store.seen.lock(), vec![(a.clone(), a.clone())]);
    let s = m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert_eq!(s.workspace, a);
    assert_eq!(svc.get(&t.id).unwrap().workspace, b, "then it moved");
}

#[tokio::test]
async fn workers_of_a_scheduled_run_carry_it_at_any_depth() {
    let w = World::new();
    let t = w
        .svc
        .create(
            ScheduledTaskInput {
                run_as: Some(RunAs::Orchestrator),
                ..w.input("quick: lead", every_hour())
            },
            &Editor::User,
        )
        .unwrap();
    let run = w.svc.run_now(&t.id).await.unwrap();
    let lead = w.m.get_session(run.session_id.as_deref().unwrap()).unwrap();
    assert_eq!(lead.scheduled_run.as_deref(), Some(t.id.as_str()));
    let under = |o: &str, orchestrator: bool| {
        let m = w.m.clone();
        let opts = CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: w.cwd(),
            orchestrator,
            orchestrator_id: Some(o.to_string()),
            ..Default::default()
        };
        async move { m.create_session(opts).await.unwrap() }
    };
    let sub = under(&lead.id, true).await;
    let deep = under(&sub.id, false).await;
    for s in [&sub, &deep] {
        assert_eq!(s.scheduled_run.as_deref(), Some(t.id.as_str()), "{}", s.id);
        // Part of the run, not runs of the task themselves.
        assert_eq!(s.scheduled_task_id, None);
    }
    assert_eq!(w.svc.runs(&t.id, 10).unwrap().len(), 1);

    // Only the run's orchestrator goes (a delete that failed under it): the
    // workers that stay still carry the run, also after a restart.
    w.store.delete_session(&lead.id).unwrap();
    let mut detached = w.m.get_session(&sub.id).unwrap();
    detached.orchestrator_id = None;
    w.store.upsert_session(&detached).unwrap();
    let w2 = World::on(w.store.clone());
    for id in [&sub.id, &deep.id] {
        assert_eq!(
            w2.m.get_session(id).unwrap().scheduled_run.as_deref(),
            Some(t.id.as_str())
        );
    }
}
