//! Manager behaviour with a scripted fake provider.

use aura_core::prompts::{self, FORMAT_PROMPT};
use aura_core::*;
use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

/// A driver that records calls and lets the test push events into the sink.
type Calls = Arc<Mutex<Vec<String>>>;
type Starts = Arc<Mutex<Vec<(Option<String>, bool)>>>;

struct FakeDriver {
    sink: EventSink,
    session_id: String,
    calls: Calls,
    knobs: Knobs,
}

/// What a test makes the fake provider do besides the usual.
#[derive(Default)]
struct Knob {
    /// The sink of the last driver started, for tests that send events in their own order.
    sink: Option<EventSink>,
    /// The sink of the last driver started for each session.
    sinks: std::collections::HashMap<String, EventSink>,
    /// `stop` ends with the process killed and this message, like Claude after its grace period.
    exit_on_stop: Option<String>,
    /// Starting an agent fails.
    fail_start: bool,
    /// A resumed agent replays a failed turn from its history.
    replay_failed_turn: bool,
    /// Stopping this session takes a moment, so other calls run meanwhile.
    slow_stop: Option<String>,
    /// Starting an agent takes a moment, so other calls run meanwhile.
    slow_start: bool,
    /// `send` takes the message but the agent never gets to it, like an ACP
    /// prompt queued behind a process that dies: no turn, no user message.
    no_echo: bool,
    /// `send` returns a while after the agent echoed the message (Claude
    /// emits its user message before it writes the prompt).
    slow_send: bool,
    /// `send` queues the message and the agent dies before it gets to it,
    /// like an ACP agent crashing with a prompt in its queue.
    crash_queued: bool,
    /// The user message is shown, then writing the prompt fails, as when
    /// Claude's or an ACP agent's pipe breaks.
    fail_after_echo: bool,
    /// Agents resume their conversation with the system prompt it began
    /// with, as ACP agents do.
    keeps_prompt: bool,
}
type Knobs = Arc<Mutex<Knob>>;

#[async_trait::async_trait]
impl Driver for FakeDriver {
    fn got_instructions(&self) -> bool {
        !self.knobs.lock().keeps_prompt
    }

    async fn send(&self, input: Input) -> anyhow::Result<()> {
        self.calls.lock().push(format!("send:{}", input.text));
        if self.knobs.lock().no_echo {
            return Ok(());
        }
        // Messages from Aura quote what others wrote; only a cue such as
        // `<<crash>>` in them scripts the turn.
        let script = if prompts::is_aura_message(&input.text) {
            input
                .text
                .split_once("<<")
                .and_then(|(_, r)| r.split_once(">>"))
                .map(|(cue, _)| cue.to_string())
                .unwrap_or_default()
        } else {
            input.text.clone()
        };
        if self.knobs.lock().crash_queued {
            let sink = self.sink.clone();
            let sid = self.session_id.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(10)).await;
                let _ = sink.send(Event::ProcessExited {
                    session_id: sid,
                    exit_code: Some(1),
                    message: Some("died before it took the prompt".into()),
                });
            });
            return Ok(());
        }
        let turn = Turn {
            id: new_id(),
            session_id: self.session_id.clone(),
            status: TurnStatus::Running,
            started_at: now(),
            ended_at: None,
            usage: None,
            error: None,
            stop_reason: None,
            iteration: None,
        };
        let _ = self.sink.send(Event::TurnStarted {
            session_id: self.session_id.clone(),
            turn: turn.clone(),
        });
        // Like the real providers, the user's message is an item of the turn.
        let _ = self.sink.send(Event::ItemCompleted {
            session_id: self.session_id.clone(),
            item: Item::new(
                &self.session_id,
                Some(turn.id.clone()),
                ItemKind::UserMessage,
            )
            .with_text(input.text.clone())
            .completed(),
        });
        let slow = self.knobs.lock().slow_send;
        if slow {
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        if self.knobs.lock().fail_after_echo {
            anyhow::bail!("broken pipe before the prompt was written");
        }
        let item = Item::new(
            &self.session_id,
            Some(turn.id.clone()),
            ItemKind::AgentMessage,
        );
        let _ = self.sink.send(Event::ItemStarted {
            session_id: self.session_id.clone(),
            item: item.clone(),
        });
        let _ = self.sink.send(Event::ItemDelta {
            session_id: self.session_id.clone(),
            item_id: item.id.clone(),
            delta: ItemDelta::Text { text: "hel".into() },
        });
        let _ = self.sink.send(Event::ItemDelta {
            session_id: self.session_id.clone(),
            item_id: item.id.clone(),
            delta: ItemDelta::Text { text: "lo".into() },
        });
        if script.contains("question") {
            let _ = self.sink.send(Event::UserInputRequested {
                session_id: self.session_id.clone(),
                request: UserInputRequest {
                    id: "q1".into(),
                    session_id: self.session_id.clone(),
                    turn_id: Some(turn.id.clone()),
                    item_id: None,
                    questions: if script.contains("secret") {
                        vec![Question {
                            id: "pw".into(),
                            header: None,
                            question: "Password?".into(),
                            options: vec![],
                            multi_select: false,
                            allow_free_text: true,
                            secret: true,
                        }]
                    } else {
                        vec![]
                    },
                    created_at: now(),
                },
            });
        } else if script.contains("crash") {
            let _ = self.sink.send(Event::ProcessExited {
                session_id: self.session_id.clone(),
                exit_code: Some(1),
                message: Some("crashed".into()),
            });
        } else if script.contains("fail") {
            let _ = self.sink.send(Event::TurnCompleted {
                session_id: self.session_id.clone(),
                turn: Turn {
                    status: TurnStatus::Failed,
                    ended_at: Some(now()),
                    error: Some("overloaded".into()),
                    ..turn
                },
            });
        } else if script.contains("approve") {
            let approval = Approval {
                id: "ap1".into(),
                session_id: self.session_id.clone(),
                turn_id: Some(turn.id.clone()),
                item_id: None,
                kind: ApprovalKind::Command,
                title: "ls".into(),
                description: None,
                payload: serde_json::json!({"command": "ls"}),
                options: vec![ApprovalOption::Accept, ApprovalOption::Decline],
                created_at: now(),
            };
            let _ = self.sink.send(Event::ApprovalRequested {
                session_id: self.session_id.clone(),
                approval,
            });
        } else {
            let _ = self.sink.send(Event::ItemCompleted {
                session_id: self.session_id.clone(),
                // `say:<reply>` scripts the reply.
                item: item
                    .with_text(script.split_once("say:").map_or("hello", |(_, r)| r.trim()))
                    .completed(),
            });
            // Session totals, then the turn's own share of them.
            let _ = self.sink.send(Event::Usage {
                session_id: self.session_id.clone(),
                usage: Usage {
                    input_tokens: 10,
                    output_tokens: 5,
                    ..Default::default()
                },
            });
            let _ = self.sink.send(Event::TurnCompleted {
                session_id: self.session_id.clone(),
                turn: Turn {
                    status: TurnStatus::Completed,
                    ended_at: Some(now()),
                    usage: Some(Usage {
                        input_tokens: 4,
                        output_tokens: 2,
                        ..Default::default()
                    }),
                    ..turn
                },
            });
        }
        Ok(())
    }
    async fn interrupt(&self) -> anyhow::Result<()> {
        self.calls.lock().push("interrupt".into());
        Ok(())
    }
    async fn respond_approval(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
    ) -> anyhow::Result<()> {
        self.calls
            .lock()
            .push(format!("approve:{approval_id}:{:?}", decision.option));
        let _ = self.sink.send(Event::TurnCompleted {
            session_id: self.session_id.clone(),
            turn: Turn {
                id: "t".into(),
                session_id: self.session_id.clone(),
                status: TurnStatus::Completed,
                started_at: now(),
                ended_at: Some(now()),
                usage: None,
                error: None,
                stop_reason: None,
                iteration: None,
            },
        });
        Ok(())
    }
    async fn respond_input(&self, r: UserInputResponse) -> anyhow::Result<()> {
        self.calls.lock().push(format!(
            "respond_input:{}:declined={}",
            r.request_id, r.declined
        ));
        Ok(())
    }
    async fn set(&self, setting: Setting) -> anyhow::Result<()> {
        self.calls.lock().push(format!("set:{setting:?}"));
        Ok(())
    }
    async fn stop(&self) -> anyhow::Result<()> {
        self.calls.lock().push("stop".into());
        let slow = self.knobs.lock().slow_stop.as_deref() == Some(self.session_id.as_str());
        if slow {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        if let Some(message) = self.knobs.lock().exit_on_stop.clone() {
            let _ = self.sink.send(Event::ProcessExited {
                session_id: self.session_id.clone(),
                exit_code: None,
                message: Some(message),
            });
        }
        Ok(())
    }
}

struct FakeProvider {
    calls: Calls,
    starts: Starts,
    /// The system prompt each start was given.
    prompts: Arc<Mutex<Vec<Option<String>>>>,
    /// The MCP servers each start was given.
    mcp: Arc<Mutex<Vec<Vec<McpServer>>>>,
    knobs: Knobs,
}

#[async_trait::async_trait]
impl Provider for FakeProvider {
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
                fork: true,
                terminal_mode: true,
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
        fork: bool,
        sink: EventSink,
    ) -> anyhow::Result<Box<dyn Driver>> {
        if self.knobs.lock().fail_start {
            anyhow::bail!("agent not found");
        }
        let slow = self.knobs.lock().slow_start;
        if slow {
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        self.starts.lock().push((session.native_id.clone(), fork));
        self.prompts.lock().push(session.instructions.clone());
        self.mcp.lock().push(session.mcp_servers.clone());
        let _ = sink.send(Event::NativeId {
            session_id: session.id.clone(),
            native_id: format!("native-{}", if fork { "fork" } else { "1" }),
        });
        if self.knobs.lock().replay_failed_turn && session.native_id.is_some() && !fork {
            let _ = sink.send(Event::TurnCompleted {
                session_id: session.id.clone(),
                turn: turn(&session.id, "replayed", TurnStatus::Failed),
            });
        }
        self.knobs.lock().sink = Some(sink.clone());
        self.knobs
            .lock()
            .sinks
            .insert(session.id.clone(), sink.clone());
        Ok(Box::new(FakeDriver {
            sink,
            session_id: session.id.clone(),
            calls: self.calls.clone(),
            knobs: self.knobs.clone(),
        }))
    }
    fn terminal_command(&self, _s: &Session) -> Vec<String> {
        vec!["/bin/sh".into()]
    }
}

async fn wait_status(m: &Manager, id: &str, want: SessionStatus) {
    for _ in 0..100 {
        if m.get_session(id).unwrap().status == want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "status never became {want:?}, is {:?}",
        m.get_session(id).unwrap().status
    );
}

async fn wait_attention(m: &Manager, id: &str, want: Option<Attention>) {
    for _ in 0..100 {
        if m.get_session(id).unwrap().attention == want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "attention never became {want:?}, is {:?}",
        m.get_session(id).unwrap().attention
    );
}

async fn drain(rx: &mut broadcast::Receiver<Event>) -> Vec<Event> {
    let mut out = vec![];
    while let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(150), rx.recv()).await {
        out.push(ev);
    }
    out
}

fn setup() -> (Manager, Calls, Starts, Arc<MemoryStore>) {
    let calls = Arc::new(Mutex::new(vec![]));
    let starts = Arc::new(Mutex::new(vec![]));
    let store = Arc::new(MemoryStore::default());
    let provider = Arc::new(FakeProvider {
        calls: calls.clone(),
        starts: starts.clone(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(store.clone(), vec![provider], None);
    (m, calls, starts, store)
}

/// Like [`setup`], with the provider's knobs in hand.
fn setup_with_knobs() -> (Manager, Knobs) {
    let knobs: Knobs = Default::default();
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: knobs.clone(),
    });
    let m = Manager::new(Arc::new(MemoryStore::default()), vec![provider], None);
    (m, knobs)
}

fn turn(session_id: &str, id: &str, status: TurnStatus) -> Turn {
    Turn {
        id: id.into(),
        session_id: session_id.into(),
        status,
        started_at: now(),
        ended_at: (status != TurnStatus::Running).then(now),
        usage: None,
        error: (status == TurnStatus::Failed).then(|| "overloaded".into()),
        stop_reason: None,
        iteration: None,
    }
}

fn approval(session_id: &str, id: &str) -> Approval {
    Approval {
        id: id.into(),
        session_id: session_id.into(),
        turn_id: None,
        item_id: None,
        kind: ApprovalKind::Command,
        title: "ls".into(),
        description: None,
        payload: serde_json::json!({"command": "ls"}),
        options: vec![ApprovalOption::Accept, ApprovalOption::Decline],
        created_at: now(),
    }
}

#[tokio::test]
async fn agents_start_with_the_global_agent_and_session_prompts() {
    let calls: Calls = Default::default();
    let provider = Arc::new(FakeProvider {
        calls: calls.clone(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let prompts = provider.prompts.clone();
    let m = Manager::new(Arc::new(MemoryStore::default()), vec![provider], None);
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            model: Some("opus".into()),
            effort: Some("high".into()),
            system_prompt: Some("Session rule".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    // The default global prompt asks for attribution, filled in with the start values.
    let first = prompts.lock()[0].clone().unwrap();
    assert!(first.starts_with("You are running inside Aura"), "{first}");
    assert!(
        first.contains("Aura started you as Fake with model `opus` and reasoning effort `high`"),
        "{first}"
    );
    assert!(first.ends_with("Session rule"), "{first}");
    assert!(m.system_prompts().unwrap().global_is_default);

    // A change stops the idle agent; the next message starts it with the new prompt.
    m.set_global_prompt(Some("Global rule".into()))
        .await
        .unwrap();
    m.set_agent_prompt("claude", Some("Claude rule".into()))
        .await
        .unwrap();
    assert!(calls.lock().iter().any(|c| c == "stop"));
    m.send(
        &s.id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        prompts.lock().last().unwrap().clone().unwrap(),
        format!("Global rule\n\n{FORMAT_PROMPT}\n\nClaude rule\n\nSession rule")
    );

    // An empty global prompt is kept as empty; resetting brings the default back.
    m.set_global_prompt(Some(String::new())).await.unwrap();
    m.set_agent_prompt("claude", None).await.unwrap();
    m.set_session_prompt(&s.id, None).await.unwrap();
    // Aura's formatting note stays: the app renders replies as markdown.
    assert_eq!(
        m.instructions_for(&m.get_session(&s.id).unwrap()).unwrap(),
        FORMAT_PROMPT
    );
    let reset = m.set_global_prompt(None).await.unwrap();
    assert!(reset.global_is_default && reset.agents.is_empty());
}

#[tokio::test]
async fn structured_session_flow() {
    let (m, calls, starts, _store) = setup();
    let mut rx = m.subscribe();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            initial_prompt: Some("hi".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(s.mode, SessionMode::Structured);
    wait_status(&m, &s.id, SessionStatus::Idle).await;
    let evs = drain(&mut rx).await;
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::SessionCreated { .. })));
    assert!(evs.iter().any(|e| matches!(e, Event::TurnStarted { .. })));
    assert!(evs.iter().any(|e| matches!(e, Event::ItemDelta { .. })));
    assert!(evs.iter().any(|e| matches!(e, Event::TurnCompleted { .. })));
    let s = m.get_session(&s.id).unwrap();
    assert_eq!(s.native_id.as_deref(), Some("native-1"));
    // The session keeps its totals; the turn's usage does not replace them.
    assert_eq!(s.usage.input_tokens, 10);
    assert_eq!(starts.lock().len(), 1);
    assert_eq!(calls.lock()[0], "send:hi");

    // history has the completed item but not deltas
    let hist = m.history(&s.id, 0, 100).unwrap();
    assert!(hist
        .iter()
        .any(|e| matches!(e.event, Event::ItemCompleted { .. })));
    assert!(!hist
        .iter()
        .any(|e| matches!(e.event, Event::ItemDelta { .. })));

    // approval flow
    m.send(
        &s.id,
        Input {
            text: "please approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingApproval).await;
    assert_eq!(m.get_session(&s.id).unwrap().pending_count, 1);
    let (pending, _) = m.pending();
    assert_eq!(pending.len(), 1);
    // history snapshot includes the live (still streaming) item and the pending approval
    let hist = m.history(&s.id, 0, 100).unwrap();
    assert!(hist
        .iter()
        .any(|e| matches!(&e.event, Event::ItemStarted { item, .. } if item.text == "hello")));
    assert!(hist
        .iter()
        .any(|e| matches!(e.event, Event::ApprovalRequested { .. })));
    assert!(m
        .respond_approval(
            &s.id,
            "nope",
            ApprovalDecision {
                option: ApprovalOption::Accept,
                updated_input: None,
                message: None
            }
        )
        .await
        .is_err());
    m.respond_approval(
        &s.id,
        "ap1",
        ApprovalDecision {
            option: ApprovalOption::Accept,
            updated_input: None,
            message: None,
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::Idle).await;
    assert_eq!(m.get_session(&s.id).unwrap().pending_count, 0);
    assert!(calls.lock().iter().any(|c| c == "approve:ap1:Accept"));

    // settings are applied locally and forwarded
    m.set(&s.id, Setting::Model("opus".into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(m.get_session(&s.id).unwrap().model.as_deref(), Some("opus"));

    // stop keeps the session, next send resumes with the native id
    m.stop(&s.id).await.unwrap();
    assert!(calls.lock().iter().any(|c| c == "stop"));
    m.send(
        &s.id,
        Input {
            text: "again".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(starts.lock().len(), 2);
    assert_eq!(starts.lock()[1], (Some("native-1".into()), false));

    // fork
    let f = m.fork(&s.id).await.unwrap();
    assert_ne!(f.id, s.id);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        m.get_session(&f.id).unwrap().native_id.as_deref(),
        Some("native-fork")
    );
    assert_eq!(starts.lock()[2], (Some("native-1".into()), true));

    // rename / pin / group / archive / delete
    m.rename(&s.id, "renamed").unwrap();
    m.set_pinned(&s.id, true).unwrap();
    m.set_group(&s.id, Some("g".into())).unwrap();
    let s2 = m.get_session(&s.id).unwrap();
    assert_eq!(
        (s2.title.as_str(), s2.pinned, s2.group.as_deref()),
        ("renamed", true, Some("g"))
    );
    m.set_archived(&s.id, true).await.unwrap();
    assert!(m.get_session(&s.id).unwrap().archived);
    m.delete(&s.id, false).await.unwrap();
    assert!(m.get_session(&s.id).is_err());
    assert_eq!(m.list_sessions().len(), 1);
}

#[tokio::test]
async fn mode_switch_and_restore() {
    let (m, _calls, starts, store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    // to terminal: spawns the provider's terminal command in a pty
    let s = m.switch_mode(&s.id, SessionMode::Terminal).await.unwrap();
    assert_eq!(s.mode, SessionMode::Terminal);
    assert_eq!(s.status, SessionStatus::Running);
    assert_eq!(s.command.as_deref(), Some(&["/bin/sh".to_string()][..]));
    m.pty_input(&s.id, b"exit\n").unwrap();
    wait_status(&m, &s.id, SessionStatus::Exited).await;
    // back to structured resumes with the native id
    let s = m.switch_mode(&s.id, SessionMode::Structured).await.unwrap();
    assert_eq!(s.mode, SessionMode::Structured);
    assert_eq!(starts.lock().last().unwrap().0.as_deref(), Some("native-1"));

    // a terminal-only provider session cannot go structured
    let t = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            mode: Some(SessionMode::Terminal),
            command: Some(vec!["/bin/sh".into()]),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(t.status, SessionStatus::Running);
    m.pty_input(&t.id, b"echo hi_from_pty; exit\n").unwrap();
    wait_status(&m, &t.id, SessionStatus::Exited).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let sb = String::from_utf8_lossy(&m.pty_scrollback(&t.id).unwrap()).to_string();
    assert!(sb.contains("hi_from_pty"), "scrollback {sb:?}");
    assert!(store.load_scrollback(&t.id).unwrap().is_some());

    // restore from the same store: structured -> idle, terminal -> exited, scrollback kept
    let m2 = Manager::new(
        store.clone(),
        vec![Arc::new(FakeProvider {
            calls: Default::default(),
            starts: Default::default(),
            prompts: Default::default(),
            mcp: Default::default(),
            knobs: Default::default(),
        })],
        None,
    );
    assert_eq!(m2.restore().unwrap(), 2);
    assert_eq!(m2.get_session(&s.id).unwrap().status, SessionStatus::Idle);
    assert_eq!(m2.get_session(&t.id).unwrap().status, SessionStatus::Exited);
    assert!(String::from_utf8_lossy(&m2.pty_scrollback(&t.id).unwrap()).contains("hi_from_pty"));
    // restart the exited terminal session
    let t2 = m2.restart(&t.id).await.unwrap();
    assert_eq!(t2.status, SessionStatus::Running);
    m2.shutdown().await;
    assert_eq!(m2.get_session(&t.id).unwrap().status, SessionStatus::Exited);
}

#[tokio::test]
async fn bad_inputs_are_rejected() {
    let (m, _c, _s, _store) = setup();
    assert!(m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: "/definitely/not/here".into(),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Codex,
            cwd: "/tmp".into(),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(m.get_session("nope").is_err());
    assert!(m.send("nope", Input::default()).await.is_err());
}

/// Stands in for the ACP provider: structured only, no terminal command.
struct AcpLike;

#[async_trait::async_trait]
impl Provider for AcpLike {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Acp
    }
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            kind: ProviderKind::Acp,
            display_name: "ACP".into(),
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
        Ok(Box::new(FakeDriver {
            sink,
            session_id: session.id.clone(),
            calls: Default::default(),
            knobs: Default::default(),
        }))
    }
    fn terminal_command(&self, _session: &Session) -> Vec<String> {
        vec![]
    }
}

#[tokio::test]
async fn acp_sessions_need_an_agent_and_have_no_terminal_mode() {
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(AcpLike)],
        None,
    );
    let cwd = std::env::temp_dir().to_string_lossy().to_string();
    let opts = |agent: Option<&str>, mode: Option<SessionMode>| CreateSessionOpts {
        provider: ProviderKind::Acp,
        agent: agent.map(str::to_string),
        cwd: cwd.clone(),
        mode,
        ..Default::default()
    };
    let err = m
        .create_session(opts(None, None))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("need an agent"), "{err}");
    let err = m
        .create_session(opts(Some("gemini"), Some(SessionMode::Terminal)))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("gemini sessions have no terminal mode"),
        "{err}"
    );

    let s = m.create_session(opts(Some("gemini"), None)).await.unwrap();
    assert_eq!(s.agent.as_deref(), Some("gemini"));
    assert!(s.title.starts_with("gemini · "), "{}", s.title);
}

#[tokio::test]
async fn clearing_notices_is_recorded_without_touching_the_sessions() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let opts = |title: &str| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: cwd.clone(),
        title: Some(title.into()),
        ..Default::default()
    };
    let mut rx = m.subscribe();
    let a = m.create_session(opts("a")).await.unwrap();
    let b = m.create_session(opts("b")).await.unwrap();
    // Let the sessions' own start-up updates settle first.
    drain(&mut rx).await;
    let before = (
        m.get_session(&a.id).unwrap().last_activity,
        m.get_session(&b.id).unwrap().last_activity,
    );

    m.clear_notices(Some(&a.id)).unwrap();
    let evs = drain(&mut rx).await;
    assert!(evs
        .iter()
        .any(|e| matches!(e, Event::NoticesCleared { session_id } if session_id == &a.id)));
    assert!(
        !evs.iter()
            .any(|e| matches!(e, Event::SessionUpdated { .. })),
        "clearing must not reorder the sidebar"
    );
    assert!(m
        .history(&a.id, 0, 100)
        .unwrap()
        .iter()
        .any(|e| matches!(e.event, Event::NoticesCleared { .. })));

    m.clear_notices(None).unwrap();
    drain(&mut rx).await;
    assert!(m
        .history(&b.id, 0, 100)
        .unwrap()
        .iter()
        .any(|e| matches!(e.event, Event::NoticesCleared { .. })));
    assert_eq!(
        before,
        (
            m.get_session(&a.id).unwrap().last_activity,
            m.get_session(&b.id).unwrap().last_activity
        )
    );
    assert!(m.clear_notices(Some("missing")).is_err());
}

#[tokio::test]
async fn sessions_want_attention_when_they_stop_until_they_are_seen() {
    let (m, _calls, _starts, store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(s.attention, None);
    let send = |text: &str| Input {
        text: text.into(),
        ..Default::default()
    };

    // A finished turn is done.
    m.send(&s.id, send("hi")).await.unwrap();
    wait_attention(&m, &s.id, Some(Attention::Done)).await;

    // Seeing it clears it, without counting as activity; seeing it again tells no one.
    let mut rx = m.subscribe();
    let before = m.get_session(&s.id).unwrap().last_activity;
    assert_eq!(m.mark_seen(&s.id).unwrap().attention, None);
    assert!(drain(&mut rx)
        .await
        .iter()
        .any(|e| matches!(e, Event::SessionUpdated { session } if session.attention.is_none())));
    m.mark_seen(&s.id).unwrap();
    assert!(!drain(&mut rx)
        .await
        .iter()
        .any(|e| matches!(e, Event::SessionUpdated { .. })));
    assert_eq!(m.get_session(&s.id).unwrap().last_activity, before);
    assert!(m.mark_seen("missing").is_err());

    // An approval waits on the user; answering it, from the inbox say, ends the wait,
    // and the turn it lets finish is done again.
    m.send(&s.id, send("please approve")).await.unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingApproval).await;
    wait_attention(&m, &s.id, Some(Attention::Waiting)).await;
    m.respond_approval(
        &s.id,
        "ap1",
        ApprovalDecision {
            option: ApprovalOption::Accept,
            updated_input: None,
            message: None,
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &s.id, Some(Attention::Done)).await;

    // A failed turn and a crashed agent are failures.
    m.send(&s.id, send("fail")).await.unwrap();
    wait_attention(&m, &s.id, Some(Attention::Failed)).await;
    m.mark_seen(&s.id).unwrap();
    m.send(&s.id, send("crash")).await.unwrap();
    wait_status(&m, &s.id, SessionStatus::Error).await;
    wait_attention(&m, &s.id, Some(Attention::Failed)).await;

    // It is kept across a restart; a wait the old daemon dropped becomes done.
    let mut stored = m.get_session(&s.id).unwrap();
    stored.attention = Some(Attention::Waiting);
    store.upsert_session(&stored).unwrap();
    let m2 = Manager::new(
        store.clone(),
        vec![Arc::new(FakeProvider {
            calls: Default::default(),
            starts: Default::default(),
            prompts: Default::default(),
            mcp: Default::default(),
            knobs: Default::default(),
        })],
        None,
    );
    m2.restore().unwrap();
    assert_eq!(
        m2.get_session(&s.id).unwrap().attention,
        Some(Attention::Done)
    );
}

#[tokio::test]
async fn a_terminal_command_that_exits_wants_attention() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let opts = |cmd: &str| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: dir.path().to_string_lossy().to_string(),
        mode: Some(SessionMode::Terminal),
        command: Some(vec!["/bin/sh".into(), "-c".into(), cmd.into()]),
        ..Default::default()
    };
    let ok = m.create_session(opts("exit 0")).await.unwrap();
    let bad = m.create_session(opts("exit 3")).await.unwrap();
    wait_status(&m, &ok.id, SessionStatus::Exited).await;
    wait_status(&m, &bad.id, SessionStatus::Exited).await;
    assert_eq!(
        m.get_session(&ok.id).unwrap().attention,
        Some(Attention::Done)
    );
    assert_eq!(
        m.get_session(&bad.id).unwrap().attention,
        Some(Attention::Failed)
    );
}

#[test]
fn sessions_saved_before_attention_still_load() {
    let s = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: "/tmp".into(),
        ..Default::default()
    });
    let mut json = serde_json::to_value(&s).unwrap();
    json.as_object_mut().unwrap().remove("attention");
    let old: Session = serde_json::from_value(json).unwrap();
    assert_eq!(old.attention, None);
}

/// A structured session with a running fake agent, and a way to send it events in any order.
async fn session_with_sink(m: &Manager, knobs: &Knobs) -> (String, impl Fn(Event)) {
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let sink = knobs.lock().sink.clone().unwrap();
    (s.id, move |ev| sink.send(ev).unwrap())
}

#[tokio::test]
async fn an_answer_recorded_after_its_turn_ended_leaves_the_session_done() {
    let (m, knobs) = setup_with_knobs();
    let (id, send) = session_with_sink(&m, &knobs).await;
    let session_id = id.clone();
    let resolved = |approval_id: &str| Event::ApprovalResolved {
        session_id: session_id.clone(),
        approval_id: approval_id.into(),
        decision: ApprovalDecision {
            option: ApprovalOption::Decline,
            updated_input: None,
            message: None,
        },
    };

    // The turn ends before the answer is recorded.
    send(Event::TurnStarted {
        session_id: id.clone(),
        turn: turn(&id, "t1", TurnStatus::Running),
    });
    send(Event::ApprovalRequested {
        session_id: id.clone(),
        approval: approval(&id, "a1"),
    });
    wait_attention(&m, &id, Some(Attention::Waiting)).await;
    send(Event::TurnCompleted {
        session_id: id.clone(),
        turn: turn(&id, "t1", TurnStatus::Completed),
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        m.get_session(&id).unwrap().attention,
        Some(Attention::Waiting)
    );
    send(resolved("a1"));
    wait_attention(&m, &id, Some(Attention::Done)).await;

    // The answer comes while the turn goes on: nothing to see until it ends.
    m.mark_seen(&id).unwrap();
    send(Event::TurnStarted {
        session_id: id.clone(),
        turn: turn(&id, "t2", TurnStatus::Running),
    });
    send(Event::ApprovalRequested {
        session_id: id.clone(),
        approval: approval(&id, "a2"),
    });
    wait_attention(&m, &id, Some(Attention::Waiting)).await;
    send(resolved("a2"));
    wait_attention(&m, &id, None).await;
    send(Event::TurnCompleted {
        session_id: id.clone(),
        turn: turn(&id, "t2", TurnStatus::Completed),
    });
    wait_attention(&m, &id, Some(Attention::Done)).await;
}

#[tokio::test]
async fn a_failure_stays_until_seen_and_a_running_session_is_not_done() {
    let (m, knobs) = setup_with_knobs();
    let (id, send) = session_with_sink(&m, &knobs).await;
    let started = |t: &str| Event::TurnStarted {
        session_id: id.clone(),
        turn: turn(&id, t, TurnStatus::Running),
    };
    let ended = |t: &str, status| Event::TurnCompleted {
        session_id: id.clone(),
        turn: turn(&id, t, status),
    };

    send(started("t1"));
    send(ended("t1", TurnStatus::Failed));
    wait_attention(&m, &id, Some(Attention::Failed)).await;
    // Another turn, even a good one, does not hide the failure.
    send(started("t2"));
    send(ended("t2", TurnStatus::Completed));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        m.get_session(&id).unwrap().attention,
        Some(Attention::Failed)
    );
    // Waiting on the user does.
    send(Event::ApprovalRequested {
        session_id: id.clone(),
        approval: approval(&id, "a1"),
    });
    wait_attention(&m, &id, Some(Attention::Waiting)).await;

    // Done is over once the session runs again.
    m.stop(&id).await.unwrap();
    m.mark_seen(&id).unwrap();
    m.send(
        &id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &id, Some(Attention::Done)).await;
    let sink = knobs.lock().sink.clone().unwrap();
    sink.send(Event::TurnStarted {
        session_id: id.clone(),
        turn: turn(&id, "t3", TurnStatus::Running),
    })
    .unwrap();
    wait_attention(&m, &id, None).await;
}

#[tokio::test]
async fn questions_wait_and_stopping_ends_the_wait() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "a question".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingInput).await;
    wait_attention(&m, &s.id, Some(Attention::Waiting)).await;
    m.stop(&s.id).await.unwrap();
    assert_eq!(m.get_session(&s.id).unwrap().attention, None);

    m.send(
        &s.id,
        Input {
            text: "please approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &s.id, Some(Attention::Waiting)).await;
    m.stop(&s.id).await.unwrap();
    assert_eq!(m.get_session(&s.id).unwrap().attention, None);
}

#[tokio::test]
async fn a_dismissed_question_stops_waiting_and_the_turn_carries_on() {
    let (m, calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "a question".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingInput).await;
    assert_eq!(m.get_session(&s.id).unwrap().pending_count, 1);
    m.respond_input(
        &s.id,
        UserInputResponse {
            request_id: "q1".into(),
            answers: Default::default(),
            declined: true,
        },
    )
    .await
    .unwrap();
    assert!(calls
        .lock()
        .iter()
        .any(|c| c == "respond_input:q1:declined=true"));
    // The agent's turn is still going, so the session runs again instead of waiting.
    wait_status(&m, &s.id, SessionStatus::Running).await;
    assert!(m.pending().1.is_empty());
    assert_eq!(m.get_session(&s.id).unwrap().pending_count, 0);
    // Gone for good: a second dismissal has nothing to go to.
    assert!(m
        .respond_input(
            &s.id,
            UserInputResponse {
                request_id: "q1".into(),
                answers: Default::default(),
                declined: true,
            },
        )
        .await
        .is_err());
}

#[tokio::test]
async fn answers_to_secret_questions_stay_out_of_the_log() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "a secret question".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingInput).await;
    let mut answers = std::collections::HashMap::new();
    answers.insert("pw".to_string(), vec!["hunter2".to_string()]);
    m.respond_input(
        &s.id,
        UserInputResponse {
            request_id: "q1".into(),
            answers,
            declined: false,
        },
    )
    .await
    .unwrap();
    // The event loop stores events after the call returns.
    let mut resolved = None;
    for _ in 0..200 {
        resolved = m
            .history(&s.id, 0, 1000)
            .unwrap()
            .into_iter()
            .find_map(|e| match e.event {
                Event::UserInputResolved { response, .. } => Some(response),
                _ => None,
            });
        if resolved.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let resolved = resolved.expect("resolved event stored");
    assert_eq!(resolved.answers["pw"], vec!["(hidden)".to_string()]);
    assert!(m.pending().1.is_empty());
}

#[tokio::test]
async fn turns_a_resumed_agent_replays_are_not_news() {
    let (m, knobs) = setup_with_knobs();
    knobs.lock().replay_failed_turn = true;
    let (id, _send) = session_with_sink(&m, &knobs).await;
    m.send(
        &id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &id, Some(Attention::Done)).await;
    m.stop(&id).await.unwrap();
    m.mark_seen(&id).unwrap();
    // Resuming replays the failed turn first; counted, it would outlast the new one.
    m.send(
        &id,
        Input {
            text: "again".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &id, Some(Attention::Done)).await;
}

#[tokio::test]
async fn an_agent_that_fails_to_start_is_marked_failed() {
    let (m, knobs) = setup_with_knobs();
    knobs.lock().fail_start = true;
    let dir = tempfile::tempdir().unwrap();
    let err = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await;
    assert!(err.is_err());
    let s = &m.list_sessions()[0];
    assert_eq!(
        (s.status, s.attention),
        (SessionStatus::Error, Some(Attention::Failed))
    );
}

#[tokio::test]
async fn an_agent_killed_because_it_was_asked_to_stop_has_not_failed() {
    let (m, knobs) = setup_with_knobs();
    knobs.lock().exit_on_stop = Some("killed after the grace period".into());
    let (id, _send) = session_with_sink(&m, &knobs).await;
    m.send(
        &id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &id, Some(Attention::Done)).await;
    m.mark_seen(&id).unwrap();
    m.stop(&id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let s = m.get_session(&id).unwrap();
    assert_eq!(
        (s.status, s.attention, s.last_error),
        (SessionStatus::Idle, None, None)
    );
    // The flag is used up: a crash of the next agent is a failure again.
    m.send(
        &id,
        Input {
            text: "crash".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_attention(&m, &id, Some(Attention::Failed)).await;
}

/// A store that takes its time writing sessions, so overlapping writes interleave.
#[derive(Default)]
struct SlowStore {
    inner: MemoryStore,
    writes: std::sync::atomic::AtomicU64,
}

impl Store for SlowStore {
    fn upsert_session(&self, session: &Session) -> anyhow::Result<()> {
        let n = self
            .writes
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        std::thread::sleep(Duration::from_micros(300 * (n % 3)));
        self.inner.upsert_session(session)
    }
    fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        self.inner.delete_session(id)
    }
    fn list_sessions(&self) -> anyhow::Result<Vec<Session>> {
        self.inner.list_sessions()
    }
    fn append_event(&self, session_id: &str, event: &Event) -> anyhow::Result<u64> {
        self.inner.append_event(session_id, event)
    }
    fn events(
        &self,
        session_id: &str,
        after_seq: u64,
        limit: usize,
    ) -> anyhow::Result<Vec<StoredEvent>> {
        self.inner.events(session_id, after_seq, limit)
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
    fn save_scrollback(&self, session_id: &str, data: &[u8]) -> anyhow::Result<()> {
        self.inner.save_scrollback(session_id, data)
    }
    fn load_scrollback(&self, session_id: &str) -> anyhow::Result<Option<Vec<u8>>> {
        self.inner.load_scrollback(session_id)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn changes_made_at_once_are_all_stored_and_announced_in_order() {
    let store = Arc::new(SlowStore::default());
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(store.clone(), vec![provider], None);
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut rx = m.subscribe();
    for round in 0..20 {
        // Two changes to the session at the same moment: a rename and a pin.
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = (0..2)
            .map(|t| {
                let (m, id, barrier) = (m.clone(), s.id.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    if t == 0 {
                        m.rename(&id, &format!("title {round}")).unwrap();
                    } else {
                        m.set_pinned(&id, round % 2 == 0).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let live = m.get_session(&s.id).unwrap();
        assert_eq!(
            (live.title.clone(), live.pinned),
            (format!("title {round}"), round % 2 == 0)
        );
        let stored = store
            .list_sessions()
            .unwrap()
            .into_iter()
            .find(|x| x.id == s.id)
            .unwrap();
        assert_eq!(stored, live, "round {round}: the store holds a stale copy");
        let mut announced = None;
        while let Ok(ev) = rx.try_recv() {
            if let Event::SessionUpdated { session } = ev {
                announced = Some(session);
            }
        }
        assert_eq!(
            announced.as_ref(),
            Some(&live),
            "round {round}: the app was told a stale copy"
        );
    }
}

/// Every directory is its own repository, except `not-a-repo` directories.
struct DirRepos;

impl WorktreeBackend for DirRepos {
    fn create(&self, _cwd: &str, _opts: &WorktreeOpts) -> anyhow::Result<WorktreeInfo> {
        anyhow::bail!("unused")
    }
    fn remove(&self, _info: &WorktreeInfo) -> anyhow::Result<()> {
        Ok(())
    }
    fn repo_root(&self, cwd: &str) -> Option<String> {
        (!cwd.ends_with("not-a-repo")).then(|| cwd.to_string())
    }
}

#[tokio::test]
async fn groups_are_remembered_with_their_repositories() {
    let store = Arc::new(MemoryStore::default());
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(store.clone(), vec![provider], Some(Arc::new(DirRepos)));
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let plain = tempfile::tempdir().unwrap();
    let plain_dir = plain.path().join("not-a-repo");
    std::fs::create_dir(&plain_dir).unwrap();
    let (a, b, plain) = (
        a.path().to_string_lossy().to_string(),
        b.path().to_string_lossy().to_string(),
        plain_dir.to_string_lossy().to_string(),
    );
    let create = |cwd: &str, group: Option<&str>| {
        let m = m.clone();
        let opts = CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.into(),
            group: group.map(Into::into),
            ..Default::default()
        };
        async move { m.create_session(opts).await.unwrap() }
    };

    let s1 = create(&a, Some("backend")).await;
    create(&plain, Some("backend")).await;
    let groups = m.list_groups().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].name, "backend");
    assert_eq!(
        groups[0]
            .repos
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        vec![a.as_str()],
        "only repositories are linked"
    );
    assert_eq!(m.group_for_dir(&a).unwrap().as_deref(), Some("backend"));
    assert_eq!(m.group_for_dir(&b).unwrap(), None);
    assert_eq!(m.group_for_dir(&plain).unwrap(), None);

    // The group outlives its sessions.
    for s in m.list_sessions() {
        m.delete(&s.id, false).await.unwrap();
    }
    assert_eq!(m.list_groups().unwrap().len(), 1);
    assert_eq!(m.group_for_dir(&a).unwrap().as_deref(), Some("backend"));

    // The repository's most recent group wins.
    let s2 = create(&a, None).await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    m.set_group(&s2.id, Some("frontend".into())).unwrap();
    assert_eq!(m.group_for_dir(&a).unwrap().as_deref(), Some("frontend"));
    assert_ne!(s1.id, s2.id);

    // Deleting a group forgets it and ungroups its sessions.
    m.delete_group("frontend").unwrap();
    assert_eq!(m.get_session(&s2.id).unwrap().group, None);
    assert_eq!(
        m.list_groups()
            .unwrap()
            .iter()
            .map(|g| g.name.as_str())
            .collect::<Vec<_>>(),
        vec!["backend"]
    );
    assert_eq!(m.group_for_dir(&a).unwrap().as_deref(), Some("backend"));

    // Blank names are not groups.
    m.set_group(&s2.id, Some("  ".into())).unwrap();
    assert_eq!(m.list_groups().unwrap().len(), 1);
}

#[tokio::test]
async fn restore_registers_groups_of_existing_sessions() {
    let store = Arc::new(MemoryStore::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let mut s = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Terminal,
        cwd: cwd.clone(),
        group: Some("legacy".into()),
        ..Default::default()
    });
    s.status = SessionStatus::Exited;
    store.upsert_session(&s).unwrap();
    let m = Manager::new(store.clone(), vec![], Some(Arc::new(DirRepos)));
    m.restore().unwrap();
    let groups = m.list_groups().unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].repos[0].path, cwd);
    assert_eq!(groups[0].repos[0].last_used, s.last_activity);
}

fn orchestrator_setup() -> (Manager, Calls, Arc<FakeProvider>) {
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![provider.clone()],
        None,
    );
    (m, provider.calls.clone(), provider)
}

fn sent_reports(calls: &Calls) -> Vec<String> {
    calls
        .lock()
        .iter()
        .filter(|c| c.starts_with("send:[Aura] Worker report"))
        .cloned()
        .collect()
}

#[tokio::test]
async fn orchestrators_get_tools_and_workers_report_back() {
    let (m, calls, provider) = orchestrator_setup();
    m.enable_orchestration("/opt/aura/aura".into(), "/data".into());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            title: Some("Lead".into()),
            group: Some("proj".into()),
            permission_mode: Some("acceptEdits".into()),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    // The orchestrator starts with the tools and is told how to use them.
    let mcp = provider.mcp.lock()[0].clone();
    assert_eq!(mcp.len(), 1);
    assert_eq!(mcp[0].command, "/opt/aura/aura");
    let token = m.session_token(&orch.id);
    assert_eq!(
        mcp[0].args,
        vec![
            "mcp",
            "--data-dir",
            "/data",
            "--orchestrator",
            orch.id.as_str(),
            "--token",
            token.as_str()
        ]
    );
    // The token acts for this orchestrator alone, and only while it is one.
    assert_eq!(
        m.session_for_token(&token).as_deref(),
        Some(orch.id.as_str())
    );
    assert_eq!(m.session_token(&orch.id), token, "one token per session");
    let prompt = provider.prompts.lock()[0].clone().unwrap();
    assert!(prompt.contains("You are an orchestrator"), "{prompt}");
    assert!(prompt.contains(FORMAT_PROMPT), "{prompt}");
    assert!(prompt.contains(&orch.id), "{prompt}");

    // Only orchestrators start workers.
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            ..Default::default()
        })
        .await
        .unwrap();
    // A plain session: the mods' tools only.
    let pmcp = provider.mcp.lock().last().cloned().unwrap();
    assert_eq!(pmcp[0].args[3..5], ["--session", plain.id.as_str()]);
    assert_eq!(
        m.token_scope(&pmcp[0].args[6]),
        Some((plain.id.clone(), TokenScope::ModTools))
    );
    assert!(m
        .start_worker(
            &plain.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "x".into(),
                ..Default::default()
            }
        )
        .await
        .is_err());

    let worker = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "build it".into(),
                title: Some("Builder".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(worker.orchestrator_id.as_deref(), Some(orch.id.as_str()));
    assert_eq!(
        worker.group.as_deref(),
        Some("proj"),
        "workers join the orchestrator's group"
    );
    assert_eq!(
        worker.permission_mode.as_deref(),
        Some("acceptEdits"),
        "same agent inherits the mode"
    );
    assert!(calls.lock().iter().any(|c| c == "send:build it"));
    // Workers get only the mods' tools, with a token for those alone, and
    // know who they work for.
    let wmcp = provider.mcp.lock().last().cloned().unwrap();
    let wtoken = m.mod_tools_token(&worker.id);
    assert_eq!(
        wmcp[0].args,
        [
            "mcp",
            "--data-dir",
            "/data",
            "--session",
            worker.id.as_str(),
            "--token",
            wtoken.as_str()
        ]
    );
    assert_eq!(
        m.token_scope(&wtoken),
        Some((worker.id.clone(), TokenScope::ModTools))
    );
    assert_eq!(
        m.token_scope(&token),
        Some((orch.id.clone(), TokenScope::Session))
    );
    let wprompt = provider.prompts.lock().last().cloned().flatten().unwrap();
    assert!(
        wprompt.contains("You are a worker") && wprompt.contains("\"Lead\""),
        "{wprompt}"
    );
    assert!(wprompt.contains(FORMAT_PROMPT), "{wprompt}");

    // The worker's turn ends; the idle orchestrator is told, with the reply.
    wait_status(&m, &worker.id, SessionStatus::Idle).await;
    for _ in 0..100 {
        if !sent_reports(&calls).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let reports = sent_reports(&calls);
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(
        reports[0].contains("Builder")
            && reports[0].contains(&worker.id)
            && reports[0].contains("hello"),
        "{}",
        reports[0]
    );

    // Workers are found by id prefix or title, and only among one's own.
    assert_eq!(m.worker(&orch.id, &worker.id[..6]).unwrap().id, worker.id);
    assert_eq!(m.worker(&orch.id, "Builder").unwrap().id, worker.id);
    assert!(m.worker(&orch.id, &plain.id).is_err());
    let transcript = m.worker_transcript(&orch.id, "Builder", 1).unwrap();
    assert!(
        transcript.contains("build it") && transcript.contains("hello"),
        "{transcript}"
    );
    let listed = m.worker_reports(&orch.id).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].last_reply.as_deref(), Some("hello"));

    // Deleting the orchestrator deletes its worker; the plain session stays.
    m.delete(&orch.id, false).await.unwrap();
    assert!(m.get_session(&worker.id).is_err());
    assert!(m.get_session(&plain.id).is_ok());
}

async fn wait_native_id(m: &Manager, id: &str) {
    for _ in 0..100 {
        if m.get_session(id).unwrap().native_id.is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("no native id");
}

#[tokio::test]
async fn orchestrators_need_no_folder_and_name_one_for_each_worker() {
    let (m, calls, provider) = orchestrator_setup();
    let data = tempfile::tempdir().unwrap();
    let base = data.path().join("orchestrators");
    m.enable_orchestrator_dirs(base.clone());
    let repo = tempfile::tempdir().unwrap();
    let repo = repo.path().to_string_lossy().to_string();

    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(orch.folderless);
    assert_eq!(orch.cwd, base.join(&orch.id).to_string_lossy());
    assert!(std::path::Path::new(&orch.cwd).is_dir());
    assert_eq!(orch.title, "claude · orchestrator");
    let prompt = provider.prompts.lock()[0].clone().unwrap();
    assert!(
        prompt.contains("You belong to no folder") && prompt.contains("list_projects"),
        "{prompt}"
    );

    // Its workers need a folder, named in full.
    let spec = |cwd: Option<&str>| WorkerSpec {
        agent: "claude".into(),
        prompt: "build it".into(),
        cwd: cwd.map(Into::into),
        ..Default::default()
    };
    let err = m.start_worker(&orch.id, spec(None)).await.unwrap_err();
    assert!(err.to_string().contains("`cwd` is required"), "{err}");
    let err = m
        .start_worker(&orch.id, spec(Some("sub")))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("absolute path"), "{err}");
    let worker = m.start_worker(&orch.id, spec(Some(&repo))).await.unwrap();
    assert_eq!(worker.cwd, repo);
    assert!(!worker.folderless);
    assert!(calls.lock().iter().any(|c| c == "send:build it"));

    // Other sessions still belong to a folder, and it cannot leave its role.
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!plain.folderless && !std::path::Path::new(&plain.cwd).starts_with(&base));
    assert!(m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            orchestrator: true,
            worktree: Some(WorktreeOpts {
                branch: "b".into(),
                base: None,
                path: None,
            }),
            ..Default::default()
        })
        .await
        .is_err());
    assert!(m.set_orchestrator(&orch.id, false).await.is_err());

    // A fork resumes in the same directory, which goes with the last of them.
    wait_native_id(&m, &orch.id).await;
    let fork = m.fork(&orch.id).await.unwrap();
    assert!(fork.folderless && fork.orchestrator);
    assert_eq!(fork.cwd, orch.cwd);
    m.delete(&orch.id, false).await.unwrap();
    assert!(
        m.get_session(&worker.id).is_err(),
        "its worker went with it"
    );
    assert!(std::path::Path::new(&orch.cwd).is_dir());
    m.delete(&fork.id, false).await.unwrap();
    assert!(!std::path::Path::new(&orch.cwd).exists());
    assert!(
        std::path::Path::new(&repo).is_dir(),
        "the worker's folder is the user's"
    );
}

#[tokio::test]
async fn folderless_orchestrators_restore_with_their_directory() {
    let store = Arc::new(MemoryStore::default());
    let data = tempfile::tempdir().unwrap();
    let dir = data.path().join("orchestrators").join("gone");
    let mut s = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: dir.to_string_lossy().to_string(),
        orchestrator: true,
        ..Default::default()
    });
    s.folderless = true;
    store.upsert_session(&s).unwrap();
    // Saved before orchestrators could lack a folder: one with a folder.
    let old = r#"{"id":"old","provider":"claude","native_id":null,"cwd":"/tmp","worktree":null,"title":"Lead","group":null,"status":"idle","mode":"structured","model":null,"effort":null,"permission_mode":null,"sandbox_mode":null,"command":null,"created_at":"2026-01-01T00:00:00Z","last_activity":"2026-01-01T00:00:00Z","archived":false,"pinned":false,"usage":{"input_tokens":0,"output_tokens":0,"cached_input_tokens":0,"total_cost_usd":null,"context_window":null,"context_used":null},"last_error":null,"pending_count":0,"exit_code":null,"orchestrator":true}"#;
    store
        .upsert_session(&serde_json::from_str::<Session>(old).unwrap())
        .unwrap();
    let m = Manager::new(store, vec![], None);
    m.enable_orchestrator_dirs(data.path().join("orchestrators"));
    m.restore().unwrap();
    assert!(dir.is_dir());
    let old = m.get_session("old").unwrap();
    assert!(old.orchestrator && !old.folderless && old.cwd == "/tmp");
}

#[tokio::test]
async fn orchestrators_delete_only_their_own_workers() {
    let (m, _calls, _provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let lead = |title: &str| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: cwd.clone(),
        title: Some(title.into()),
        orchestrator: true,
        ..Default::default()
    };
    let a = m.create_session(lead("A")).await.unwrap();
    let b = m.create_session(lead("B")).await.unwrap();
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            ..Default::default()
        })
        .await
        .unwrap();
    let spec = |title: &str| WorkerSpec {
        agent: "claude".into(),
        prompt: "work".into(),
        title: Some(title.into()),
        ..Default::default()
    };
    let wa = m.start_worker(&a.id, spec("a's worker")).await.unwrap();
    let wb = m.start_worker(&b.id, spec("b's worker")).await.unwrap();

    for other in [&wb.id, &plain.id, &a.id, &b.id] {
        let err = m.delete_worker(&a.id, other).await.unwrap_err();
        assert!(
            err.to_string().contains("no worker of this orchestrator"),
            "{err}"
        );
    }
    assert!(
        m.delete_worker(&plain.id, &wa.id).await.is_err(),
        "only orchestrators delete"
    );
    assert_eq!(m.list_sessions().len(), 5, "nothing was deleted");

    let deleted = m.delete_worker(&a.id, "a's worker").await.unwrap();
    assert_eq!(
        deleted.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![wa.id.as_str()]
    );
    assert!(m.get_session(&wa.id).is_err());
    for kept in [&a.id, &b.id, &wb.id, &plain.id] {
        assert!(m.get_session(kept).is_ok());
    }
    assert!(m.worker_reports(&a.id).unwrap().is_empty());
}

#[tokio::test]
async fn deleting_an_orchestrator_deletes_every_session_under_it() {
    let store = Arc::new(MemoryStore::default());
    let session = |id: &str, orchestrator: bool, under: Option<&str>| {
        let mut s = Session::new(&CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            orchestrator,
            orchestrator_id: under.map(Into::into),
            ..Default::default()
        });
        s.id = id.into();
        s
    };
    let mut archived = session("archived", false, Some("lead"));
    archived.archived = true;
    for s in [
        session("lead", true, None),
        session("w1", false, Some("lead")),
        session("sub", true, Some("lead")),
        session("w2", false, Some("sub")),
        archived,
        session("other", true, None),
        session("w3", false, Some("other")),
        session("plain", false, None),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let mut rx = m.subscribe();

    m.delete("lead", false).await.unwrap();
    let mut left: Vec<String> = m.list_sessions().into_iter().map(|s| s.id).collect();
    left.sort();
    assert_eq!(left, vec!["other", "plain", "w3"]);
    let mut stored: Vec<String> = store
        .list_sessions()
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    stored.sort();
    assert_eq!(stored, left);
    let removed: Vec<String> = drain(&mut rx)
        .await
        .into_iter()
        .filter_map(|e| match e {
            Event::SessionRemoved { session_id } => Some(session_id),
            _ => None,
        })
        .collect();
    assert_eq!(removed.len(), 5, "{removed:?}");
    assert_eq!(removed[0], "lead", "the orchestrator goes first");
    let at = |id: &str| removed.iter().position(|r| r == id).unwrap();
    assert!(at("sub") < at("w2"));

    // A worker goes alone.
    m.delete("w3", false).await.unwrap();
    assert!(m.get_session("other").is_ok());
}

#[tokio::test]
async fn orchestrators_see_the_folders_and_repositories_aura_knows() {
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![provider],
        Some(Arc::new(DirRepos)),
    );
    let data = tempfile::tempdir().unwrap();
    m.enable_orchestrator_dirs(data.path().join("orchestrators"));
    let repo = tempfile::tempdir().unwrap();
    let plain = tempfile::tempdir().unwrap();
    let plain_dir = plain.path().join("not-a-repo");
    std::fs::create_dir(&plain_dir).unwrap();
    let (repo, plain) = (
        repo.path().to_string_lossy().to_string(),
        plain_dir.to_string_lossy().to_string(),
    );
    let create = |cwd: &str, group: Option<&str>, orchestrator: bool| {
        let m = m.clone();
        let opts = CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.into(),
            group: group.map(Into::into),
            orchestrator,
            ..Default::default()
        };
        async move { m.create_session(opts).await.unwrap() }
    };
    create(&repo, Some("backend"), false).await;
    create(&repo, None, false).await;
    tokio::time::sleep(Duration::from_millis(5)).await;
    create(&plain, None, false).await;
    create("", None, true).await;

    let projects = m.projects().unwrap();
    assert_eq!(
        projects
            .iter()
            .map(|p| (p.path.as_str(), p.repo, p.sessions))
            .collect::<Vec<_>>(),
        vec![(plain.as_str(), false, 1), (repo.as_str(), true, 2)],
        "most recent first, without the orchestrator's own directory"
    );
    assert_eq!(projects[1].groups, vec!["backend"]);
    let text = describe_projects(&projects);
    assert!(
        text.contains(&format!(
            "`{repo}` (git repository) · 2 sessions · group backend"
        )),
        "{text}"
    );
}

#[tokio::test]
async fn a_busy_orchestrator_gets_reports_once_it_is_free_and_not_for_what_it_waited_on() {
    let (m, calls, _provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    // Without the `aura` binary there are no tools, and the prompt says so.
    let prompt = m.instructions_for(&orch).unwrap();
    assert!(
        prompt.contains("could not give you the `aura` tools"),
        "{prompt}"
    );

    // The orchestrator is mid-turn (the fake waits on an approval).
    m.send(
        &orch.id,
        Input {
            text: "please approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &orch.id, SessionStatus::WaitingApproval).await;

    let a = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "task a".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let waited = m
        .wait_workers(
            &orch.id,
            std::slice::from_ref(&a.id),
            false,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert!(!waited.timed_out);
    assert_eq!(waited.workers[0].last_reply.as_deref(), Some("hello"));

    let b = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "task b".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    wait_status(&m, &b.id, SessionStatus::Idle).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(
        sent_reports(&calls).is_empty(),
        "nothing is delivered while the orchestrator works"
    );

    // Its turn ends: one report, for the worker it did not wait on.
    m.respond_approval(
        &orch.id,
        "ap1",
        ApprovalDecision {
            option: ApprovalOption::Accept,
            updated_input: None,
            message: None,
        },
    )
    .await
    .unwrap();
    for _ in 0..100 {
        if !sent_reports(&calls).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let reports = sent_reports(&calls);
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(
        reports[0].contains(&b.id) && !reports[0].contains(&a.id),
        "{}",
        reports[0]
    );

    // Waiting on a worker that is done returns at once; a timeout is reported.
    let r = m
        .wait_workers(&orch.id, &[], true, Duration::from_millis(50))
        .await
        .unwrap();
    assert!(!r.timed_out && r.workers.len() == 2);

    // Turning orchestration off detaches the workers.
    let off = m.set_orchestrator(&orch.id, false).await.unwrap();
    assert!(!off.orchestrator);
    assert_eq!(m.get_session(&a.id).unwrap().orchestrator_id, None);
}

#[tokio::test]
async fn aura_messages_wait_until_the_session_is_free() {
    let (m, calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    // Waiting on an approval, it is not free.
    m.send(
        &s.id,
        Input {
            text: "please approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::WaitingApproval).await;
    assert!(!m.send_when_free(&s.id, "from aura".into()).await.unwrap());
    assert!(!calls.lock().iter().any(|c| c == "send:from aura"));

    m.respond_approval(
        &s.id,
        "ap1",
        ApprovalDecision {
            option: ApprovalOption::Accept,
            updated_input: None,
            message: None,
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::Idle).await;
    assert!(m.send_when_free(&s.id, "from aura".into()).await.unwrap());
    assert!(calls.lock().iter().any(|c| c == "send:from aura"));
    let mut reply = None;
    for _ in 0..100 {
        reply = m.last_reply(&s.id);
        if reply.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(reply.as_deref(), Some("hello"));
    assert!(m.send_when_free("nope", "x".into()).await.is_err());
}

#[tokio::test]
async fn a_note_shows_in_the_chat_without_starting_a_turn() {
    let (m, calls, _starts, store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    m.post_note(
        &s.id,
        "Pull request update",
        "Checks passed on o/r#1",
        Some(("pull-requests", "Pull requests")),
    )
    .unwrap();
    let mut note = None;
    for _ in 0..100 {
        note = store
            .events(&s.id, 0, usize::MAX)
            .unwrap()
            .into_iter()
            .find_map(|e| match e.event {
                Event::ItemCompleted { item, .. } if item.kind == ItemKind::System => Some(item),
                _ => None,
            });
        if note.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let note = note.expect("the note is stored with the session");
    assert_eq!(
        note.title.as_deref(),
        Some("Pull requests: Pull request update")
    );
    assert_eq!(note.data["mod"]["id"], "pull-requests");
    assert_eq!(note.text, "Checks passed on o/r#1");
    assert_eq!(note.data["note"], true);
    assert_eq!(note.turn_id, None);
    assert!(
        calls.lock().iter().all(|c| !c.starts_with("send:")),
        "the agent is not sent anything"
    );
    assert_eq!(m.get_session(&s.id).unwrap().status, SessionStatus::Idle);
    assert!(m.post_note("nope", "x", "y", None).is_err());
}

#[tokio::test]
async fn sent_images_are_kept_and_shown_on_the_user_message() {
    let (m, _calls, _starts, _store) = setup();
    let data = tempfile::tempdir().unwrap();
    m.enable_attachments(data.path().join("attachments"));
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let mut rx = m.subscribe();
    m.send(
        &s.id,
        Input {
            text: "look at this".into(),
            images: vec![ImageInput {
                data: Some("iVBORw0K".into()),
                media_type: Some("image/png".into()),
                name: Some("shot.png".into()),
                thumbnail: Some("data:image/png;base64,AAAA".into()),
                width: Some(800),
                height: Some(600),
                original_width: Some(4000),
                original_height: Some(3000),
                ..Default::default()
            }],
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::Idle).await;
    let evs = drain(&mut rx).await;
    let user = evs
        .iter()
        .find_map(|e| match e {
            Event::ItemCompleted { item, .. } if item.kind == ItemKind::UserMessage => {
                Some(item.clone())
            }
            _ => None,
        })
        .unwrap();
    let att = &user.data["attachments"][0];
    assert_eq!(att["name"], "shot.png");
    assert_eq!(att["width"], 800);
    assert_eq!(att["original_width"], 4000);
    assert_eq!(att["thumbnail"], "data:image/png;base64,AAAA");
    let id = att["id"].as_str().unwrap();
    assert_eq!(
        m.attachment(&s.id, id).unwrap(),
        ("iVBORw0K".to_string(), "image/png".to_string())
    );
    // Stored history carries them too, and ids cannot leave the directory.
    let hist = m.history(&s.id, 0, 100).unwrap();
    assert!(hist.iter().any(|e| matches!(&e.event, Event::ItemCompleted { item, .. } if item.data["attachments"][0]["id"] == id)));
    assert!(m.attachment(&s.id, "../aura.db").is_err());
    assert!(m.attachment("..", id).is_err());

    // A later message without images gets none.
    m.send(
        &s.id,
        Input {
            text: "look at this".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &s.id, SessionStatus::Idle).await;
    let evs = drain(&mut rx).await;
    assert!(evs.iter().any(|e| matches!(e, Event::ItemCompleted { item, .. } if item.kind == ItemKind::UserMessage && item.data.get("attachments").is_none())));

    m.delete(&s.id, false).await.unwrap();
    assert!(!data.path().join("attachments").join(&s.id).exists());
}

#[tokio::test]
async fn terminal_sessions_refuse_images() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            mode: Some(SessionMode::Terminal),
            ..Default::default()
        })
        .await
        .unwrap();
    let input = Input {
        text: "x".into(),
        images: vec![ImageInput {
            data: Some("AA==".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    assert!(m
        .send(&s.id, input)
        .await
        .unwrap_err()
        .to_string()
        .contains("cannot take images"));
}

#[tokio::test]
async fn only_aura_names_an_orchestrators_directory_and_only_it_is_removed() {
    let (m, _calls, _provider) = orchestrator_setup();
    let data = tempfile::tempdir().unwrap();
    let base = data.path().join("orchestrators");
    m.enable_orchestrator_dirs(base.clone());
    let victim = data.path().join("victim");
    std::fs::create_dir(&victim).unwrap();
    std::fs::write(victim.join("keep"), "x").unwrap();
    let opts = |cwd: String, orchestrator: bool| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd,
        orchestrator,
        ..Default::default()
    };
    let own = m.create_session(opts(String::new(), true)).await.unwrap();

    // A path through the base directory is an ordinary folder, not Aura's.
    let sneaky = format!("{}/../victim", base.display());
    let lead = m.create_session(opts(sneaky.clone(), true)).await.unwrap();
    assert!(!lead.folderless);
    m.delete(&lead.id, false).await.unwrap();
    assert!(victim.join("keep").exists());

    // Nothing else may work in the base directory or in an orchestrator's own.
    for cwd in [
        own.cwd.clone(),
        format!("{}/..", own.cwd),
        base.to_string_lossy().into(),
    ] {
        for orchestrator in [false, true] {
            let err = m
                .create_session(opts(cwd.clone(), orchestrator))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("where Aura keeps"), "{cwd}: {err}");
        }
        let err = m
            .start_worker(
                &own.id,
                WorkerSpec {
                    agent: "claude".into(),
                    prompt: "x".into(),
                    cwd: Some(cwd.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("where Aura keeps"), "{cwd}: {err}");
    }

    // Stored ones pointing elsewhere are neither made nor removed.
    let store = Arc::new(MemoryStore::default());
    for (id, cwd) in [
        ("up", format!("{}/..", base.display())),
        ("over", sneaky.clone()),
        ("new", format!("{}/../made-up", base.display())),
    ] {
        let mut s = Session::new(&opts(cwd, true));
        s.id = id.into();
        s.folderless = true;
        store.upsert_session(&s).unwrap();
    }
    let restored = Manager::new(store, vec![], None);
    restored.enable_orchestrator_dirs(base.clone());
    restored.restore().unwrap();
    assert!(!data.path().join("made-up").exists());
    for id in ["up", "over", "new"] {
        restored.delete(id, false).await.unwrap();
    }
    assert!(victim.join("keep").exists() && base.is_dir());
    assert!(std::path::Path::new(&own.cwd).is_dir());
}

/// Records the worktrees it makes and removes; each lives in a fresh directory.
#[derive(Default)]
struct Worktrees {
    dirs: Mutex<Vec<tempfile::TempDir>>,
    removed: Mutex<Vec<String>>,
}

impl WorktreeBackend for Worktrees {
    fn create(&self, cwd: &str, opts: &WorktreeOpts) -> anyhow::Result<WorktreeInfo> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().to_string_lossy().to_string();
        self.dirs.lock().push(dir);
        Ok(WorktreeInfo {
            repo_root: cwd.into(),
            path,
            branch: opts.branch.clone(),
            base_ref: None,
        })
    }
    fn remove(&self, info: &WorktreeInfo) -> anyhow::Result<()> {
        self.removed.lock().push(info.branch.clone());
        Ok(())
    }
}

#[tokio::test]
async fn removing_an_orchestrators_worktree_leaves_its_workers_theirs() {
    let worktrees = Arc::new(Worktrees::default());
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![provider],
        Some(worktrees.clone()),
    );
    let repo = tempfile::tempdir().unwrap();
    let repo = repo.path().to_string_lossy().to_string();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: repo.clone(),
            orchestrator: true,
            worktree: Some(WorktreeOpts {
                branch: "lead".into(),
                base: None,
                path: None,
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    for branch in ["one", "two"] {
        m.start_worker(
            &lead.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "work".into(),
                cwd: Some(repo.clone()),
                branch: Some(branch.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    }
    m.delete(&lead.id, true).await.unwrap();
    assert!(m.list_sessions().is_empty());
    assert_eq!(*worktrees.removed.lock(), vec!["lead"]);
}

#[tokio::test]
async fn a_title_two_workers_share_names_neither() {
    let (m, calls, _provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let mut twins = vec![];
    for _ in 0..2 {
        let w = m
            .start_worker(
                &lead.id,
                WorkerSpec {
                    agent: "claude".into(),
                    prompt: "work".into(),
                    title: Some("Same".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        twins.push(w.id);
    }
    let ambiguous = |e: anyhow::Error| {
        let e = e.to_string();
        assert!(
            e.contains("2 workers are titled `Same`")
                && twins.iter().all(|t| e.contains(t.as_str())),
            "{e}"
        );
    };
    ambiguous(m.delete_worker(&lead.id, "Same").await.unwrap_err());
    ambiguous(
        m.message_worker(&lead.id, "Same", "hi".into())
            .await
            .unwrap_err(),
    );
    ambiguous(m.worker_transcript(&lead.id, "Same", 1).unwrap_err());
    ambiguous(m.stop_worker(&lead.id, "Same").await.unwrap_err());
    ambiguous(m.interrupt_worker(&lead.id, "Same").await.unwrap_err());
    ambiguous(
        m.wait_workers(&lead.id, &["Same".into()], false, Duration::from_millis(10))
            .await
            .unwrap_err(),
    );
    assert!(!calls.lock().iter().any(|c| c == "send:hi"));
    assert_eq!(m.list_sessions().len(), 3);
    // The id still names one.
    m.delete_worker(&lead.id, &twins[0]).await.unwrap();
    assert_eq!(m.worker(&lead.id, "Same").unwrap().id, twins[1]);
}

#[tokio::test]
async fn deleting_an_orchestrator_skips_a_worker_deleted_meanwhile() {
    let (m, knobs) = setup_with_knobs();
    let dir = tempfile::tempdir().unwrap();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let mut workers = vec![];
    for _ in 0..2 {
        let w = m
            .start_worker(
                &lead.id,
                WorkerSpec {
                    agent: "claude".into(),
                    prompt: "work".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        workers.push(w.id);
    }
    knobs.lock().slow_stop = Some(lead.id.clone());
    // The orchestrator deletes a worker while the user deletes the orchestrator:
    // the worker is gone by the time the orchestrator has stopped.
    let (all, one) = tokio::join!(
        m.delete(&lead.id, false),
        m.delete_worker(&lead.id, &workers[0])
    );
    all.unwrap();
    one.unwrap();
    assert!(m.list_sessions().is_empty(), "{:?}", m.list_sessions());
}

/// A store that cannot delete one session.
struct StuckSession {
    inner: MemoryStore,
    stuck: String,
}

impl Store for StuckSession {
    fn upsert_session(&self, s: &Session) -> anyhow::Result<()> {
        self.inner.upsert_session(s)
    }
    fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        if id == self.stuck {
            anyhow::bail!("disk full");
        }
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
async fn a_worker_that_cannot_be_deleted_does_not_keep_the_rest() {
    let store = Arc::new(StuckSession {
        inner: MemoryStore::default(),
        stuck: "w1".into(),
    });
    let session = |id: &str, orchestrator: bool, under: Option<&str>| {
        let mut s = Session::new(&CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            orchestrator,
            orchestrator_id: under.map(Into::into),
            ..Default::default()
        });
        s.id = id.into();
        s
    };
    for s in [
        session("lead", true, None),
        session("w1", true, Some("lead")),
        session("w1a", false, Some("w1")),
        session("w2", false, Some("lead")),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let err = m.delete("lead", false).await.unwrap_err().to_string();
    assert!(err.contains("w1") && err.contains("disk full"), "{err}");
    assert!(err.contains("kept with it: claude · tmp (w1a)"), "{err}");
    let mut left: Vec<Session> = m.list_sessions();
    left.sort_by(|a, b| a.id.cmp(&b.id));
    assert_eq!(
        left.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec!["w1", "w1a"]
    );
    assert_eq!(
        left[0].orchestrator_id, None,
        "detached from the deleted orchestrator"
    );
    assert_eq!(
        left[1].orchestrator_id.as_deref(),
        Some("w1"),
        "still under the orchestrator that stayed"
    );
    assert_eq!(store.list_sessions().unwrap().len(), 2);
}

#[tokio::test]
async fn an_orchestrator_that_cannot_be_deleted_keeps_its_workers() {
    let store = Arc::new(StuckSession {
        inner: MemoryStore::default(),
        stuck: "lead".into(),
    });
    for (id, orchestrator, under) in [
        ("lead", true, None),
        ("w1", true, Some("lead")),
        ("w1a", false, Some("w1")),
        ("plain", false, None),
    ] {
        let mut s = Session::new(&CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            orchestrator,
            orchestrator_id: under.map(Into::into),
            ..Default::default()
        });
        s.id = id.into();
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let err = m.delete("lead", false).await.unwrap_err().to_string();
    assert!(
        err.contains("(lead): disk full")
            && err.contains("kept with it: claude · tmp (w1), claude · tmp (w1a)"),
        "{err}"
    );
    assert_eq!(m.list_sessions().len(), 4, "nothing was deleted");
    assert_eq!(
        m.get_session("w1").unwrap().orchestrator_id.as_deref(),
        Some("lead")
    );
    assert_eq!(
        m.get_session("w1a").unwrap().orchestrator_id.as_deref(),
        Some("w1")
    );
}

#[tokio::test]
async fn a_message_while_the_first_agent_starts_waits_for_it_and_goes_to_it() {
    let knobs: Knobs = Default::default();
    let starts: Starts = Default::default();
    let calls: Calls = Default::default();
    let provider = Arc::new(FakeProvider {
        calls: calls.clone(),
        starts: starts.clone(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: knobs.clone(),
    });
    let m = Manager::new(Arc::new(MemoryStore::default()), vec![provider], None);
    let dir = tempfile::tempdir().unwrap();
    knobs.lock().slow_start = true;
    let mut rx = m.subscribe();
    let creating = {
        let m = m.clone();
        let cwd = dir.path().to_string_lossy().to_string();
        tokio::spawn(async move {
            m.create_session(CreateSessionOpts {
                provider: ProviderKind::Claude,
                cwd,
                ..Default::default()
            })
            .await
        })
    };
    // As soon as the session shows, while its agent still starts, a message comes.
    let id = loop {
        if let Event::SessionCreated { session } = rx.recv().await.unwrap() {
            break session.id;
        }
    };
    m.send(
        &id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    creating.await.unwrap().unwrap();
    wait_status(&m, &id, SessionStatus::Idle).await;
    assert_eq!(starts.lock().len(), 1, "one agent, which took the message");
    assert!(calls.lock().iter().any(|c| c == "send:hi"));
    // Its events still count: the next message's turn shows.
    knobs.lock().slow_start = false;
    m.send(
        &id,
        Input {
            text: "approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &id, SessionStatus::WaitingApproval).await;
    assert_eq!(starts.lock().len(), 1);
}

#[tokio::test]
async fn an_agent_started_for_a_session_deleted_meanwhile_is_stopped() {
    let (m, calls, provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    provider.knobs.lock().slow_start = true;
    let starting = m.start_worker(
        &lead.id,
        WorkerSpec {
            agent: "claude".into(),
            prompt: "task".into(),
            ..Default::default()
        },
    );
    let deleting = async {
        // The worker exists, its agent still starting.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(m.list_sessions().len(), 2);
        m.delete(&lead.id, false).await
    };
    let (started, deleted) = tokio::join!(starting, deleting);
    deleted.unwrap();
    let err = started.unwrap_err().to_string();
    assert!(err.contains("deleted while its agent started"), "{err}");
    assert!(m.list_sessions().is_empty());
    let stops = calls.lock().iter().filter(|c| *c == "stop").count();
    assert_eq!(stops, 2, "the orchestrator's agent and the worker's");
    assert!(!calls.lock().iter().any(|c| c == "send:task"));
}

#[tokio::test]
async fn a_worker_started_while_its_orchestrator_stops_orchestrating_is_left_on_its_own() {
    let (m, calls, provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    provider.knobs.lock().slow_start = true;
    let starting = m.start_worker(
        &lead.id,
        WorkerSpec {
            agent: "claude".into(),
            prompt: "task".into(),
            title: Some("Late".into()),
            ..Default::default()
        },
    );
    let demoting = async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        m.set_orchestrator(&lead.id, false).await
    };
    let (started, demoted) = tokio::join!(starting, demoting);
    demoted.unwrap();
    let err = started.unwrap_err().to_string();
    assert!(err.contains("stopped orchestrating"), "{err}");
    let worker = m
        .list_sessions()
        .into_iter()
        .find(|s| s.title == "Late")
        .expect("the worker is kept");
    assert_eq!(worker.orchestrator_id, None);
    assert!(m.get_session(&lead.id).is_ok());
    assert!(!calls.lock().iter().any(|c| c == "send:task"));
}

#[tokio::test]
async fn orchestrators_stay_in_the_structured_view_and_workers_need_one() {
    let (m, _calls, _provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let opts = |orchestrator: bool, mode: Option<SessionMode>| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: cwd.clone(),
        orchestrator,
        mode,
        ..Default::default()
    };
    let lead = m.create_session(opts(true, None)).await.unwrap();
    assert!(m
        .switch_mode(&lead.id, SessionMode::Terminal)
        .await
        .is_err());
    assert_eq!(
        m.get_session(&lead.id).unwrap().mode,
        SessionMode::Structured
    );
    assert!(m
        .create_session(opts(true, Some(SessionMode::Terminal)))
        .await
        .is_err());
    let tui = m
        .create_session(opts(false, Some(SessionMode::Terminal)))
        .await
        .unwrap();
    assert!(m.set_orchestrator(&tui.id, true).await.is_err());
    // A session can only report to an orchestrator that exists.
    let plain = m.create_session(opts(false, None)).await.unwrap();
    for to in [plain.id.as_str(), "gone"] {
        let mut o = opts(false, None);
        o.orchestrator_id = Some(to.into());
        assert!(m.create_session(o).await.is_err());
    }
}

async fn wait_reports(calls: &Calls, n: usize) {
    for _ in 0..100 {
        if sent_reports(calls).len() >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{} reports sent, want {n}", sent_reports(calls).len());
}

#[tokio::test]
async fn a_turn_on_a_report_marks_the_orchestrator_only_once_its_workers_are_done() {
    let (m, calls, provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let worker = |prompt: &str| WorkerSpec {
        agent: "claude".into(),
        prompt: prompt.into(),
        ..Default::default()
    };

    // The only worker stops: the turn on its report finishes the work.
    let b = m.start_worker(&orch.id, worker("task b")).await.unwrap();
    let b_sink = provider.knobs.lock().sink.clone().unwrap();
    wait_reports(&calls, 1).await;
    wait_status(&m, &orch.id, SessionStatus::Idle).await;
    wait_attention(&m, &orch.id, Some(Attention::Done)).await;
    assert!(sent_reports(&calls)[0].starts_with(&format!(
        "send:[Aura] Worker report. {}\n",
        prompts::AURA_MARK
    )));
    assert!(prompts::is_aura_message(
        sent_reports(&calls)[0].strip_prefix("send:").unwrap()
    ));

    // B works again while C stops. The turn on C's report is not news yet,
    // and it does not take away the news the user has not seen.
    let turn = Turn {
        id: "b2".into(),
        session_id: b.id.clone(),
        status: TurnStatus::Running,
        started_at: now(),
        ended_at: None,
        usage: None,
        error: None,
        stop_reason: None,
        iteration: None,
    };
    b_sink
        .send(Event::TurnStarted {
            session_id: b.id.clone(),
            turn: turn.clone(),
        })
        .unwrap();
    wait_status(&m, &b.id, SessionStatus::Running).await;
    m.start_worker(&orch.id, worker("task c")).await.unwrap();
    wait_reports(&calls, 2).await;
    wait_status(&m, &orch.id, SessionStatus::Idle).await;
    assert_eq!(
        m.get_session(&orch.id).unwrap().attention,
        Some(Attention::Done)
    );
    m.mark_seen(&orch.id).unwrap();
    m.start_worker(&orch.id, worker("task d")).await.unwrap();
    wait_reports(&calls, 3).await;
    wait_status(&m, &orch.id, SessionStatus::Idle).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(m.get_session(&orch.id).unwrap().attention, None);

    // B, the last one working, stops: now the orchestrator wants the user.
    b_sink
        .send(Event::TurnCompleted {
            session_id: b.id.clone(),
            turn: Turn {
                status: TurnStatus::Completed,
                ended_at: Some(now()),
                ..turn
            },
        })
        .unwrap();
    wait_reports(&calls, 4).await;
    wait_attention(&m, &orch.id, Some(Attention::Done)).await;
}

#[tokio::test]
async fn the_load_balancer_reaches_orchestrators_only_when_on_and_refuses_forbidden_models() {
    let (m, calls, provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let lead = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    // Off by default: the orchestrator's prompt is as before and any model goes.
    let lb = m.load_balancer().unwrap();
    assert!(!lb.enabled && lb.policy_is_default);
    let first = provider.prompts.lock()[0].clone().unwrap();
    assert!(!first.contains("## Load balancer"), "{first}");
    let worker = |model: &str| WorkerSpec {
        agent: "claude".into(),
        prompt: "do it".into(),
        model: Some(model.into()),
        effort: Some("low".into()),
        ..Default::default()
    };
    m.start_worker(&lead.id, worker("opus")).await.unwrap();

    // Rules saved while it is off change nothing, so nothing restarts.
    m.set_load_balancer(LoadBalancerUpdate {
        rules: "Be frugal.".into(),
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(!calls.lock().iter().any(|c| c == "stop"));

    // Turned on, it is kept, and the idle orchestrator restarts with it.
    let saved = m
        .set_load_balancer(LoadBalancerUpdate {
            enabled: true,
            policy: None,
            rules: "Always use Codex for Rust.".into(),
            prefer: vec!["codex".into()],
            avoid: vec!["opus".into()],
        })
        .await
        .unwrap();
    assert_eq!(m.load_balancer().unwrap(), saved);
    assert!(m
        .get_setting(aura_core::load_balancer::SETTING_KEY)
        .unwrap()
        .unwrap()
        .contains("Always use Codex for Rust."));
    assert!(calls.lock().iter().any(|c| c == "stop"));
    m.send(
        &lead.id,
        Input {
            text: "go".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let prompt = m
        .instructions_for(&m.get_session(&lead.id).unwrap())
        .unwrap();
    assert_eq!(
        provider.prompts.lock().last().cloned().flatten().as_deref(),
        Some(prompt.as_str())
    );
    let orchestrator = prompt.find("## You are an orchestrator").unwrap();
    let balancer = prompt.find("## Load balancer").unwrap();
    assert!(orchestrator < balancer, "{prompt}");
    assert!(prompt.contains(aura_core::load_balancer::DEFAULT_POLICY));
    assert!(prompt.ends_with("Always use Codex for Rust."), "{prompt}");

    // A forbidden model is refused; another starts, and workers get no policy.
    let err = m
        .start_worker(&lead.id, worker("claude-opus-4"))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("forbid `opus`"), "{err}");
    let ok = m.start_worker(&lead.id, worker("sonnet")).await.unwrap();
    let wprompt = m.instructions_for(&ok).unwrap();
    assert!(!wprompt.contains("Load balancer"), "{wprompt}");
    let listed = describe_workers(&m.worker_reports(&lead.id).unwrap());
    assert!(listed.contains("claude · sonnet · low"), "{listed}");

    // Off again, the orchestrator is back to its old prompt.
    m.set_load_balancer(LoadBalancerUpdate {
        enabled: false,
        ..Default::default()
    })
    .await
    .unwrap();
    let off = m
        .instructions_for(&m.get_session(&lead.id).unwrap())
        .unwrap();
    assert!(!off.contains("## Load balancer"), "{off}");
    m.start_worker(&lead.id, worker("opus")).await.unwrap();
}

#[tokio::test]
async fn messages_from_an_orchestrator_are_told_apart_from_the_users() {
    let (m, _calls, _provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let worker = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "build it".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    wait_status(&m, &worker.id, SessionStatus::Idle).await;
    m.send(
        &worker.id,
        Input {
            text: "from me".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &worker.id, SessionStatus::Idle).await;
    m.message_worker(&orch.id, &worker.id, "and test it".into())
        .await
        .unwrap();
    wait_status(&m, &worker.id, SessionStatus::Idle).await;

    let user_messages = || -> Vec<(String, Option<String>)> {
        m.history(&worker.id, 0, 1000)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e.event {
                Event::ItemCompleted { item, .. } if item.kind == ItemKind::UserMessage => Some((
                    item.text.clone(),
                    item.data["from_orchestrator"].as_str().map(String::from),
                )),
                _ => None,
            })
            .collect()
    };
    for _ in 0..100 {
        if user_messages().len() == 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let from = user_messages();
    assert_eq!(
        from,
        vec![
            ("build it".into(), Some(orch.id.clone())),
            ("from me".into(), None),
            ("and test it".into(), Some(orch.id.clone())),
        ]
    );
    // read_session tells the orchestrator which messages were its own.
    let text = m.worker_transcript(&orch.id, &worker.id, 10).unwrap();
    assert!(
        text.contains("## Your message to the worker\nbuild it")
            && text.contains("## Message from the user\nfrom me")
            && text.contains("## Your message to the worker\nand test it"),
        "{text}"
    );
}

// ------------------------------------------------------- feature owners

/// A manager whose every directory is its own repository, with orchestration on.
fn owner_setup(store: Arc<MemoryStore>) -> (Manager, Calls, Arc<FakeProvider>) {
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(store, vec![provider.clone()], Some(Arc::new(DirRepos)));
    m.enable_orchestration("/opt/aura/aura".into(), "/data".into());
    (m, provider.calls.clone(), provider)
}

fn owner_opts(cwd: &str, goal: &str) -> CreateSessionOpts {
    CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: cwd.into(),
        title: Some("Owner".into()),
        feature_owner: true,
        feature_goal: Some(goal.into()),
        ..Default::default()
    }
}

fn specialist(id: &str, instructions: &str) -> SpecialistInput {
    SpecialistInput {
        id: id.into(),
        name: format!("{id} name"),
        role: "Does things".into(),
        instructions: instructions.into(),
        ..Default::default()
    }
}

/// The `system` items that put feature cards in a session's chat: (kind, id).
fn cards(m: &Manager, id: &str) -> Vec<(String, String)> {
    m.history(id, 0, 10_000)
        .unwrap()
        .into_iter()
        .filter_map(|e| match e.event {
            Event::ItemCompleted { item, .. } if item.kind == ItemKind::System => {
                let card = item.data.get("feature_card")?;
                Some((
                    card["kind"].as_str()?.to_string(),
                    card["id"].as_str()?.to_string(),
                ))
            }
            _ => None,
        })
        .collect()
}

async fn wait_cards(m: &Manager, id: &str, n: usize) -> Vec<(String, String)> {
    for _ in 0..100 {
        let c = cards(m, id);
        if c.len() >= n {
            return c;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{} cards, want {n}", cards(m, id).len());
}

async fn wait_sent(calls: &Calls, prefix: &str, n: usize) -> Vec<String> {
    for _ in 0..100 {
        let sent: Vec<String> = calls
            .lock()
            .iter()
            .filter(|c| c.starts_with(&format!("send:{prefix}")))
            .cloned()
            .collect();
        if sent.len() >= n {
            return sent;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "never sent {n} messages starting {prefix:?}: {:?}",
        calls.lock()
    );
}

#[tokio::test]
async fn specialists_are_built_in_editable_resettable_and_projects_override_them() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let global = m.specialists(None).unwrap();
    assert_eq!(global.len(), 7);
    assert!(global.iter().all(|s| s.built_in && !s.customized));
    let tester = m.specialist("tester", None).unwrap();

    // Editing a built-in keeps it one, which resets to Aura's version.
    let edited = m
        .save_specialist(SpecialistInput {
            model: Some("sonnet".into()),
            ..SpecialistInput::from_specialist(&tester)
        })
        .unwrap();
    assert!(edited.built_in && edited.customized);
    assert_eq!(
        m.specialist("tester", None).unwrap().model.as_deref(),
        Some("sonnet")
    );
    let reset = m.reset_specialist("tester").unwrap();
    assert_eq!(reset.model, None);
    assert_eq!(m.specialist("tester", None).unwrap(), tester);

    // Deleting a built-in hides it until it is reset; the user's own go for good.
    m.delete_specialist("ux-designer", SpecialistScope::Global, None)
        .unwrap();
    assert!(m.specialist("ux-designer", None).is_err());
    assert_eq!(m.hidden_specialists().unwrap()[0].id, "ux-designer");
    m.reset_specialist("ux-designer").unwrap();
    assert!(m.specialist("ux-designer", None).is_ok());
    m.save_specialist(specialist("data-engineer", "Pipelines."))
        .unwrap();
    assert_eq!(m.specialists(None).unwrap().len(), 8);
    m.delete_specialist("data-engineer", SpecialistScope::Global, None)
        .unwrap();
    assert!(m.reset_specialist("data-engineer").is_err());
    assert_eq!(m.specialists(None).unwrap().len(), 7);

    // A project's specialist replaces the global one with its id, only there.
    let repo = tempfile::tempdir().unwrap();
    let repo = repo.path().to_string_lossy().to_string();
    let own = m
        .save_specialist(SpecialistInput {
            scope: SpecialistScope::Project,
            project: Some(format!("{repo}/")),
            ..specialist("tester", "Test this project's way.")
        })
        .unwrap();
    assert_eq!(own.project.as_deref(), Some(repo.as_str()));
    assert!(!own.built_in);
    let there = m.specialists_for_dir(&repo).unwrap();
    assert_eq!(there.len(), 7);
    let t = there.iter().find(|s| s.id == "tester").unwrap();
    assert_eq!(t.scope, SpecialistScope::Project);
    assert_eq!(t.instructions, "Test this project's way.");
    assert_eq!(m.specialist("tester", None).unwrap(), tester);
    assert!(m
        .delete_specialist("tester", SpecialistScope::Project, None)
        .is_err());
    m.delete_specialist("tester", SpecialistScope::Project, Some(&repo))
        .unwrap();
    assert_eq!(
        m.specialist("tester", Some(&repo)).unwrap().scope,
        SpecialistScope::Global
    );
    let err = m.specialist("nobody", None).unwrap_err().to_string();
    assert!(
        err.contains("no specialist `nobody`") && err.contains("`tester`"),
        "{err}"
    );
}

#[tokio::test]
async fn feature_owners_get_their_tools_and_prompt_and_plain_orchestrators_keep_theirs() {
    let (m, _calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let owner = m
        .create_session(owner_opts(&cwd, "Add dark mode"))
        .await
        .unwrap();
    assert!(owner.feature_owner && owner.orchestrator);
    assert!(!plain.feature_owner);

    // The plain orchestrator's server and prompt are as they were, each
    // server with its session's own token.
    let mcp = provider.mcp.lock().clone();
    let (plain_token, owner_token) = (m.session_token(&plain.id), m.session_token(&owner.id));
    assert_ne!(plain_token, owner_token);
    assert_eq!(
        mcp[0][0].args,
        [
            "mcp",
            "--data-dir",
            "/data",
            "--orchestrator",
            plain.id.as_str(),
            "--token",
            plain_token.as_str()
        ]
    );
    assert_eq!(
        mcp[1][0].args,
        [
            "mcp",
            "--data-dir",
            "/data",
            "--orchestrator",
            owner.id.as_str(),
            "--token",
            owner_token.as_str(),
            "--feature-owner"
        ]
    );
    let plain_prompt = provider.prompts.lock()[0].clone().unwrap();
    assert_eq!(
        plain_prompt,
        format!(
            "{}\n\n{}",
            aura_core::prompts::compose(
                aura_core::prompts::DEFAULT_GLOBAL_PROMPT,
                None,
                &plain,
                "Fake",
                &Default::default()
            ),
            aura_core::prompts::orchestrator_prompt(&plain, true)
        )
    );

    // The owner's adds the feature, its goal and the autonomy level, in that order.
    let prompt = provider.prompts.lock()[1].clone().unwrap();
    let orchestrator = prompt.find("## You are an orchestrator").unwrap();
    let feature_owner = prompt.find("## You are the feature owner").unwrap();
    let autonomy = prompt.find("## Autonomy: blocking decisions").unwrap();
    assert!(
        orchestrator < feature_owner && feature_owner < autonomy,
        "{prompt}"
    );
    assert!(prompt.contains("> Add dark mode"), "{prompt}");

    // The owner's tools refuse plain orchestrators.
    for err in [
        m.ask_user(
            &plain.id,
            AskSpec {
                question: "Which?".into(),
                ..Default::default()
            },
        )
        .unwrap_err(),
        m.record_decision(&plain.id, "x", "y", None).unwrap_err(),
        m.hire(
            &plain.id,
            HireSpec {
                specialist: "tester".into(),
                worker: WorkerSpec {
                    prompt: "go".into(),
                    ..Default::default()
                },
            },
        )
        .await
        .unwrap_err(),
    ] {
        assert!(err.to_string().contains("is not a feature owner"), "{err}");
    }

    // An owner without a folder is named for its role.
    let data = tempfile::tempdir().unwrap();
    m.enable_orchestrator_dirs(data.path().join("orchestrators"));
    let folderless = m.create_session(owner_opts("", "")).await.unwrap();
    assert!(folderless.folderless);
    assert_eq!(folderless.title, "Owner");
    let untitled = m
        .create_session(CreateSessionOpts {
            title: None,
            ..owner_opts("", "")
        })
        .await
        .unwrap();
    assert_eq!(untitled.title, "claude · feature owner");

    // Made a regular session again, it stops owning the feature too.
    let demoted = m.set_orchestrator(&owner.id, false).await.unwrap();
    assert!(!demoted.orchestrator && !demoted.feature_owner);
    assert_eq!(
        m.session_for_token(&owner_token),
        None,
        "its tools' token goes with the role"
    );
    assert!(m.feature(&owner.id).is_ok(), "its record stays");
}

#[tokio::test]
async fn hiring_a_specialist_gives_the_worker_its_instructions_and_preferences() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Ship it")).await.unwrap();
    m.save_specialist(SpecialistInput {
        agent: Some("claude".into()),
        model: Some("sonnet".into()),
        effort: Some("low".into()),
        ..specialist("designer", "Design every state.")
    })
    .unwrap();
    let hire = |model: Option<&str>| HireSpec {
        specialist: "designer".into(),
        worker: WorkerSpec {
            prompt: "design the toggle".into(),
            model: model.map(Into::into),
            ..Default::default()
        },
    };

    let w = m.hire(&owner.id, hire(None)).await.unwrap();
    assert_eq!(w.orchestrator_id.as_deref(), Some(owner.id.as_str()));
    assert_eq!(w.specialist_id.as_deref(), Some("designer"));
    assert_eq!(w.specialist_name.as_deref(), Some("designer name"));
    assert_eq!(w.title, "designer name");
    assert_eq!(
        (w.model.as_deref(), w.effort.as_deref()),
        (Some("sonnet"), Some("low"))
    );
    assert!(calls.lock().iter().any(|c| c == "send:design the toggle"));
    let wprompt = provider.prompts.lock().last().cloned().flatten().unwrap();
    let worker = wprompt.find("## You are a worker").unwrap();
    let role = wprompt.find("## Your role: designer name").unwrap();
    assert!(worker < role, "{wprompt}");
    assert!(wprompt.ends_with("Design every state."), "{wprompt}");
    assert!(!wprompt.contains("feature owner\n"), "{wprompt}");

    // The brief overrides the specialist's model; the team records both.
    let second = m.hire(&owner.id, hire(Some("opus"))).await.unwrap();
    assert_eq!(second.model.as_deref(), Some("opus"));
    let f = m.feature(&owner.id).unwrap();
    assert_eq!(f.status, FeatureStatus::InProgress);
    assert_eq!(f.team.len(), 2);
    assert_eq!(f.team[0].worker_id, w.id);
    assert_eq!(f.team[0].specialist_id.as_deref(), Some("designer"));
    assert_eq!(f.team[0].instructions, "Design every state.");

    // Ad-hoc workers join the team too.
    let adhoc = m
        .start_worker(
            &owner.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "look around".into(),
                title: Some("Scout".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(adhoc.specialist_id, None);
    let member = m.feature(&owner.id).unwrap().team[2].clone();
    assert_eq!(
        (member.name.as_str(), member.specialist_id),
        ("Scout", None)
    );

    // The load balancer still has the last word on models.
    m.set_load_balancer(LoadBalancerUpdate {
        enabled: true,
        avoid: vec!["sonnet".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    let err = m.hire(&owner.id, hire(None)).await.unwrap_err().to_string();
    assert!(err.contains("forbid `sonnet`"), "{err}");
    assert!(m.hire(&owner.id, hire(Some("opus"))).await.is_ok());

    // Unknown specialists are refused with the ones there are.
    let err = m
        .hire(
            &owner.id,
            HireSpec {
                specialist: "nobody".into(),
                ..hire(None)
            },
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("`designer`"), "{err}");

    // A deleted specialist's worker keeps the instructions it was hired with.
    m.delete_specialist("designer", SpecialistScope::Global, None)
        .unwrap();
    let again = m.instructions_for(&m.get_session(&w.id).unwrap()).unwrap();
    assert!(again.ends_with("Design every state."), "{again}");
}

/// The full prompt the app shows, part by part, joins to exactly what each
/// kind of session's agent was started with.
#[tokio::test]
async fn the_effective_prompt_is_what_the_agent_starts_with() {
    use prompts::PromptSource::{Aura, Default as Dflt, Specialist, User};
    let (m, _calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    m.set_agent_prompt("claude", Some("Claude rule".into()))
        .await
        .unwrap();
    m.set_behaviours(vec![Behaviour {
        id: "testing".into(),
        prompt: "Run the tests.".into(),
        ..Default::default()
    }])
    .await
    .unwrap();
    // Checked right after each start: the last prompt handed out is its own.
    let parts = |id: &str| {
        let e = m.effective_prompt(id).unwrap();
        assert_eq!(e.text, prompts::join(&e.parts));
        assert_eq!(
            provider.prompts.lock().last().cloned().flatten().as_deref(),
            Some(e.text.as_str())
        );
        assert_eq!(
            e.text,
            m.instructions_for(&m.get_session(id).unwrap()).unwrap()
        );
        assert!(!e.pending, "it started with this prompt");
        e.parts
            .iter()
            .map(|p| (p.label.clone(), p.source))
            .collect::<Vec<_>>()
    };
    let l = |v: &[(&str, PromptSource)]| {
        v.iter()
            .map(|(l, s)| (l.to_string(), *s))
            .collect::<Vec<_>>()
    };

    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            system_prompt: Some("Session rule".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let base = [
        ("Global prompt", Dflt),
        ("Formatting", Aura),
        ("Fake prompt", User),
        ("Behaviours", User),
    ];
    assert_eq!(
        parts(&plain.id),
        l(&[base.as_slice(), &[("Session prompt", User)]].concat())
    );

    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(
        parts(&orch.id),
        l(&[base.as_slice(), &[("Orchestrator", Aura)]].concat())
    );

    let owner = m.create_session(owner_opts(&cwd, "Ship it")).await.unwrap();
    assert_eq!(
        parts(&owner.id),
        l(&[
            base.as_slice(),
            &[
                ("Orchestrator", Aura),
                ("Feature owner", Aura),
                ("Autonomy", Aura),
                ("Meetings", Aura),
            ]
        ]
        .concat())
    );

    m.save_specialist(specialist("designer", "Design every state."))
        .unwrap();
    let w = m.hire(&owner.id, hire_spec("designer")).await.unwrap();
    assert_eq!(
        parts(&w.id),
        l(&[
            base.as_slice(),
            &[
                ("Worker", Aura),
                ("Team", Aura),
                ("Specialist · designer name", Specialist),
            ]
        ]
        .concat())
    );

    // A tester's own behaviour comes first, as its main work.
    let t = m.hire(&owner.id, hire_spec("tester")).await.unwrap();
    parts(&t.id);
    let behaviours = m.effective_prompt(&t.id).unwrap().parts[3].clone();
    assert_eq!(
        behaviours.text,
        "### When you test (your main work)\n\nRun the tests."
    );

    // Conditions in the user's prompts follow the session and the load
    // balancer; idle agents whose prompt changes restart with it.
    m.set_global_prompt(Some(
        "Base.\n{{#if orchestrator}}\n{{#unless load_balancer}}\nAsk which model.\n{{/unless}}\n{{/if}}\n{{#if worker}}Report.{{/if}}{{#if nonsense}}kept{{/if}}".into(),
    ))
    .await
    .unwrap();
    let global = |id: &str| m.effective_prompt(id).unwrap().parts[0].clone();
    assert_eq!(global(&orch.id).source, User);
    assert_eq!(
        global(&orch.id).text,
        "Base.\nAsk which model.\n{{#if nonsense}}kept{{/if}}"
    );
    assert_eq!(global(&plain.id).text, "Base.\n{{#if nonsense}}kept{{/if}}");
    assert_eq!(
        global(&w.id).text,
        "Base.\nReport.{{#if nonsense}}kept{{/if}}"
    );
    m.set_load_balancer(LoadBalancerUpdate {
        enabled: true,
        ..Default::default()
    })
    .await
    .unwrap();
    let on = m.effective_prompt(&orch.id).unwrap();
    assert_eq!(on.parts[0].text, "Base.\n{{#if nonsense}}kept{{/if}}");
    assert_eq!(on.parts.last().unwrap().label, "Load balancer");
    m.send(
        &orch.id,
        Input {
            text: "go".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    parts(&orch.id);

    // A working agent keeps its prompt; the new one is pending until it starts.
    m.send(
        &plain.id,
        Input {
            text: "a question".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    m.set_session_prompt(&plain.id, Some("New rule".into()))
        .await
        .unwrap();
    let e = m.effective_prompt(&plain.id).unwrap();
    assert!(e.pending && e.text.ends_with("New rule"), "{e:?}");
}

/// An alias the agent reports by its full id once it runs is no change to
/// the prompt it was handed.
#[tokio::test]
async fn a_model_alias_resolving_to_its_full_id_leaves_the_prompt_current() {
    let (m, knobs) = setup_with_knobs();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            model: Some("haiku".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sink = knobs.lock().sink.clone().unwrap();
    sink.send(Event::SettingChanged {
        session_id: s.id.clone(),
        setting: Setting::Model("claude-haiku-5-5".into()),
    })
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let e = m.effective_prompt(&s.id).unwrap();
    assert!(e.text.contains("claude-haiku-5-5"), "{}", e.text);
    assert!(!e.pending && !e.new_conversation, "{e:?}");
}

/// An agent that resumes its conversation keeps the prompt it began with:
/// the new one is pending, for a new conversation.
#[tokio::test]
async fn a_resumed_conversation_keeps_its_prompt_and_the_new_one_is_pending() {
    let (m, knobs) = setup_with_knobs();
    let dir = tempfile::tempdir().unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let e = m.effective_prompt(&s.id).unwrap();
    assert!(!e.pending && !e.new_conversation);

    knobs.lock().keeps_prompt = true;
    m.set_session_prompt(&s.id, Some("New rule".into()))
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "hi".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let e = m.effective_prompt(&s.id).unwrap();
    assert!(e.pending && e.new_conversation, "{e:?}");
}

#[tokio::test]
async fn a_feature_survives_a_restart_of_the_daemon() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, _calls, _provider) = owner_setup(store.clone());
        let owner = m
            .create_session(CreateSessionOpts {
                autonomy: Some(Autonomy {
                    level: AutonomyLevel::Checkpoints,
                    checkpoints: vec![Checkpoint::BeforeDelivery],
                }),
                ..owner_opts(&cwd, "Export to CSV")
            })
            .await
            .unwrap();
        m.record_decision(&owner.id, "Use the existing exporter", "Less code", None)
            .unwrap();
        m.shutdown().await;
        owner.id
    };
    let (m, _calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    let f = m.feature(&owner_id).unwrap();
    assert_eq!(f.goal, "Export to CSV");
    assert_eq!(f.decisions[0].decided_by, DecidedBy::Owner);
    assert_eq!(f.decisions[0].rationale, "Less code");
    assert_eq!(
        m.effective_autonomy(&f).checkpoints,
        vec![Checkpoint::BeforeDelivery]
    );
    assert_eq!(m.features().unwrap().len(), 1);
    let prompt = m
        .instructions_for(&m.get_session(&owner_id).unwrap())
        .unwrap();
    assert!(
        prompt.contains("> Export to CSV")
            && prompt.contains("## Autonomy: checkpoints (before delivery)"),
        "{prompt}"
    );
    // Deleting the owner deletes its feature.
    m.delete(&owner_id, false).await.unwrap();
    assert!(m.features().unwrap().is_empty());
}

#[tokio::test]
async fn the_users_answer_to_a_decision_comes_back_to_the_owner() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let mut rx = m.subscribe();
    let q = m
        .ask_user(
            &owner.id,
            AskSpec {
                question: "Which layout?".into(),
                context: "Both work.".into(),
                options: vec![
                    DecisionOption {
                        label: "Tabs".into(),
                        description: None,
                    },
                    DecisionOption {
                        label: "List".into(),
                        description: Some("Simpler".into()),
                    },
                ],
                recommended: Some("list".into()),
                kind: QuestionKind::Decision,
            },
        )
        .unwrap();
    assert_eq!(q.id, "q1");
    assert_eq!(q.recommended.as_deref(), Some("List"));
    assert_eq!(
        wait_cards(&m, &owner.id, 1).await,
        [("decision".into(), "q1".into())]
    );
    let f = m.feature(&owner.id).unwrap();
    assert_eq!(f.status, FeatureStatus::WaitingOnUser);
    let events = drain(&mut rx).await;
    assert!(events.iter().any(|e| matches!(e, Event::FeatureUpdated { feature, .. } if feature.status == FeatureStatus::WaitingOnUser)));

    // Bad answers are refused; a good one is the user's decision and reaches the owner.
    assert!(m
        .answer_question(&owner.id, "q1", Some("Grid".into()), String::new())
        .is_err());
    assert!(m
        .answer_question(&owner.id, "q1", None, " ".into())
        .is_err());
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    let f = m
        .answer_question(&owner.id, "q1", Some("tabs".into()), "keep it small".into())
        .unwrap();
    assert_eq!(f.status, FeatureStatus::InProgress);
    let d = f.decisions.last().unwrap();
    assert_eq!(d.decided_by, DecidedBy::User);
    assert_eq!(d.decision, "Which layout? → Tabs");
    assert_eq!(d.rationale, "keep it small");
    assert_eq!(d.question_id.as_deref(), Some("q1"));
    let sent = wait_sent(&calls, "[Aura] Decision from the user", 1).await;
    assert!(
        sent[0].contains("Question (`q1`): Which layout?\nAnswer: Tabs\nNote: keep it small"),
        "{}",
        sent[0]
    );
    assert!(m
        .answer_question(&owner.id, "q1", Some("List".into()), String::new())
        .unwrap_err()
        .to_string()
        .contains("answered already"));
    for _ in 0..100 {
        if m.feature(&owner.id).unwrap().questions[0]
            .answer
            .as_ref()
            .is_some_and(|a| a.delivered)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        m.feature(&owner.id).unwrap().questions[0]
            .answer
            .as_ref()
            .unwrap()
            .delivered,
        "the answer is marked delivered once sent"
    );

    // In autonomous mode only irreversible actions may be asked about.
    m.set_feature_autonomy(
        &owner.id,
        Some(Autonomy {
            level: AutonomyLevel::Autonomous,
            checkpoints: vec![],
        }),
    )
    .await
    .unwrap();
    let ask = |kind| AskSpec {
        question: "Merge it?".into(),
        kind,
        ..Default::default()
    };
    let err = m
        .ask_user(&owner.id, ask(QuestionKind::Decision))
        .unwrap_err();
    assert!(err.to_string().contains("autonomous"), "{err}");
    let q = m
        .ask_user(&owner.id, ask(QuestionKind::Irreversible))
        .unwrap();
    assert_eq!(q.options.len(), 2, "a yes and a no");
    assert!(m
        .ask_user(&owner.id, ask(QuestionKind::Checkpoint))
        .is_err());
}

#[tokio::test]
async fn checkpoints_stop_the_owner_and_delivery_waits_for_the_users_approval() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    m.set_autonomy(Autonomy {
        level: AutonomyLevel::Checkpoints,
        checkpoints: vec![Checkpoint::BeforeDelivery],
    })
    .await
    .unwrap();
    let owner = m.create_session(owner_opts(&cwd, "Ship")).await.unwrap();
    let report = ReportSpec {
        what: "Added a toggle".into(),
        why: "Users asked".into(),
        how_to_test: "Open settings".into(),
        where_to_test: "branch `dark`".into(),
        notes: String::new(),
    };

    // A checkpoint the user did not choose is only recorded.
    let r = m
        .checkpoint(&owner.id, Checkpoint::AfterDesign, "Flows in docs/")
        .unwrap();
    assert!(r.review.is_none());
    // Delivery waits for an approved review.
    let err = m.deliver_report(&owner.id, report.clone()).unwrap_err();
    assert!(err.to_string().contains("before_delivery"), "{err}");
    let r = m
        .checkpoint(&owner.id, Checkpoint::BeforeDelivery, "All green")
        .unwrap();
    let q = r.review.unwrap();
    assert_eq!(q.kind, QuestionKind::Checkpoint);
    assert_eq!(
        m.feature(&owner.id).unwrap().status,
        FeatureStatus::WaitingOnUser
    );
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    m.answer_question(
        &owner.id,
        &q.id,
        Some("Request changes".into()),
        "Rename it".into(),
    )
    .unwrap();
    assert!(m.deliver_report(&owner.id, report.clone()).is_err());
    wait_sent(&calls, "[Aura] Checkpoint review from the user", 1).await;
    let q = m
        .checkpoint(&owner.id, Checkpoint::BeforeDelivery, "Renamed")
        .unwrap()
        .review
        .unwrap();
    m.answer_question(&owner.id, &q.id, Some("Approve".into()), String::new())
        .unwrap();
    let f = m.feature(&owner.id).unwrap();
    assert_eq!(
        f.checkpoints.iter().map(|c| c.approved).collect::<Vec<_>>(),
        [None, Some(false), Some(true)]
    );

    // Delivered: the report is kept and shown, open questions withdrawn.
    let open = m
        .ask_user(
            &owner.id,
            AskSpec {
                question: "Anything else?".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(m
        .deliver_report(
            &owner.id,
            ReportSpec {
                why: " ".into(),
                ..report.clone()
            }
        )
        .unwrap_err()
        .to_string()
        .contains("`why` is required"));
    let f = m.deliver_report(&owner.id, report).unwrap();
    assert_eq!(f.status, FeatureStatus::Delivered);
    assert_eq!(f.report.as_ref().unwrap().where_to_test, "branch `dark`");
    assert!(f.question(&open.id).unwrap().withdrawn);
    let kinds: Vec<String> = wait_cards(&m, &owner.id, 4)
        .await
        .into_iter()
        .map(|(k, _)| k)
        .collect();
    assert_eq!(kinds, ["decision", "decision", "decision", "report"]);
}

#[tokio::test]
async fn a_proposed_specialist_becomes_one_when_the_user_accepts_it() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let s = m
        .propose_specialist(
            &owner.id,
            SpecialistInput {
                name: "Data engineer".into(),
                instructions: "Build pipelines.".into(),
                ..Default::default()
            },
            "We keep needing ETL work",
        )
        .unwrap();
    assert_eq!(
        (s.id.as_str(), s.specialist.id.as_str()),
        ("s1", "data-engineer")
    );
    assert!(m
        .propose_specialist(&owner.id, specialist("data-engineer", "x"), "again")
        .is_err());
    assert_eq!(wait_cards(&m, &owner.id, 1).await[0].0, "suggestion");
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    // Accepted as the user edited it, for this project only.
    let f = m
        .resolve_suggestion(
            &owner.id,
            "s1",
            true,
            Some(SpecialistInput {
                scope: SpecialistScope::Project,
                project: Some(cwd.clone()),
                ..specialist("data-engineer", "Build pipelines, tested.")
            }),
        )
        .unwrap();
    assert_eq!(f.suggestions[0].status, SuggestionStatus::Accepted);
    assert_eq!(
        f.suggestions[0].accepted_id.as_deref(),
        Some("data-engineer")
    );
    assert!(m.specialist("data-engineer", None).is_err());
    assert_eq!(
        m.specialist("data-engineer", Some(&cwd))
            .unwrap()
            .instructions,
        "Build pipelines, tested."
    );
    assert!(m.resolve_suggestion(&owner.id, "s1", false, None).is_err());
    wait_sent(&calls, "[Aura] Specialist suggestion accepted", 1).await;

    // A dismissed one is only marked.
    m.propose_specialist(&owner.id, specialist("writer", "Write docs."), "Docs")
        .unwrap();
    let f = m.resolve_suggestion(&owner.id, "s2", false, None).unwrap();
    assert_eq!(f.suggestions[1].status, SuggestionStatus::Dismissed);
    assert!(m.specialist("writer", None).is_err());
}

#[tokio::test]
async fn changing_the_autonomy_restarts_only_owners_that_follow_it() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let follows = m.create_session(owner_opts(&cwd, "A")).await.unwrap();
    let own = m
        .create_session(CreateSessionOpts {
            autonomy: Some(Autonomy::default()),
            ..owner_opts(&cwd, "B")
        })
        .await
        .unwrap();
    assert_eq!(m.autonomy().unwrap(), Autonomy::default());
    let saved = m
        .set_autonomy(Autonomy {
            level: AutonomyLevel::Autonomous,
            checkpoints: vec![],
        })
        .await
        .unwrap();
    assert_eq!(m.autonomy().unwrap(), saved);
    assert_eq!(calls.lock().iter().filter(|c| *c == "stop").count(), 1);
    let prompt = m
        .instructions_for(&m.get_session(&follows.id).unwrap())
        .unwrap();
    assert!(prompt.contains("## Autonomy: autonomous"), "{prompt}");
    let prompt = m
        .instructions_for(&m.get_session(&own.id).unwrap())
        .unwrap();
    assert!(
        prompt.contains("## Autonomy: blocking decisions"),
        "{prompt}"
    );
    let _ = provider;

    // Back to following the setting.
    let f = m.set_feature_autonomy(&own.id, None).await.unwrap();
    assert_eq!(f.autonomy, None);
    assert_eq!(m.effective_autonomy(&f).level, AutonomyLevel::Autonomous);
}

#[tokio::test]
async fn a_fork_of_a_feature_owner_owns_a_copy_of_the_feature_without_the_team() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Fork me")).await.unwrap();
    m.hire(
        &owner.id,
        HireSpec {
            specialist: "tester".into(),
            worker: WorkerSpec {
                prompt: "test".into(),
                ..Default::default()
            },
        },
    )
    .await
    .unwrap();
    m.record_decision(&owner.id, "Keep it", "Works", None)
        .unwrap();
    m.ask_user(
        &owner.id,
        AskSpec {
            question: "Open?".into(),
            ..Default::default()
        },
    )
    .unwrap();
    // A meeting that is over goes with the copy as history; one under way does not.
    m.hold_meeting(&owner.id, meeting("Done", &["tester"]))
        .await
        .unwrap();
    wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status == MeetingStatus::Complete
    })
    .await;
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            context: "<<approve>>".into(),
            ..meeting("Under way", &["tester"])
        },
    )
    .await
    .unwrap();
    wait_native_id(&m, &owner.id).await;
    let fork = m.fork(&owner.id).await.unwrap();
    assert!(fork.feature_owner);
    let f = m.feature(&fork.id).unwrap();
    assert_eq!(f.goal, "Fork me");
    assert!(f.team.is_empty() && f.questions.is_empty());
    assert_eq!(f.meetings.len(), 1);
    assert!(f.meetings[0].delivered && f.meetings[0].topic == "Done");
    assert_eq!(f.decisions.len(), 1);
    assert_eq!(f.status, FeatureStatus::InProgress);
    assert_eq!(m.features().unwrap().len(), 2);
}

#[tokio::test]
async fn an_answer_the_busy_owner_did_not_take_reaches_it_after_a_restart() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, calls, _provider) = owner_setup(store.clone());
        // Waiting on an answer of its own, the owner takes no message from Aura.
        let owner = m
            .create_session(CreateSessionOpts {
                initial_prompt: Some("ask a question".into()),
                ..owner_opts(&cwd, "")
            })
            .await
            .unwrap();
        wait_status(&m, &owner.id, SessionStatus::WaitingInput).await;
        m.ask_user(
            &owner.id,
            AskSpec {
                question: "Ship on Friday?".into(),
                ..Default::default()
            },
        )
        .unwrap();
        m.answer_question(&owner.id, "q1", None, "Yes".into())
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!calls
            .lock()
            .iter()
            .any(|c| c.starts_with("send:[Aura] Decision")));
        m.shutdown().await;
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    let sent = wait_sent(&calls, "[Aura] Decision from the user", 1).await;
    assert!(
        sent[0].contains("Ship on Friday?") && sent[0].contains("Answer: Yes"),
        "{}",
        sent[0]
    );
    for _ in 0..100 {
        let f = m.feature(&owner_id).unwrap();
        if f.questions[0].answer.as_ref().unwrap().delivered {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the answer was never marked delivered");
}

// ------------------------------------------------- review fixes (Codex)

fn hire_spec(specialist: &str) -> HireSpec {
    HireSpec {
        specialist: specialist.into(),
        worker: WorkerSpec {
            prompt: "do it".into(),
            ..Default::default()
        },
    }
}

fn report_spec() -> ReportSpec {
    ReportSpec {
        what: "Done".into(),
        why: "Asked".into(),
        how_to_test: "Run it".into(),
        where_to_test: "branch `x`".into(),
        notes: String::new(),
    }
}

fn checkpoints(list: Vec<Checkpoint>) -> Option<Autonomy> {
    Some(Autonomy {
        level: AutonomyLevel::Checkpoints,
        checkpoints: list,
    })
}

#[tokio::test]
async fn an_open_or_rejected_checkpoint_holds_the_team_back_and_is_never_withdrawn() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(CreateSessionOpts {
            autonomy: checkpoints(vec![Checkpoint::BeforeImplementation]),
            ..owner_opts(&cwd, "Ship")
        })
        .await
        .unwrap();
    let designer = m.hire(&owner.id, hire_spec("ux-designer")).await.unwrap();
    // A selected checkpoint never reviewed keeps the feature from delivery.
    let err = m.deliver_report(&owner.id, report_spec()).unwrap_err();
    assert!(err.to_string().contains("before_implementation"), "{err}");

    // Open: nobody is hired, started or sent anything, and nothing is delivered.
    let q = m
        .checkpoint(&owner.id, Checkpoint::BeforeImplementation, "Plan in docs/")
        .unwrap()
        .review
        .unwrap();
    let waits = |e: anyhow::Error| {
        let e = e.to_string();
        assert!(e.contains("wait for the user's review"), "{e}");
    };
    waits(
        m.hire(&owner.id, hire_spec("frontend-engineer"))
            .await
            .unwrap_err(),
    );
    waits(
        m.start_worker(
            &owner.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "build".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap_err(),
    );
    waits(
        m.message_worker(&owner.id, &designer.id, "go build".into())
            .await
            .unwrap_err(),
    );
    waits(m.deliver_report(&owner.id, report_spec()).unwrap_err());
    assert!(m
        .feature(&owner.id)
        .unwrap()
        .question(&q.id)
        .unwrap()
        .open());

    // Changes asked for: the team can rework, but nobody new joins and nothing is delivered.
    m.answer_question(&owner.id, &q.id, None, "Go back and add tests".into())
        .unwrap();
    let err = m
        .hire(&owner.id, hire_spec("frontend-engineer"))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("asked for changes"), "{err}");
    assert!(m.deliver_report(&owner.id, report_spec()).is_err());
    wait_status(&m, &designer.id, SessionStatus::Idle).await;
    m.message_worker(&owner.id, &designer.id, "add the tests".into())
        .await
        .unwrap();

    // Approved: work goes on and the feature can be delivered.
    let q = m
        .checkpoint(&owner.id, Checkpoint::BeforeImplementation, "Tests added")
        .unwrap()
        .review
        .unwrap();
    m.answer_question(&owner.id, &q.id, Some("Approve".into()), String::new())
        .unwrap();
    m.hire(&owner.id, hire_spec("frontend-engineer"))
        .await
        .unwrap();

    // A review left open when the checkpoint is no longer chosen is not withdrawn by delivery.
    let open = m
        .checkpoint(&owner.id, Checkpoint::BeforeImplementation, "One more look")
        .unwrap()
        .review
        .unwrap();
    m.set_feature_autonomy(&owner.id, Some(Autonomy::default()))
        .await
        .unwrap();
    assert!(m.deliver_report(&owner.id, report_spec()).is_err());
    assert!(m
        .feature(&owner.id)
        .unwrap()
        .question(&open.id)
        .unwrap()
        .open());
    m.answer_question(&owner.id, &open.id, Some("Approve".into()), String::new())
        .unwrap();
    m.deliver_report(&owner.id, report_spec()).unwrap();
}

#[tokio::test]
async fn a_later_request_for_changes_outweighs_an_earlier_approval() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(CreateSessionOpts {
            autonomy: checkpoints(vec![Checkpoint::BeforeDelivery]),
            ..owner_opts(&cwd, "Ship")
        })
        .await
        .unwrap();
    let review = |summary: &str| {
        m.checkpoint(&owner.id, Checkpoint::BeforeDelivery, summary)
            .unwrap()
            .review
            .unwrap()
    };
    let first = review("v1");
    m.answer_question(&owner.id, &first.id, Some("Approve".into()), String::new())
        .unwrap();
    let second = review("v2");
    m.answer_question(
        &owner.id,
        &second.id,
        Some("Request changes".into()),
        "Not yet".into(),
    )
    .unwrap();
    let err = m.deliver_report(&owner.id, report_spec()).unwrap_err();
    assert!(err.to_string().contains("asked for changes"), "{err}");
    assert_eq!(
        m.feature(&owner.id).unwrap().status,
        FeatureStatus::InProgress
    );
}

#[tokio::test]
async fn an_answer_reaches_an_owner_that_failed_also_after_a_restart() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, _calls, provider) = owner_setup(store.clone());
        m.set_note_retry_delays(vec![]);
        let owner = m
            .create_session(CreateSessionOpts {
                initial_prompt: Some("crash".into()),
                ..owner_opts(&cwd, "")
            })
            .await
            .unwrap();
        wait_status(&m, &owner.id, SessionStatus::Error).await;
        m.ask_user(
            &owner.id,
            AskSpec {
                question: "Ship on Friday?".into(),
                ..Default::default()
            },
        )
        .unwrap();
        // The failed owner is started again to take the answer, which fails this time.
        provider.knobs.lock().fail_start = true;
        let mut rx = m.subscribe();
        m.answer_question(&owner.id, "q1", None, "Yes".into())
            .unwrap();
        let tried = drain(&mut rx)
            .await
            .into_iter()
            .any(|e| matches!(e, Event::Notice { message, .. } if message.starts_with("Could not deliver a message from Aura")));
        assert!(tried, "a failed owner is started for the answer");
        m.shutdown().await;
        owner.id
    };
    // After a restart the owner is still failed, and still gets the answer.
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    let sent = wait_sent(&calls, "[Aura] Decision from the user", 1).await;
    assert!(sent[0].contains("Ship on Friday?"), "{}", sent[0]);
    for _ in 0..100 {
        if m.feature(&owner_id).unwrap().questions[0]
            .answer
            .as_ref()
            .unwrap()
            .delivered
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the answer was never marked delivered");
}

#[tokio::test]
async fn an_owner_that_cannot_start_is_retried_a_bounded_number_of_times() {
    let (m, _calls, provider) = owner_setup(Default::default());
    m.set_note_retry_delays(vec![Duration::from_millis(20), Duration::from_millis(20)]);
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(CreateSessionOpts {
            initial_prompt: Some("crash".into()),
            ..owner_opts(&cwd, "")
        })
        .await
        .unwrap();
    wait_status(&m, &owner.id, SessionStatus::Error).await;
    m.ask_user(
        &owner.id,
        AskSpec {
            question: "Ship?".into(),
            ..Default::default()
        },
    )
    .unwrap();
    provider.knobs.lock().fail_start = true;
    let mut rx = m.subscribe();
    m.answer_question(&owner.id, "q1", None, "Yes".into())
        .unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    let failures = drain(&mut rx)
        .await
        .into_iter()
        .filter(|e| matches!(e, Event::Notice { message, .. } if message.starts_with("Could not deliver a message from Aura")))
        .count();
    assert_eq!(failures, 3, "the first try and two retries");
    // The next start takes it.
    provider.knobs.lock().fail_start = false;
    m.send(
        &owner.id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    // Given up on, the answer still waits in the queue for the next time the owner is free.
    for _ in 0..100 {
        let f = m.feature(&owner.id).unwrap();
        if f.questions[0].answer.as_ref().unwrap().delivered {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the answer never reached the owner once it could start");
}

#[tokio::test]
async fn a_note_counts_as_delivered_only_once_the_agent_has_it() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, calls, provider) = owner_setup(store.clone());
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        m.ask_user(
            &owner.id,
            AskSpec {
                question: "Ship?".into(),
                ..Default::default()
            },
        )
        .unwrap();
        provider.knobs.lock().no_echo = true;
        m.answer_question(&owner.id, "q1", None, "Yes".into())
            .unwrap();
        wait_sent(&calls, "[Aura] Decision from the user", 1).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            !m.feature(&owner.id).unwrap().questions[0]
                .answer
                .as_ref()
                .unwrap()
                .delivered,
            "queued with the agent is not received by it"
        );
        m.shutdown().await;
        owner.id
    };
    // Sent again after a restart, and then it counts.
    let (m, calls, _provider) = owner_setup(store.clone());
    m.restore().unwrap();
    wait_sent(&calls, "[Aura] Decision from the user", 1).await;
    let delivered = || {
        m.feature(&owner_id).unwrap().questions[0]
            .answer
            .as_ref()
            .unwrap()
            .delivered
    };
    for _ in 0..100 {
        if delivered() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(delivered());
    m.shutdown().await;

    // A message the agent got whose mark went missing is not sent twice.
    let mut f = m.feature(&owner_id).unwrap();
    f.questions[0].answer.as_mut().unwrap().delivered = false;
    store
        .save_feature_record(NAMESPACE, &owner_id, &serde_json::to_string(&f).unwrap())
        .unwrap();
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !calls
            .lock()
            .iter()
            .any(|c| c.starts_with("send:[Aura] Decision")),
        "{:?}",
        calls.lock()
    );
    assert!(
        m.feature(&owner_id).unwrap().questions[0]
            .answer
            .as_ref()
            .unwrap()
            .delivered
    );
}

#[tokio::test]
async fn a_fork_never_hands_out_an_id_twice() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let ask = |q: &str| AskSpec {
        question: q.into(),
        ..Default::default()
    };
    let open = m.ask_user(&owner.id, ask("Still open?")).unwrap();
    let answered = m.ask_user(&owner.id, ask("Answered?")).unwrap();
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    m.answer_question(&owner.id, &answered.id, None, "Yes".into())
        .unwrap();
    wait_native_id(&m, &owner.id).await;
    let fork = m.fork(&owner.id).await.unwrap();
    let new = m.ask_user(&fork.id, ask("New?")).unwrap();
    let ids: Vec<String> = m
        .feature(&fork.id)
        .unwrap()
        .questions
        .iter()
        .map(|q| q.id.clone())
        .collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(ids[0], ids[1], "{ids:?}");
    assert_ne!(
        new.id, open.id,
        "the fork must not reuse an id of the original either"
    );
    let d = m.record_decision(&fork.id, "x", "y", None).unwrap();
    assert!(
        m.feature(&fork.id)
            .unwrap()
            .decisions
            .iter()
            .filter(|x| x.id == d.id)
            .count()
            == 1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_suggestion_is_resolved_once() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    for i in 0..40 {
        let s = m
            .propose_specialist(
                &owner.id,
                specialist(&format!("role-{i}"), "Do it."),
                "needed",
            )
            .unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let run = |accept: bool| {
            let (m, owner, id, barrier) =
                (m.clone(), owner.id.clone(), s.id.clone(), barrier.clone());
            tokio::task::spawn_blocking(move || {
                barrier.wait();
                m.resolve_suggestion(&owner, &id, accept, None).is_ok()
            })
        };
        let (a, b) = (run(true), run(false));
        let (a, b) = (a.await.unwrap(), b.await.unwrap());
        assert!(a ^ b, "round {i}: accept {a}, dismiss {b}");
        let status = m
            .feature(&owner.id)
            .unwrap()
            .suggestions
            .last()
            .unwrap()
            .status;
        assert_eq!(
            m.specialist(&format!("role-{i}"), None).is_ok(),
            status == SuggestionStatus::Accepted,
            "round {i}"
        );
    }
    // A suggestion that would overwrite a specialist the user has is refused, and stays pending.
    let taken = m
        .propose_specialist(&owner.id, specialist("tester", "Mine now."), "")
        .unwrap();
    let err = m
        .resolve_suggestion(&owner.id, &taken.id, true, None)
        .unwrap_err()
        .to_string();
    assert!(err.contains("`tester` exists already"), "{err}");
    assert_ne!(
        m.specialist("tester", None).unwrap().instructions,
        "Mine now."
    );
    assert_eq!(
        m.feature(&owner.id)
            .unwrap()
            .suggestions
            .last()
            .unwrap()
            .status,
        SuggestionStatus::Pending
    );
}

// ------------------------------------------ second review fixes (Codex)

fn sends(calls: &Calls, prefix: &str) -> usize {
    calls
        .lock()
        .iter()
        .filter(|c| c.starts_with(&format!("send:{prefix}")))
        .count()
}

fn answer_delivered(m: &Manager, owner: &str) -> bool {
    m.feature(owner).unwrap().questions[0]
        .answer
        .as_ref()
        .unwrap()
        .delivered
}

async fn wait_delivered(m: &Manager, owner: &str) {
    for _ in 0..100 {
        if answer_delivered(m, owner) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the answer was never marked delivered");
}

/// An owner that asked "Ship?" and got "Yes".
async fn answered_owner(m: &Manager, cwd: &str) -> Session {
    let owner = m.create_session(owner_opts(cwd, "")).await.unwrap();
    m.ask_user(
        &owner.id,
        AskSpec {
            question: "Ship?".into(),
            ..Default::default()
        },
    )
    .unwrap();
    owner
}

#[tokio::test]
async fn a_prompt_the_agent_never_got_is_sent_again_after_a_restart() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, _calls, provider) = owner_setup(store.clone());
        m.set_note_retry_delays(vec![]);
        let owner = answered_owner(&m, &cwd).await;
        // The message shows in the chat, but writing it to the agent fails.
        provider.knobs.lock().fail_after_echo = true;
        m.answer_question(&owner.id, "q1", None, "Yes".into())
            .unwrap();
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(!answer_delivered(&m, &owner.id));
        m.shutdown().await;
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    wait_sent(&calls, "[Aura] Decision from the user", 1).await;
    wait_delivered(&m, &owner_id).await;
}

#[tokio::test]
async fn an_echo_before_send_returns_counts_and_the_answer_goes_once() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let owner = answered_owner(&m, &dir.path().to_string_lossy()).await;
    provider.knobs.lock().slow_send = true;
    m.answer_question(&owner.id, "q1", None, "Yes".into())
        .unwrap();
    wait_delivered(&m, &owner.id).await;
    // A later crash sends nothing again.
    let sink = provider.knobs.lock().sink.clone().unwrap();
    sink.send(Event::ProcessExited {
        session_id: owner.id.clone(),
        exit_code: Some(1),
        message: Some("later crash".into()),
    })
    .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(sends(&calls, "[Aura] Decision"), 1);
}

#[tokio::test]
async fn a_crash_before_the_agent_takes_a_note_is_retried_within_the_bound() {
    for (delays, want) in [(vec![], 1), (vec![Duration::from_millis(15); 2], 3)] {
        let (m, calls, provider) = owner_setup(Default::default());
        m.set_note_retry_delays(delays);
        let dir = tempfile::tempdir().unwrap();
        let owner = answered_owner(&m, &dir.path().to_string_lossy()).await;
        provider.knobs.lock().crash_queued = true;
        m.answer_question(&owner.id, "q1", None, "Yes".into())
            .unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(sends(&calls, "[Aura] Decision"), want);
        assert!(!answer_delivered(&m, &owner.id));
        // Once the agent works again, the answer goes with its next turn.
        provider.knobs.lock().crash_queued = false;
        m.send(
            &owner.id,
            Input {
                text: "go on".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        wait_delivered(&m, &owner.id).await;
    }
}

#[tokio::test]
async fn a_review_opened_while_a_worker_starts_keeps_its_task_back() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let owner = m
        .create_session(owner_opts(&dir.path().to_string_lossy(), ""))
        .await
        .unwrap();
    m.set_feature_autonomy(
        &owner.id,
        checkpoints(vec![Checkpoint::BeforeImplementation]),
    )
    .await
    .unwrap();
    provider.knobs.lock().slow_start = true;
    let (other, id) = (m.clone(), owner.id.clone());
    let starting = tokio::spawn(async move {
        other
            .start_worker(
                &id,
                WorkerSpec {
                    agent: "claude".into(),
                    prompt: "implement while review is open".into(),
                    ..Default::default()
                },
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(15)).await;
    m.checkpoint(&owner.id, Checkpoint::BeforeImplementation, "review design")
        .unwrap();
    let err = starting.await.unwrap().unwrap_err().to_string();
    assert!(err.contains("wait for the user's review"), "{err}");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!calls
        .lock()
        .iter()
        .any(|c| c == "send:implement while review is open"));
    assert!(m.feature(&owner.id).unwrap().team.is_empty());
    assert!(
        !m.list_sessions()
            .iter()
            .any(|s| s.orchestrator_id.as_deref() == Some(owner.id.as_str())),
        "the worker that started meanwhile is removed"
    );
}

#[tokio::test]
async fn a_pending_retry_does_not_start_an_owner_the_user_stopped() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let owner = answered_owner(&m, &dir.path().to_string_lossy()).await;
    m.stop(&owner.id).await.unwrap();
    m.set_note_retry_delays(vec![Duration::from_millis(150)]);
    provider.knobs.lock().fail_start = true;
    let mut rx = m.subscribe();
    m.answer_question(&owner.id, "q1", None, "Yes".into())
        .unwrap();
    loop {
        if let Ok(Event::Notice { message, .. }) = rx.recv().await {
            if message.starts_with("Could not deliver") {
                break;
            }
        }
    }
    m.stop(&owner.id).await.unwrap();
    provider.knobs.lock().fail_start = false;
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(sends(&calls, "[Aura] Decision"), 0, "{:?}", calls.lock());
    // The user's next message starts it, and the answer follows.
    m.send(
        &owner.id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_delivered(&m, &owner.id).await;
}

#[tokio::test]
async fn a_fork_of_a_record_without_counters_does_not_reuse_ids() {
    let store: Arc<MemoryStore> = Default::default();
    let (m, _calls, _provider) = owner_setup(store.clone());
    let dir = tempfile::tempdir().unwrap();
    let owner = m
        .create_session(CreateSessionOpts {
            initial_prompt: Some("hello".into()),
            ..owner_opts(&dir.path().to_string_lossy(), "")
        })
        .await
        .unwrap();
    wait_native_id(&m, &owner.id).await;
    let q = m
        .ask_user(
            &owner.id,
            AskSpec {
                question: "Original?".into(),
                ..Default::default()
            },
        )
        .unwrap();
    // Saved before features had counters.
    let mut raw = serde_json::to_value(m.feature(&owner.id).unwrap()).unwrap();
    raw.as_object_mut().unwrap().remove("counters");
    store
        .save_feature_record(NAMESPACE, &owner.id, &raw.to_string())
        .unwrap();
    let fork = m.fork(&owner.id).await.unwrap();
    let new = m
        .ask_user(
            &fork.id,
            AskSpec {
                question: "New?".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_ne!(q.id, new.id);
}

/// Every directory is its own repository; the thread named `resolving` is
/// held at its second look-up until the test lets it go.
struct PausingRepos {
    calls: std::sync::atomic::AtomicUsize,
    reached: std::sync::mpsc::SyncSender<()>,
    resume: Mutex<std::sync::mpsc::Receiver<()>>,
}

impl WorktreeBackend for PausingRepos {
    fn create(&self, _cwd: &str, _opts: &WorktreeOpts) -> anyhow::Result<WorktreeInfo> {
        anyhow::bail!("unused")
    }
    fn remove(&self, _info: &WorktreeInfo) -> anyhow::Result<()> {
        Ok(())
    }
    fn repo_root(&self, cwd: &str) -> Option<String> {
        if std::thread::current().name() == Some("resolving")
            && self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1
        {
            let _ = self.reached.send(());
            let _ = self.resume.lock().recv_timeout(Duration::from_secs(5));
        }
        Some(cwd.to_string())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn accepting_a_suggestion_never_overwrites_a_save_made_at_the_same_time() {
    let (reached_tx, reached) = std::sync::mpsc::sync_channel(1);
    let (resume, resume_rx) = std::sync::mpsc::sync_channel(1);
    let repos = PausingRepos {
        calls: Default::default(),
        reached: reached_tx,
        resume: Mutex::new(resume_rx),
    };
    let (_, _, provider) = owner_setup(Default::default());
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![provider],
        Some(Arc::new(repos)),
    );
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let proposed = SpecialistInput {
        scope: SpecialistScope::Project,
        project: Some(cwd.clone()),
        ..specialist("race-role", "proposed version")
    };
    let s = m
        .propose_specialist(&owner.id, proposed.clone(), "needed")
        .unwrap();
    let rt = tokio::runtime::Handle::current();
    let (other, id) = (m.clone(), owner.id.clone());
    let resolving = std::thread::Builder::new()
        .name("resolving".into())
        .spawn(move || {
            let _rt = rt.enter();
            other.resolve_suggestion(&id, &s.id, true, None)
        })
        .unwrap();
    // While the acceptance is under way, the user saves their own version.
    let paused = reached.recv_timeout(Duration::from_millis(500)).is_ok();
    let user = m.clone();
    let saving = std::thread::spawn(move || {
        user.save_specialist(SpecialistInput {
            instructions: "user version".into(),
            ..proposed
        })
    });
    if paused {
        std::thread::sleep(Duration::from_millis(100));
        let _ = resume.send(());
    }
    let _accepted = resolving.join().unwrap();
    saving.join().unwrap().unwrap();
    assert_eq!(
        m.specialist("race-role", Some(&cwd)).unwrap().instructions,
        "user version"
    );
}

// ------------------------------------------------------------ team at work

/// Wait until `check` holds for the owner's feature.
async fn wait_feature(m: &Manager, owner: &str, check: impl Fn(&Feature) -> bool) -> Feature {
    for _ in 0..150 {
        let f = m.feature(owner).unwrap();
        if check(&f) {
            return f;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "the feature never got there: {:#?}",
        m.feature(owner).unwrap()
    );
}

fn count_sent(calls: &Calls, prefix: &str) -> usize {
    calls
        .lock()
        .iter()
        .filter(|c| c.starts_with(&format!("send:{prefix}")))
        .count()
}

/// An ad-hoc worker on the owner's team, done with its brief and reported.
async fn teammate(m: &Manager, calls: &Calls, owner: &str, title: &str, brief: &str) -> Session {
    let reports = sent_reports(calls).len();
    let w = m
        .start_worker(
            owner,
            WorkerSpec {
                agent: "claude".into(),
                prompt: brief.into(),
                title: Some(title.into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    if !brief.contains("approve") {
        wait_reports(calls, reports + 1).await;
    }
    wait_status(m, owner, SessionStatus::Idle).await;
    w
}

fn meeting(topic: &str, attendees: &[&str]) -> MeetingSpec {
    MeetingSpec {
        topic: topic.into(),
        agenda: "Where does the toggle go?".into(),
        attendees: attendees.iter().map(|a| a.to_string()).collect(),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_meeting_brings_the_owner_every_answer_once_and_no_worker_reports() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(owner_opts(&cwd, "Dark mode"))
        .await
        .unwrap();
    m.save_specialist(specialist("designer", "Design every state."))
        .unwrap();
    m.save_specialist(specialist("tester", "Test it.")).unwrap();
    let designer = m
        .hire(
            &owner.id,
            HireSpec {
                specialist: "designer".into(),
                worker: WorkerSpec {
                    prompt: "design the toggle".into(),
                    ..Default::default()
                },
            },
        )
        .await
        .unwrap();
    wait_reports(&calls, 1).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    let reports = sent_reports(&calls).len();

    let held = m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                guests: vec!["tester".into()],
                context: "The settings page has a header and a list.".into(),
                ..meeting("Toggle placement", &["designer"])
            },
        )
        .await
        .unwrap();
    assert_eq!(held.id, "m1");
    assert_eq!(held.attendees.len(), 2);
    assert_eq!(held.attendees[0].worker_id, designer.id);
    assert!(!held.attendees[0].guest && held.attendees[1].guest);
    let guest = held.attendees[1].worker_id.clone();

    // Each attendee gets the agenda; the owner gets one message with both answers.
    let agendas = wait_sent(&calls, "[Aura] Meeting.", 2).await;
    assert!(
        agendas[0].contains("Where does the toggle go?")
            && agendas[0].contains("The settings page has a header"),
        "{}",
        agendas[0]
    );
    let notes = wait_sent(&calls, "[Aura] Meeting notes.", 1).await;
    assert!(
        notes[0].contains(&format!("(`{}`)\nhello", designer.id))
            && notes[0].contains(&format!("(`{guest}`) · guest\nhello")),
        "{}",
        notes[0]
    );
    assert!(notes[0].contains("`meeting: \"m1\"`"), "{}", notes[0]);
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    let mt = &f.meetings[0];
    assert_eq!(mt.status, MeetingStatus::Complete);
    assert!(mt
        .attendees
        .iter()
        .all(|a| a.status == AttendeeStatus::Answered && a.answer.as_deref() == Some("hello")));
    assert!(mt.ended_at.is_some());
    // The guest is on the team now, as the meeting's guest.
    let member = f.member(&guest).unwrap();
    assert_eq!(member.meeting.as_deref(), Some("m1"));
    assert_eq!(member.specialist_id.as_deref(), Some("tester"));
    // A card points the user to it.
    assert!(wait_cards(&m, &owner.id, 1)
        .await
        .contains(&("meeting".into(), "m1".into())));

    // The answers came in the notes only, not again as worker reports.
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        sent_reports(&calls).len(),
        reports,
        "{:?}",
        sent_reports(&calls)
    );
    assert_eq!(count_sent(&calls, "[Aura] Meeting notes"), 1);
    // Nor did the attendees want the user's attention for it.
    assert_eq!(m.get_session(&guest).unwrap().attention, None);

    // The owner records what it decided from it.
    let d = m
        .record_decision(&owner.id, "Top right", "Both agreed", Some("m1"))
        .unwrap();
    assert_eq!(d.meeting_id.as_deref(), Some("m1"));
    assert_eq!(
        m.feature(&owner.id).unwrap().meetings[0].decision_ids,
        [d.id]
    );
    assert!(m
        .record_decision(&owner.id, "x", "y", Some("m9"))
        .unwrap_err()
        .to_string()
        .contains("no meeting `m9`"));

    // Refused: no attendees, too many, strangers, the owner itself.
    let err = |r: anyhow::Result<Meeting>| r.unwrap_err().to_string();
    assert!(err(m.hold_meeting(&owner.id, meeting("x", &[])).await).contains("needs attendees"));
    let seven = MeetingSpec {
        guests: vec!["tester".into(); 6],
        ..meeting("x", &["designer"])
    };
    assert!(err(m.hold_meeting(&owner.id, seven).await).contains("too many"));
    let stranger = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(err(m
        .hold_meeting(&owner.id, meeting("x", &[&stranger.id]))
        .await)
    .contains("is not on this team"));
    assert!(
        err(m.hold_meeting(&owner.id, meeting("x", &[&owner.id])).await)
            .contains("is not on this team")
    );
    assert!(err(m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                guests: vec!["nobody".into()],
                ..meeting("x", &[])
            }
        )
        .await)
    .contains("`designer`"));
    assert_eq!(m.feature(&owner.id).unwrap().meetings.len(), 1);
}

#[tokio::test]
async fn a_meeting_closes_without_the_attendees_that_fail_or_take_too_long() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;

    // An attendee whose agent crashes on the agenda is missing from the notes.
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            context: "<<crash>>".into(),
            ..meeting("Crash", &["Designer"])
        },
    )
    .await
    .unwrap();
    let notes = wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 1).await;
    assert!(
        notes[0].contains("No answer: its agent stopped: crashed."),
        "{}",
        notes[0]
    );
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].status, MeetingStatus::Incomplete);
    assert_eq!(f.meetings[0].attendees[0].status, AttendeeStatus::Missing);
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    // One that waits on the user's approval misses a meeting whose time runs out.
    let reports = sent_reports(&calls).len();
    m.message_worker(&owner.id, &b.id, "approve the plan".into())
        .await
        .unwrap();
    wait_status(&m, &b.id, SessionStatus::WaitingApproval).await;
    wait_reports(&calls, reports + 1).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    tokio::time::pause();
    let held = m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                timeout_minutes: Some(1),
                ..meeting("Slow", &[&a.id, "Builder"])
            },
        )
        .await
        .unwrap();
    assert_eq!(held.id, "m2");
    wait_feature(&m, &owner.id, |f| {
        f.meetings[1].attendees[0].status == AttendeeStatus::Answered
    })
    .await;
    assert_eq!(
        m.feature(&owner.id).unwrap().meetings[1].attendees[1].status,
        AttendeeStatus::Invited,
        "busy, it was not sent the agenda yet"
    );
    tokio::time::advance(Duration::from_secs(61)).await;
    let notes = wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 2).await;
    assert!(
        notes[1].contains("hello") && notes[1].contains("No answer: no answer within a minute."),
        "{}",
        notes[1]
    );
    tokio::time::resume();
    // Free again, the late attendee is not sent the closed meeting's agenda.
    let agendas = count_sent(&calls, "[Aura] Meeting.");
    m.respond_approval(
        &b.id,
        "ap1",
        ApprovalDecision {
            option: ApprovalOption::Accept,
            updated_input: None,
            message: None,
        },
    )
    .await
    .unwrap();
    wait_status(&m, &b.id, SessionStatus::Idle).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(count_sent(&calls, "[Aura] Meeting."), agendas);

    // A deleted attendee is missing too, and the meeting closes without it.
    m.message_worker(&owner.id, &b.id, "approve again".into())
        .await
        .unwrap();
    wait_status(&m, &b.id, SessionStatus::WaitingApproval).await;
    m.hold_meeting(&owner.id, meeting("Gone", &["Builder"]))
        .await
        .unwrap();
    m.delete_worker(&owner.id, &b.id).await.unwrap();
    let f = wait_feature(&m, &owner.id, |f| {
        f.meetings[2].status != MeetingStatus::Collecting
    })
    .await;
    assert_eq!(
        f.meetings[2].attendees[0].missing.as_deref(),
        Some("Builder was deleted")
    );
    wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 3).await;
}

#[tokio::test]
async fn a_meeting_goes_on_after_a_restart_of_the_daemon() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let (owner_id, busy_id) = {
        let (m, calls, _provider) = owner_setup(store.clone());
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        teammate(&m, &calls, &owner.id, "Designer", "look").await;
        let busy = teammate(&m, &calls, &owner.id, "Builder", "approve the plan").await;
        wait_status(&m, &busy.id, SessionStatus::WaitingApproval).await;
        m.hold_meeting(&owner.id, meeting("Restart", &["Designer", "Builder"]))
            .await
            .unwrap();
        wait_feature(&m, &owner.id, |f| {
            f.meetings[0].attendees[0].status == AttendeeStatus::Answered
        })
        .await;
        m.shutdown().await;
        assert_eq!(count_sent(&calls, "[Aura] Meeting notes"), 0);
        (owner.id, busy.id)
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    // The attendee that had not answered is asked again and the notes follow.
    let agenda = wait_sent(&calls, "[Aura] Meeting.", 1).await;
    assert!(agenda[0].contains("as Builder"), "{}", agenda[0]);
    let notes = wait_sent(&calls, "[Aura] Meeting notes.", 1).await;
    assert_eq!(notes[0].matches("\nhello\n").count(), 2, "{}", notes[0]);
    let f = wait_feature(&m, &owner_id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].status, MeetingStatus::Complete);
    assert_eq!(
        f.meetings[0].attendee(&busy_id).unwrap().status,
        AttendeeStatus::Answered
    );
}

#[tokio::test]
async fn teammates_ask_each_other_and_the_answer_comes_back_to_the_asker() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;
    let reports = sent_reports(&calls).len();

    let ask = m
        .ask_teammate(&a.id, "Builder", "Which port does the API use?")
        .unwrap();
    assert_eq!((ask.id.as_str(), ask.to_id.as_str()), ("a1", b.id.as_str()));
    let q = wait_sent(&calls, "[Aura] Question from a teammate.", 1).await;
    assert!(
        q[0].contains("Designer, on your team, asks you") && q[0].contains("Which port"),
        "{}",
        q[0]
    );
    let answer = wait_sent(&calls, "[Aura] Answer from a teammate.", 1).await;
    assert!(
        answer[0].contains(
            "Builder answered your question (`a1`):\n> Which port does the API use?\n\nhello"
        ),
        "{}",
        answer[0]
    );
    let f = wait_feature(&m, &owner.id, |f| f.one_on_ones[0].delivered).await;
    let o = &f.one_on_ones[0];
    assert_eq!(o.status, OneOnOneStatus::Answered);
    assert_eq!(o.answer.as_deref(), Some("hello"));
    assert!(o.sent && !o.to_owner);

    // The teammate's answer is not reported; the asker going on with it is.
    wait_reports(&calls, reports + 1).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let after = sent_reports(&calls);
    assert_eq!(after.len(), reports + 1, "{after:?}");
    let last = after.last().unwrap();
    assert!(
        last.contains(&format!("(`{}`)", a.id)) && !last.contains(&format!("(`{}`)", b.id)),
        "{last}"
    );
}

#[tokio::test]
async fn a_teammate_asks_the_owner_which_replies() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;

    let ask = m.ask_owner(&a.id, "Is the beta in scope?").unwrap();
    assert!(ask.to_owner);
    let q = wait_sent(&calls, "[Aura] Question from a teammate.", 1).await;
    assert!(
        q[0].contains(&format!("Designer (`{}`) asks you (question `a1`)", a.id))
            && q[0].contains("`reply_to_teammate`"),
        "{}",
        q[0]
    );
    wait_feature(&m, &owner.id, |f| f.one_on_ones[0].sent).await;
    // Only one open question to the owner at a time.
    assert!(m
        .ask_owner(&a.id, "And the docs?")
        .unwrap_err()
        .to_string()
        .contains("asked Owner already"));
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    let replied = m
        .reply_to_teammate(&owner.id, "a1", "Yes, the beta too.")
        .unwrap();
    assert_eq!(replied.status, OneOnOneStatus::Answered);
    let answer = wait_sent(&calls, "[Aura] Answer from the feature owner.", 1).await;
    assert!(answer[0].contains("Yes, the beta too."), "{}", answer[0]);
    wait_feature(&m, &owner.id, |f| f.one_on_ones[0].delivered).await;

    // Replies only to open questions put to the owner, by the owner.
    let err = |r: anyhow::Result<OneOnOne>| r.unwrap_err().to_string();
    assert!(err(m.reply_to_teammate(&owner.id, "a1", "again")).contains("closed already"));
    assert!(err(m.reply_to_teammate(&owner.id, "a9", "x")).contains("no question `a9`"));
    m.ask_teammate(&b.id, "Designer", "Which icon?").unwrap();
    assert!(err(m.reply_to_teammate(&owner.id, "a2", "x")).contains("put to Designer, not to you"));
    assert!(err(m.reply_to_teammate(&a.id, "a1", "x")).contains("is not a feature owner"));
}

#[tokio::test]
async fn one_on_ones_refuse_loops_strangers_and_asking_oneself() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "approve the plan").await;
    wait_status(&m, &b.id, SessionStatus::WaitingApproval).await;
    let c = teammate(&m, &calls, &owner.id, "Tester", "test").await;
    let err = |r: anyhow::Result<OneOnOne>| r.unwrap_err().to_string();

    assert!(err(m.ask_teammate(&a.id, "Designer", "x")).contains("cannot ask yourself"));
    assert!(err(m.ask_teammate(&a.id, &owner.id, "x")).contains("`ask_owner`"));
    let stranger = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            title: Some("Stranger".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(err(m.ask_teammate(&a.id, &stranger.id, "x")).contains("is not on this team"));
    assert!(err(m.ask_teammate(&a.id, "Nobody", "x")).contains("nobody on the team matches"));
    assert!(err(m.ask_teammate(&stranger.id, "Designer", "x"))
        .contains("only workers on a feature owner's team"));
    assert!(err(m.ask_teammate(&a.id, "Builder", " ")).contains("`question` is required"));

    // A plain orchestrator's workers have no team.
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let pw = m
        .start_worker(
            &plain.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "go".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(err(m.ask_owner(&pw.id, "x")).contains("only workers on a feature owner's team"));
    assert!(m.team_for(&pw.id).is_err());

    // One open question per teammate, and at most two open at once.
    m.ask_teammate(&a.id, "Builder", "When is the API ready?")
        .unwrap();
    assert!(err(m.ask_teammate(&a.id, &b.id, "Really?"))
        .contains("asked Builder already (question `a1`)"));
    m.ask_teammate(&a.id, "Tester", "Which browsers?").unwrap();
    wait_feature(&m, &owner.id, |f| f.one_on_ones[1].delivered).await;
    m.ask_teammate(&c.id, "Builder", "Is there a staging server?")
        .unwrap();
    m.ask_owner(&c.id, "Anything else?").unwrap();
    assert_eq!(m.feature(&owner.id).unwrap().one_on_ones.len(), 4);
    assert!(err(m.ask_teammate(&c.id, "Designer", "More?")).contains("2 questions open"));

    // A worker waiting on an answer is not reported when its turn ends.
    let reports = sent_reports(&calls).len();
    m.message_worker(&owner.id, &a.id, "keep going".into())
        .await
        .unwrap();
    wait_status(&m, &a.id, SessionStatus::Idle).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(sent_reports(&calls).len(), reports);

    // Nobody asks while answering: the attendee waiting on an approval in
    // the turn that answers a meeting cannot ask, and that wait is no report.
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            context: "<<approve>>".into(),
            ..meeting("Loop", &["Tester"])
        },
    )
    .await
    .unwrap();
    wait_status(&m, &c.id, SessionStatus::WaitingApproval).await;
    m.reply_to_teammate(&owner.id, "a4", "No.").unwrap();
    wait_feature(&m, &owner.id, |f| {
        f.one_on_ones[3].status == OneOnOneStatus::Answered
    })
    .await;
    assert!(err(m.ask_teammate(&c.id, "Designer", "x")).contains("you are answering"));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(sent_reports(&calls).len(), reports);

    // A teammate deleted before it answered: the asker hears no answer comes.
    m.delete_worker(&owner.id, &b.id).await.unwrap();
    let none = wait_sent(&calls, "[Aura] No answer to your question.", 1).await;
    assert!(none[0].contains("Builder was deleted"), "{}", none[0]);
    let f = m.feature(&owner.id).unwrap();
    assert_eq!(f.one_on_ones[0].status, OneOnOneStatus::Failed);

    // The team as a worker sees it.
    let team = m.team_for(&a.id).unwrap();
    assert!(team.contains(&format!("Owner (`{}`)", owner.id)), "{team}");
    assert!(
        team.contains(&format!("Designer (`{}`)", a.id)) && team.contains("· you"),
        "{team}"
    );
    assert!(!team.contains("Builder"), "{team}");
    drop(provider);
}

#[tokio::test]
async fn only_a_feature_owners_workers_get_the_teams_tools_and_prompt() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let plain = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            title: Some("Lead".into()),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    let pw = m
        .start_worker(
            &plain.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "go".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // As before, the worker prompt and nothing else; its MCP server has only
    // the mods' tools.
    let pmcp = provider.mcp.lock().last().cloned().unwrap();
    assert_eq!(pmcp[0].args[3..5], ["--session", pw.id.as_str()]);
    let prompt = provider.prompts.lock().last().cloned().flatten().unwrap();
    assert_eq!(
        prompt,
        format!(
            "{}\n\n{}",
            prompts::compose(
                prompts::DEFAULT_GLOBAL_PROMPT,
                None,
                &m.get_session(&pw.id).unwrap(),
                "Fake",
                &Default::default()
            ),
            prompts::worker_prompt("Lead")
        )
    );

    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    m.save_specialist(specialist("designer", "Design every state."))
        .unwrap();
    let w = m
        .hire(
            &owner.id,
            HireSpec {
                specialist: "designer".into(),
                worker: WorkerSpec {
                    prompt: "design".into(),
                    ..Default::default()
                },
            },
        )
        .await
        .unwrap();
    let mcp = provider.mcp.lock().last().cloned().unwrap();
    // With a token of its own, which acts for this worker only.
    let token = m.session_token(&w.id);
    assert_eq!(
        mcp[0].args,
        [
            "mcp",
            "--data-dir",
            "/data",
            "--worker",
            w.id.as_str(),
            "--token",
            token.as_str()
        ]
    );
    let prompt = provider.prompts.lock().last().cloned().flatten().unwrap();
    let worker = prompt.find("## You are a worker").unwrap();
    let team = prompt.find("## Your team").unwrap();
    let role = prompt.find("## Your role: designer name").unwrap();
    assert!(worker < team && team < role, "{prompt}");
    for tool in ["`list_team`", "`ask_teammate`", "`ask_owner`"] {
        assert!(prompt.contains(tool), "{tool} missing: {prompt}");
    }
    drop(calls);
}

#[tokio::test]
async fn a_checkpoint_review_holds_meetings_but_not_one_on_ones() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(CreateSessionOpts {
            autonomy: checkpoints(vec![Checkpoint::AfterDesign]),
            ..owner_opts(&cwd, "")
        })
        .await
        .unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    teammate(&m, &calls, &owner.id, "Builder", "build").await;
    m.checkpoint(&owner.id, Checkpoint::AfterDesign, "Designs in docs/")
        .unwrap();
    // Open: no meeting at all; teammates still talk to each other and the owner.
    let err = m
        .hold_meeting(&owner.id, meeting("x", &["Designer"]))
        .await
        .unwrap_err();
    assert!(
        err.to_string().contains("wait for the user's review"),
        "{err}"
    );
    m.ask_teammate(&a.id, "Builder", "Which port?").unwrap();
    let ask = m.ask_owner(&a.id, "Is the beta in scope?").unwrap();
    m.reply_to_teammate(&owner.id, &ask.id, "Yes.").unwrap();

    // Changes asked for: a meeting with the team it has, no guests.
    let q = m.feature(&owner.id).unwrap().questions[0].id.clone();
    m.answer_question(
        &owner.id,
        &q,
        Some("Request changes".into()),
        "Bigger".into(),
    )
    .unwrap();
    let err = m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                guests: vec!["tester".into()],
                ..meeting("x", &["Designer"])
            },
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("asked for changes"), "{err}");
    let held = m
        .hold_meeting(&owner.id, meeting("Rework", &["Designer", "Builder"]))
        .await
        .unwrap();
    assert_eq!((held.id.as_str(), held.attendees.len()), ("m1", 2));
}

// ------------------------------------------------- review fixes (phase 2)

/// Push an event as if its session's agent sent it.
fn push(provider: &FakeProvider, ev: Event) {
    let sink = provider
        .knobs
        .lock()
        .sinks
        .get(ev.session_id())
        .cloned()
        .expect("an agent started");
    sink.send(ev).unwrap();
}

/// Busy the owner with a turn waiting on the user's approval.
async fn busy(m: &Manager, id: &str) {
    m.send(
        id,
        Input {
            text: "please approve".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(m, id, SessionStatus::WaitingApproval).await;
}

fn approve() -> ApprovalDecision {
    ApprovalDecision {
        option: ApprovalOption::Accept,
        updated_input: None,
        message: None,
    }
}

#[tokio::test]
async fn questions_to_one_that_stops_fail_and_the_asker_hears_it() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let held = |title: &'static str| {
        let (m, calls, owner) = (m.clone(), calls.clone(), owner.id.clone());
        async move {
            let w = teammate(&m, &calls, &owner, title, "approve the plan").await;
            wait_status(&m, &w.id, SessionStatus::WaitingApproval).await;
            w
        }
    };
    let failed = |id: &str| {
        let f = m.feature(&owner.id).unwrap();
        let a = f.one_on_ones.iter().find(|a| a.id == id).unwrap().clone();
        (a.status, a.error.unwrap_or_default())
    };

    // Archived while the question waits for it to be free.
    let b = held("Builder").await;
    let ask = m.ask_teammate(&a.id, "Builder", "Which port?").unwrap();
    m.set_archived(&b.id, true).await.unwrap();
    assert_eq!(
        failed(&ask.id),
        (OneOnOneStatus::Failed, "Builder was archived".into())
    );
    let none = wait_sent(&calls, "[Aura] No answer to your question.", 1).await;
    assert!(none[0].contains("Builder was archived"), "{}", none[0]);
    // Not waiting any more, the asker is reported again.
    let reports = sent_reports(&calls).len();
    m.message_worker(&owner.id, &a.id, "go on".into())
        .await
        .unwrap();
    wait_reports(&calls, reports + 1).await;

    // Stopped by its owner.
    let c = held("Tester").await;
    let ask = m.ask_teammate(&a.id, "Tester", "Which browsers?").unwrap();
    m.stop_worker(&owner.id, &c.id).await.unwrap();
    assert_eq!(
        failed(&ask.id),
        (OneOnOneStatus::Failed, "Tester was stopped".into())
    );
    wait_sent(&calls, "[Aura] No answer to your question.", 2).await;

    // Its agent failed.
    let d = held("Reviewer").await;
    let ask = m.ask_teammate(&a.id, "Reviewer", "Looks right?").unwrap();
    push(
        &provider,
        Event::ProcessExited {
            session_id: d.id.clone(),
            exit_code: Some(1),
            message: Some("crashed".into()),
        },
    );
    wait_feature(&m, &owner.id, |f| {
        f.one_on_ones
            .iter()
            .any(|x| x.id == ask.id && x.status == OneOnOneStatus::Failed)
    })
    .await;
    assert_eq!(failed(&ask.id).1, "Reviewer failed: crashed");
    wait_sent(&calls, "[Aura] No answer to your question.", 3).await;

    // The owner, asked, is stopped before it took the question.
    busy(&m, &owner.id).await;
    let ask = m.ask_owner(&a.id, "Is the beta in scope?").unwrap();
    m.stop_by_request(&owner.id).await.unwrap();
    assert_eq!(
        failed(&ask.id),
        (OneOnOneStatus::Failed, "Owner was stopped".into())
    );
    let none = wait_sent(&calls, "[Aura] No answer to your question.", 4).await;
    assert!(
        none[3].contains("The feature owner cannot answer your question"),
        "{}",
        none[3]
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        count_sent(&calls, "[Aura] Question from a teammate"),
        0,
        "none of the questions was sent"
    );
}

#[tokio::test]
async fn a_report_keeps_the_task_result_when_a_meeting_answer_follows() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;
    busy(&m, &owner.id).await;
    let reports = sent_reports(&calls).len();
    for w in [&a, &b] {
        m.message_worker(&owner.id, &w.id, format!("say:{} done", w.title))
            .await
            .unwrap();
        wait_feature(&m, &owner.id, |_| {
            m.last_reply(&w.id).is_some_and(|r| r.ends_with("done"))
        })
        .await;
    }
    // Both answer a meeting before the busy owner takes their reports.
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            context: "<<say:my view>>".into(),
            ..meeting("Toggle", &["Designer", "Builder"])
        },
    )
    .await
    .unwrap();
    wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status == MeetingStatus::Complete
    })
    .await;
    assert_eq!(m.last_reply(&a.id).as_deref(), Some("my view"));

    // Waiting returns what the worker reported, not its meeting answer.
    let waited = m
        .wait_workers(
            &owner.id,
            std::slice::from_ref(&b.id),
            false,
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(
        waited.workers[0].last_reply.as_deref(),
        Some("Builder done")
    );

    m.respond_approval(&owner.id, "ap1", approve())
        .await
        .unwrap();
    wait_reports(&calls, reports + 1).await;
    let report = sent_reports(&calls).last().unwrap().clone();
    assert!(report.contains("Last reply:\nDesigner done"), "{report}");
    assert!(
        !report.contains("my view") && !report.contains(&b.id),
        "{report}"
    );
}

#[tokio::test]
async fn a_plain_orchestrators_report_keeps_the_reply_a_later_turn_has_not_replaced() {
    let (m, calls, provider) = orchestrator_setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            ..Default::default()
        })
        .await
        .unwrap();
    busy(&m, &orch.id).await;
    let w = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "say:task a done".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    wait_status(&m, &w.id, SessionStatus::Idle).await;
    // The user gives it more, which it is still working on.
    let turn = turn(&w.id, "more", TurnStatus::Running);
    push(
        &provider,
        Event::TurnStarted {
            session_id: w.id.clone(),
            turn: turn.clone(),
        },
    );
    push(
        &provider,
        Event::ItemCompleted {
            session_id: w.id.clone(),
            item: Item::new(&w.id, Some(turn.id.clone()), ItemKind::UserMessage)
                .with_text("and the tests")
                .completed(),
        },
    );
    wait_status(&m, &w.id, SessionStatus::Running).await;
    m.respond_approval(&orch.id, "ap1", approve())
        .await
        .unwrap();
    wait_reports(&calls, 1).await;
    let report = &sent_reports(&calls)[0];
    assert!(
        report.contains(" · idle\nIn ") && report.contains("Last reply:\ntask a done\n"),
        "{report}"
    );
}

/// The agenda a worker was sent, from the calls.
fn agenda_sent(calls: &Calls) -> String {
    calls
        .lock()
        .iter()
        .find_map(|c| {
            c.strip_prefix("send:")
                .filter(|t| t.starts_with("[Aura] Meeting."))
        })
        .unwrap()
        .to_string()
}

/// Put a turn on a worker's message in the store, as an agent that had it
/// before the daemon went would have.
fn answered_in_store(
    store: &MemoryStore,
    worker: &str,
    message: &str,
    reply: &str,
    completed: bool,
) {
    let turn = turn(worker, "before-restart", TurnStatus::Running);
    store
        .append_event(
            worker,
            &Event::TurnStarted {
                session_id: worker.into(),
                turn: turn.clone(),
            },
        )
        .unwrap();
    for (kind, text) in [
        (ItemKind::UserMessage, message),
        (ItemKind::AgentMessage, reply),
    ] {
        store
            .append_event(
                worker,
                &Event::ItemCompleted {
                    session_id: worker.into(),
                    item: Item::new(worker, Some(turn.id.clone()), kind)
                        .with_text(text)
                        .completed(),
                },
            )
            .unwrap();
    }
    if completed {
        store
            .append_event(
                worker,
                &Event::TurnCompleted {
                    session_id: worker.into(),
                    turn: Turn {
                        status: TurnStatus::Completed,
                        ..turn
                    },
                },
            )
            .unwrap();
    }
}

#[tokio::test]
async fn a_restart_asks_again_when_the_answering_turn_never_finished() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let (owner, a) = {
        let (m, calls, provider) = owner_setup(store.clone());
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
        provider.knobs.lock().no_echo = true;
        m.hold_meeting(&owner.id, meeting("Cut off", &["Designer"]))
            .await
            .unwrap();
        wait_sent(&calls, "[Aura] Meeting.", 1).await;
        let agenda = agenda_sent(&calls);
        m.shutdown().await;
        // It had begun to answer when the daemon went.
        answered_in_store(
            &store,
            &a.id,
            &agenda,
            "Let me look at the files first.",
            false,
        );
        (owner.id, a.id)
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    wait_sent(&calls, "[Aura] Meeting.", 1).await;
    let f = wait_feature(&m, &owner, |f| {
        f.meetings[0].status != MeetingStatus::Collecting
    })
    .await;
    assert_eq!(
        f.meetings[0].attendee(&a).unwrap().answer.as_deref(),
        Some("hello")
    );
}

#[tokio::test]
async fn a_restart_past_the_deadline_keeps_the_answers_already_given() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let (owner, a, b) = {
        let (m, calls, provider) = owner_setup(store.clone());
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
        let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;
        provider.knobs.lock().no_echo = true;
        m.hold_meeting(&owner.id, meeting("Late", &["Designer", "Builder"]))
            .await
            .unwrap();
        wait_sent(&calls, "[Aura] Meeting.", 2).await;
        let agenda = calls
            .lock()
            .iter()
            .find_map(|c| {
                c.strip_prefix("send:")
                    .filter(|t| t.starts_with("[Aura] Meeting.") && t.contains("as Designer"))
            })
            .unwrap()
            .to_string();
        m.shutdown().await;
        answered_in_store(&store, &a.id, &agenda, "Top right.", true);
        // The daemon was gone past the meeting's deadline.
        let (_, json) = store
            .feature_records(NAMESPACE)
            .unwrap()
            .into_iter()
            .find(|(id, _)| *id == owner.id)
            .unwrap();
        let mut f: Feature = serde_json::from_str(&json).unwrap();
        f.meetings[0].deadline = now() - chrono::Duration::minutes(1);
        store
            .save_feature_record(NAMESPACE, &owner.id, &serde_json::to_string(&f).unwrap())
            .unwrap();
        (owner.id, a.id, b.id)
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    let notes = wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 1).await;
    assert!(notes[0].contains("Top right."), "{}", notes[0]);
    let f = m.feature(&owner).unwrap();
    let mt = &f.meetings[0];
    assert_eq!(mt.attendee(&a).unwrap().status, AttendeeStatus::Answered);
    assert_eq!(mt.attendee(&b).unwrap().status, AttendeeStatus::Missing);
    assert_eq!(
        count_sent(&calls, "[Aura] Meeting."),
        0,
        "nobody is asked again"
    );
}

#[tokio::test]
async fn an_attendee_that_fails_or_goes_closes_the_meeting_at_once() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    teammate(&m, &calls, &owner.id, "Designer", "look").await;
    for title in ["Builder", "Tester"] {
        let w = teammate(&m, &calls, &owner.id, title, "approve the plan").await;
        wait_status(&m, &w.id, SessionStatus::WaitingApproval).await;
    }

    // Its agent crashes on the agenda: the owner hears now, not at the deadline.
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            context: "<<crash>>".into(),
            ..meeting("Crash", &["Designer", "Builder"])
        },
    )
    .await
    .unwrap();
    let notes = wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 1).await;
    assert!(
        notes[0].contains("No answer: its agent stopped: crashed.")
            && notes[0].contains("No answer: the meeting closed when Designer could not answer."),
        "{}",
        notes[0]
    );
    let f = m.feature(&owner.id).unwrap();
    assert_eq!(f.meetings[0].status, MeetingStatus::Incomplete);

    // Archived while busy: the meeting closes too.
    m.hold_meeting(&owner.id, meeting("Archive", &["Builder", "Tester"]))
        .await
        .unwrap();
    let builder = m.team_member(&owner.id, "Builder").unwrap();
    m.set_archived(&builder.id, true).await.unwrap();
    let f = m.feature(&owner.id).unwrap();
    let mt = &f.meetings[1];
    assert_eq!(mt.status, MeetingStatus::Incomplete);
    assert_eq!(
        mt.attendees[0].missing.as_deref(),
        Some("Builder was archived")
    );
    assert_eq!(mt.attendees[1].status, AttendeeStatus::Missing);
    wait_sent(&calls, "[Aura] Meeting notes, incomplete.", 2).await;
}

// ------------------------------------- team notes on proven receipt (phase 1)

#[tokio::test]
async fn an_agenda_whose_turn_fails_before_the_agent_took_it_is_sent_again() {
    let (m, calls, provider) = owner_setup(Default::default());
    m.set_note_retry_delays(vec![Duration::from_millis(50)]);
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    provider.knobs.lock().no_echo = true;
    m.hold_meeting(&owner.id, meeting("Retry", &["Designer"]))
        .await
        .unwrap();
    wait_sent(&calls, "[Aura] Meeting.", 1).await;
    let agenda = agenda_sent(&calls);
    provider.knobs.lock().no_echo = false;
    // The agent shows the agenda, then its turn fails before any output.
    let t = turn(&a.id, "failed-before-receipt", TurnStatus::Running);
    push(
        &provider,
        Event::TurnStarted {
            session_id: a.id.clone(),
            turn: t.clone(),
        },
    );
    push(
        &provider,
        Event::ItemCompleted {
            session_id: a.id.clone(),
            item: Item::new(&a.id, Some(t.id.clone()), ItemKind::UserMessage)
                .with_text(agenda)
                .completed(),
        },
    );
    push(
        &provider,
        Event::TurnCompleted {
            session_id: a.id.clone(),
            turn: Turn {
                status: TurnStatus::Failed,
                error: Some("overloaded".into()),
                ..t
            },
        },
    );
    // Nothing was answered: the agenda goes again and the answer counts.
    wait_sent(&calls, "[Aura] Meeting.", 2).await;
    let f = wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status != MeetingStatus::Collecting
    })
    .await;
    assert_eq!(f.meetings[0].status, MeetingStatus::Complete);
    assert_eq!(f.meetings[0].attendees[0].answer.as_deref(), Some("hello"));
}

#[tokio::test]
async fn a_worker_the_user_stopped_is_not_started_again_by_an_answer() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "approve the plan").await;
    wait_status(&m, &b.id, SessionStatus::WaitingApproval).await;
    m.ask_teammate(&a.id, "Builder", "Which port?").unwrap();
    m.stop_by_request(&a.id).await.unwrap();
    // The teammate answers once it is free; the answer waits for the asker.
    m.respond_approval(&b.id, "ap1", approve()).await.unwrap();
    wait_feature(&m, &owner.id, |f| {
        f.one_on_ones[0].status == OneOnOneStatus::Answered
    })
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(count_sent(&calls, "[Aura] Answer from a teammate"), 0);
    // The user sets it going again: then it gets the answer.
    m.send(
        &a.id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_sent(&calls, "[Aura] Answer from a teammate.", 1).await;
    wait_feature(&m, &owner.id, |f| f.one_on_ones[0].delivered).await;
}

// ---------------------------------------------------------- live meetings

async fn allow_live(m: &Manager, rounds: u32) {
    m.set_meeting_settings(MeetingSettings {
        mode: MeetingMode::Live,
        max_rounds: rounds,
        turn_words: 100,
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn a_live_meeting_goes_round_by_round_and_its_chair_steers_and_closes_it() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 2).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let prompt = provider.prompts.lock()[0].clone().unwrap();
    assert!(prompt.contains("## Meetings: live allowed"), "{prompt}");
    assert!(prompt.contains("about 100 words") && prompt.contains("at most 2 rounds"));
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let b = teammate(&m, &calls, &owner.id, "Builder", "build").await;
    let reports = sent_reports(&calls).len();
    let attention = m.get_session(&a.id).unwrap().attention;

    // The mode follows the setting: live.
    let held = m
        .hold_meeting(&owner.id, meeting("Toggle", &["Designer", "Builder"]))
        .await
        .unwrap();
    assert_eq!(held.mode, MeetingMode::Live);
    assert_eq!((held.round, held.max_rounds, held.turn_words), (1, 2, 100));
    assert!(wait_cards(&m, &owner.id, 1)
        .await
        .contains(&("meeting".into(), "m1".into())));

    // The attendees speak in turn, each sent the thread so far.
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 2).await;
    assert!(
        turns[0].contains("It is your turn to speak, as Designer")
            && turns[0].contains("You speak first")
            && turns[0].contains("in at most 100 words")
            && turns[0].contains("Speaking in this order: Designer, you, Builder"),
        "{}",
        turns[0]
    );
    assert!(
        turns[1].contains("as Builder") && turns[1].contains("#### Round 1\n**Designer:** hello\n"),
        "{}",
        turns[1]
    );
    // After the round the chair gets it in one message, and no worker reports.
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    assert!(
        notes[0].contains("Round 1 of at most 2 is over.")
            && notes[0].contains("**Designer:** hello\n**Builder:** hello\n")
            && notes[0].contains("`continue_meeting`"),
        "{}",
        notes[0]
    );
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].status, MeetingStatus::WaitingOnChair);
    assert_eq!(f.meetings[0].turns.len(), 2);
    assert!(f.meetings[0]
        .turns
        .iter()
        .all(|t| t.status == AttendeeStatus::Answered && t.text.as_deref() == Some("hello")));
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        sent_reports(&calls).len(),
        reports,
        "{:?}",
        sent_reports(&calls)
    );
    assert_eq!(m.get_session(&a.id).unwrap().attention, attention);

    // The chair steers a second round; the thread goes with it.
    let err = |r: anyhow::Result<Meeting>| r.unwrap_err().to_string();
    assert!(err(m.continue_meeting(&owner.id, "m1", " ")).contains("`steer` is required"));
    let m2 = m
        .continue_meeting(&owner.id, "m1", "Settle the icon")
        .unwrap();
    assert_eq!((m2.round, m2.status), (2, MeetingStatus::Collecting));
    assert!(err(m.continue_meeting(&owner.id, "m1", "more")).contains("still under way"));
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 3).await;
    assert!(
        turns[2].contains("round 2 of at most 2")
            && turns[2].contains(
                "**Builder:** hello\n\n#### Round 2\n**Owner (chair):** Settle the icon\n"
            ),
        "{}",
        turns[2]
    );
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 2).await;
    assert!(
        notes[1].contains("Round 2 of at most 2 is over.")
            && notes[1].contains("**Owner (chair):** Settle the icon")
            && notes[1].contains("That was the last round")
            && !notes[1].contains("Round 1 of"),
        "{}",
        notes[1]
    );
    wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status == MeetingStatus::WaitingOnChair && f.meetings[0].delivered
    })
    .await;
    // The round cap holds.
    assert!(err(m.continue_meeting(&owner.id, "m1", "again")).contains("had its 2 rounds"));

    // The chair closes it with its outcome; a decision still links to it.
    let closed = m
        .close_meeting(&owner.id, "m1", "Moon icon, top right")
        .unwrap();
    assert_eq!(closed.status, MeetingStatus::Complete);
    assert_eq!(closed.outcome.as_deref(), Some("Moon icon, top right"));
    assert!(closed.ended_at.is_some());
    let d = m
        .record_decision(&owner.id, "Moon icon", "Both agreed", Some("m1"))
        .unwrap();
    assert_eq!(
        m.feature(&owner.id).unwrap().meetings[0].decision_ids,
        [d.id]
    );
    assert!(
        err(m.close_meeting(&owner.id, "m1", "again")).contains("closed with its outcome already")
    );
    assert!(err(m.continue_meeting(&owner.id, "m1", "again")).contains("is closed"));
    // Four turns, two rounds of notes: nothing twice.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(count_sent(&calls, "[Aura] Live meeting."), 4);
    assert_eq!(count_sent(&calls, "[Aura] Live meeting notes."), 2);
    assert_eq!(sent_reports(&calls).len(), reports);
    let _ = b;
}

#[tokio::test]
async fn live_meetings_are_refused_in_written_mode_and_held_back_by_reviews() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m
        .create_session(CreateSessionOpts {
            autonomy: checkpoints(vec![Checkpoint::AfterDesign]),
            ..owner_opts(&cwd, "")
        })
        .await
        .unwrap();
    let prompt = provider.prompts.lock()[0].clone().unwrap();
    assert!(prompt.contains("## Meetings: written"), "{prompt}");
    teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let live = |topic: &str| MeetingSpec {
        mode: Some(MeetingMode::Live),
        ..meeting(topic, &["Designer"])
    };
    let err = |r: anyhow::Result<Meeting>| r.unwrap_err().to_string();

    // Written by default: live is refused, written goes ahead.
    let e = err(m.hold_meeting(&owner.id, live("x")).await);
    assert!(e.contains("the user set meetings to written:"), "{e}");
    let written = m
        .hold_meeting(&owner.id, meeting("Plain", &["Designer"]))
        .await
        .unwrap();
    assert_eq!(written.mode, MeetingMode::Written);
    wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    let e = err(m.continue_meeting(&owner.id, "m1", "go on"));
    assert!(e.contains("is written"), "{e}");

    // This feature's own mode allows it, with the setting's round cap.
    m.set_feature_meeting_mode(&owner.id, Some(MeetingMode::Live))
        .await
        .unwrap();
    let held = m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                rounds: Some(9),
                ..live("Live")
            },
        )
        .await
        .unwrap();
    assert_eq!((held.mode, held.max_rounds), (MeetingMode::Live, 2));
    wait_feature(&m, &owner.id, |f| {
        f.meetings[1].status == MeetingStatus::WaitingOnChair && f.meetings[1].delivered
    })
    .await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    // Live everywhere, but this feature keeps to written.
    allow_live(&m, 3).await;
    m.set_feature_meeting_mode(&owner.id, Some(MeetingMode::Written))
        .await
        .unwrap();
    let e = err(m.hold_meeting(&owner.id, live("x")).await);
    assert!(e.contains("written for this feature"), "{e}");
    m.set_feature_meeting_mode(&owner.id, None).await.unwrap();

    // An open checkpoint review holds the next round and new meetings.
    m.checkpoint(&owner.id, Checkpoint::AfterDesign, "Designs in docs/")
        .unwrap();
    let e = err(m.continue_meeting(&owner.id, "m2", "go on"));
    assert!(e.contains("wait for the user's review"), "{e}");
    let e = err(m.hold_meeting(&owner.id, live("x")).await);
    assert!(e.contains("wait for the user's review"), "{e}");
    // Closing is not work: it goes.
    let closed = m
        .close_meeting(&owner.id, "m2", "Decided without it")
        .unwrap();
    assert_eq!(closed.status, MeetingStatus::Complete);
    // A written meeting that closed records its outcome too.
    let plain = m.close_meeting(&owner.id, "m1", "Kept it").unwrap();
    assert_eq!(plain.outcome.as_deref(), Some("Kept it"));
}

#[tokio::test]
async fn a_live_meeting_goes_on_at_its_turn_after_a_restart_without_saying_anything_twice() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, calls, _provider) = owner_setup(store.clone());
        allow_live(&m, 2).await;
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        teammate(&m, &calls, &owner.id, "Designer", "look").await;
        let busy = teammate(&m, &calls, &owner.id, "Builder", "approve the plan").await;
        wait_status(&m, &busy.id, SessionStatus::WaitingApproval).await;
        m.hold_meeting(&owner.id, meeting("Restart", &["Designer", "Builder"]))
            .await
            .unwrap();
        // The designer spoke; the builder's turn waits until it is free.
        let f = wait_feature(&m, &owner.id, |f| {
            f.meetings[0].turns[0].status == AttendeeStatus::Answered
        })
        .await;
        assert_eq!(f.meetings[0].turns[1].status, AttendeeStatus::Invited);
        m.shutdown().await;
        assert_eq!(count_sent(&calls, "[Aura] Live meeting."), 1);
        assert_eq!(count_sent(&calls, "[Aura] Live meeting notes"), 0);
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store.clone());
    m.restore().unwrap();
    // Only the builder is given its turn, with the designer's in the thread.
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    assert!(
        turns[0].contains("as Builder") && turns[0].contains("**Designer:** hello"),
        "{}",
        turns[0]
    );
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    assert!(notes[0].contains("**Builder:** hello"), "{}", notes[0]);
    let f = wait_feature(&m, &owner_id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].status, MeetingStatus::WaitingOnChair);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(count_sent(&calls, "[Aura] Live meeting."), 1);
    assert_eq!(count_sent(&calls, "[Aura] Live meeting notes."), 1);
    m.shutdown().await;

    // Again: the round's notes were delivered, so nothing is sent again.
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        count_sent(&calls, "[Aura] Live meeting"),
        0,
        "{:?}",
        calls.lock()
    );
    let f = m.feature(&owner_id).unwrap();
    assert_eq!(f.meetings[0].status, MeetingStatus::WaitingOnChair);
    // The chair takes it from there.
    m.continue_meeting(&owner_id, "m1", "Decide the port")
        .unwrap();
    wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
}

#[tokio::test]
async fn a_live_rounds_time_runs_out_and_a_deleted_speaker_misses_its_turns() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 3).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    teammate(&m, &calls, &owner.id, "Designer", "look").await;
    let busy = teammate(&m, &calls, &owner.id, "Builder", "approve the plan").await;
    wait_status(&m, &busy.id, SessionStatus::WaitingApproval).await;
    tokio::time::pause();
    m.hold_meeting(
        &owner.id,
        MeetingSpec {
            timeout_minutes: Some(1),
            ..meeting("Slow", &["Builder", "Designer"])
        },
    )
    .await
    .unwrap();
    // The busy builder speaks first, so nothing happens until the round's
    // time is up. Its deadline timer may register a little later: time goes
    // on in steps until the round is over, however the tasks were scheduled.
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(61)).await;
        tokio::task::yield_now().await;
        if m.feature(&owner.id).unwrap().meetings[0].status != MeetingStatus::Collecting {
            break;
        }
    }
    tokio::time::resume();
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    assert!(
        notes[0].contains("**Builder:** (no turn: no answer within a minute)")
            && notes[0].contains("**Designer:** (no turn: no answer within a minute)"),
        "{}",
        notes[0]
    );
    assert_eq!(count_sent(&calls, "[Aura] Live meeting."), 0);
    wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    // Deleted, the builder misses the next round and the designer speaks.
    m.delete_worker(&owner.id, &busy.id).await.unwrap();
    let next = m
        .continue_meeting(&owner.id, "m1", "Without the builder")
        .unwrap();
    let speakers: Vec<&str> = next
        .round_turns(2)
        .filter(|t| !t.chair)
        .map(|t| t.name.as_str())
        .collect();
    assert_eq!(speakers, ["Designer"]);
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    assert!(
        turns[0].contains("Speaking in this order: Designer, you\n"),
        "{}",
        turns[0]
    );
    wait_sent(&calls, "[Aura] Live meeting notes.", 2).await;
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    let closed = m.close_meeting(&owner.id, "m1", "Designer's call").unwrap();
    assert_eq!(
        closed.status,
        MeetingStatus::Incomplete,
        "round 1 had no turns"
    );
    assert_eq!(f.meetings[0].round, 2);
}

/// The live meeting turns sent, in order.
fn turns_sent(calls: &Calls) -> Vec<String> {
    calls
        .lock()
        .iter()
        .filter_map(|c| {
            c.strip_prefix("send:")
                .filter(|t| t.starts_with("[Aura] Live meeting."))
                .map(str::to_string)
        })
        .collect()
}

#[tokio::test]
async fn a_live_turn_that_fails_before_the_speaker_took_it_goes_again_and_is_not_missed() {
    let (m, calls, provider) = owner_setup(Default::default());
    m.set_note_retry_delays(vec![Duration::from_millis(50)]);
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 2).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    teammate(&m, &calls, &owner.id, "Builder", "build").await;
    provider.knobs.lock().no_echo = true;
    m.hold_meeting(&owner.id, meeting("Retry", &["Designer", "Builder"]))
        .await
        .unwrap();
    wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    let first = turns_sent(&calls)[0].clone();
    provider.knobs.lock().no_echo = false;
    // The agent shows the turn, then its turn fails before any output.
    let t = turn(&a.id, "failed-before-receipt", TurnStatus::Running);
    push(
        &provider,
        Event::TurnStarted {
            session_id: a.id.clone(),
            turn: t.clone(),
        },
    );
    push(
        &provider,
        Event::ItemCompleted {
            session_id: a.id.clone(),
            item: Item::new(&a.id, Some(t.id.clone()), ItemKind::UserMessage)
                .with_text(first.clone())
                .completed(),
        },
    );
    push(
        &provider,
        Event::TurnCompleted {
            session_id: a.id.clone(),
            turn: Turn {
                status: TurnStatus::Failed,
                error: Some("overloaded".into()),
                ..t
            },
        },
    );
    // The same turn goes again; the designer's answer counts, then the builder speaks.
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 3).await;
    assert_eq!(
        turns[1],
        format!("send:{first}"),
        "the same turn, unchanged"
    );
    assert!(
        turns[2].contains("as Builder") && turns[2].contains("**Designer:** hello"),
        "{}",
        turns[2]
    );
    let f = wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status == MeetingStatus::WaitingOnChair
    })
    .await;
    assert!(f.meetings[0]
        .turns
        .iter()
        .all(|t| t.status == AttendeeStatus::Answered));
}

#[tokio::test]
async fn a_live_turn_that_fails_after_the_speaker_took_it_is_missed_and_the_next_one_speaks() {
    let (m, calls, provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 2).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
    teammate(&m, &calls, &owner.id, "Builder", "build").await;
    provider.knobs.lock().no_echo = true;
    m.hold_meeting(&owner.id, meeting("Fails", &["Designer", "Builder"]))
        .await
        .unwrap();
    wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    let first = turns_sent(&calls)[0].clone();
    provider.knobs.lock().no_echo = false;
    // The agent took the turn in (it wrote), then its turn failed.
    let t = turn(&a.id, "failed-after-receipt", TurnStatus::Running);
    push(
        &provider,
        Event::TurnStarted {
            session_id: a.id.clone(),
            turn: t.clone(),
        },
    );
    push(
        &provider,
        Event::ItemCompleted {
            session_id: a.id.clone(),
            item: Item::new(&a.id, Some(t.id.clone()), ItemKind::UserMessage)
                .with_text(first)
                .completed(),
        },
    );
    push(
        &provider,
        Event::ItemCompleted {
            session_id: a.id.clone(),
            item: Item::new(&a.id, Some(t.id.clone()), ItemKind::AgentMessage)
                .with_text("half a thought")
                .completed(),
        },
    );
    push(
        &provider,
        Event::TurnCompleted {
            session_id: a.id.clone(),
            turn: Turn {
                status: TurnStatus::Failed,
                error: Some("overloaded".into()),
                ..t
            },
        },
    );
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 2).await;
    assert!(
        turns[1].contains("as Builder")
            && turns[1].contains("**Designer:** (no turn: its turn failed: overloaded)"),
        "{}",
        turns[1]
    );
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    let mt = &f.meetings[0];
    assert_eq!(mt.status, MeetingStatus::WaitingOnChair);
    assert_eq!(mt.turns[0].status, AttendeeStatus::Missing);
    assert_eq!(
        mt.turns[0].text, None,
        "only a completed turn's reply counts"
    );
    // It still speaks in the next round: a failed turn is not gone for good.
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    let next = m.continue_meeting(&owner.id, "m1", "Again").unwrap();
    assert_eq!(next.round_turns(2).filter(|t| !t.chair).count(), 2);
    wait_sent(&calls, "[Aura] Live meeting notes.", 2).await;
    assert_eq!(count_sent(&calls, "[Aura] Live meeting."), 2 + 2);
}

#[tokio::test]
async fn a_speaker_the_user_stopped_or_archived_skips_every_turn_left() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 3).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let a = teammate(&m, &calls, &owner.id, "Designer", "approve the plan").await;
    teammate(&m, &calls, &owner.id, "Builder", "build").await;
    let c = teammate(&m, &calls, &owner.id, "Tester", "approve the plan").await;
    wait_status(&m, &a.id, SessionStatus::WaitingApproval).await;
    wait_status(&m, &c.id, SessionStatus::WaitingApproval).await;
    let reports = sent_reports(&calls).len();
    m.hold_meeting(
        &owner.id,
        meeting("Gone", &["Designer", "Builder", "Tester"]),
    )
    .await
    .unwrap();
    // The designer is busy, so its turn waits; the user stops it.
    m.stop_by_request(&a.id).await.unwrap();
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    assert!(turns[0].contains("as Builder"), "{}", turns[0]);
    // The tester's turn waits too; the user archives it, which ends the round.
    wait_feature(&m, &owner.id, |f| {
        f.meetings[0].turns[1].status == AttendeeStatus::Answered
    })
    .await;
    m.set_archived(&c.id, true).await.unwrap();
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    assert!(
        notes[0].contains("**Designer:** (no turn: Designer was stopped)")
            && notes[0].contains("**Builder:** hello")
            && notes[0].contains("**Tester:** (no turn: Tester was archived)"),
        "{}",
        notes[0]
    );
    let f = wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].left, [a.id.clone(), c.id.clone()]);
    wait_status(&m, &owner.id, SessionStatus::Idle).await;

    // Set going again, the designer does not get its old turn, nor a new one.
    m.send(
        &a.id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_status(&m, &a.id, SessionStatus::Idle).await;
    let next = m.continue_meeting(&owner.id, "m1", "Without them").unwrap();
    let speakers: Vec<&str> = next
        .round_turns(2)
        .filter(|t| !t.chair)
        .map(|t| t.name.as_str())
        .collect();
    assert_eq!(speakers, ["Builder"]);
    wait_sent(&calls, "[Aura] Live meeting notes.", 2).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let turns = turns_sent(&calls);
    assert_eq!(turns.len(), 2, "{turns:#?}");
    assert!(turns.iter().all(|t| t.contains("as Builder")));
    // Its turns were no work it reports.
    assert!(sent_reports(&calls).len() <= reports + 1);
}

#[tokio::test]
async fn a_live_turn_cut_off_by_a_restart_is_given_again_not_taken_from_its_partial_reply() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, calls, provider) = owner_setup(store.clone());
        allow_live(&m, 2).await;
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        let a = teammate(&m, &calls, &owner.id, "Designer", "look").await;
        provider.knobs.lock().no_echo = true;
        m.hold_meeting(&owner.id, meeting("Cut", &["Designer"]))
            .await
            .unwrap();
        wait_sent(&calls, "[Aura] Live meeting.", 1).await;
        let first = turns_sent(&calls)[0].clone();
        // The designer takes its turn in and starts writing; the daemon goes.
        let t = turn(&a.id, "cut-off", TurnStatus::Running);
        push(
            &provider,
            Event::TurnStarted {
                session_id: a.id.clone(),
                turn: t.clone(),
            },
        );
        push(
            &provider,
            Event::ItemCompleted {
                session_id: a.id.clone(),
                item: Item::new(&a.id, Some(t.id.clone()), ItemKind::UserMessage)
                    .with_text(first)
                    .completed(),
            },
        );
        push(
            &provider,
            Event::ItemCompleted {
                session_id: a.id.clone(),
                item: Item::new(&a.id, Some(t.id.clone()), ItemKind::AgentMessage)
                    .with_text("half a thought")
                    .completed(),
            },
        );
        wait_feature(&m, &owner.id, |f| {
            f.meetings[0].turns[0].status == AttendeeStatus::Asked
        })
        .await;
        m.shutdown().await;
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    // The turn went with the daemon: it is given again, and its answer counts.
    let turns = wait_sent(&calls, "[Aura] Live meeting.", 1).await;
    assert!(turns[0].contains("as Designer"), "{}", turns[0]);
    let f = wait_feature(&m, &owner_id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].turns[0].text.as_deref(), Some("hello"));
    let notes = wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    assert!(!notes[0].contains("half a thought"), "{}", notes[0]);
}

// ------------------------------------------------- suggested specialists

/// A cheap model that answers what the test scripts and keeps what it was asked.
#[derive(Default)]
struct FakeModel {
    answer: Mutex<String>,
    asked: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl aura_core::suggestions::SuggestionModel for FakeModel {
    async fn complete(
        &self,
        settings: &SuggestionSettings,
        prompt: &str,
        _schema: &serde_json::Value,
    ) -> anyhow::Result<String> {
        assert_eq!(settings.model, "haiku");
        self.asked.lock().push(prompt.to_string());
        Ok(self.answer.lock().clone())
    }
}

const MIGRATIONS: &str = r#"{"roles":[
    {"name":"Migration writer","role":"Writes database migrations","description":"SQL migrations that roll back","instructions":"Write reversible SQL migrations and test the rollback.","briefs":["b1","b2"]},
    {"name":"QA Tester","role":"Tests features","description":"","instructions":"Test it.","briefs":["b1","b2"]}
]}"#;

async fn adhoc(m: &Manager, calls: &Calls, owner: &str, title: &str, brief: &str) {
    let reports = sent_reports(calls).len();
    m.start_worker(
        owner,
        WorkerSpec {
            agent: "claude".into(),
            prompt: brief.into(),
            title: Some(title.into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_reports(calls, reports + 1).await;
    wait_status(m, owner, SessionStatus::Idle).await;
}

#[tokio::test]
async fn repeated_ad_hoc_roles_become_suggestions_from_a_cheap_model_pass() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let model = Arc::new(FakeModel::default());
    *model.answer.lock() = MIGRATIONS.into();
    m.set_suggestion_model(model.clone());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let first = m
        .create_session(owner_opts(&cwd, "Orders export"))
        .await
        .unwrap();
    adhoc(
        &m,
        &calls,
        &first.id,
        "Migration writer",
        "Write the SQL migrations for the orders table and check they roll back.",
    )
    .await;
    adhoc(
        &m,
        &calls,
        &first.id,
        "Copy editor",
        "Polish the wording of the onboarding screens.",
    )
    .await;

    // Ad-hoc workers are kept with their brief, role and feature.
    let briefs = m.adhoc_briefs().unwrap();
    assert_eq!(briefs.len(), 2);
    assert_eq!(
        briefs[0].summary,
        "Migration writer: Write the SQL migrations for the orders table and check they roll back"
    );
    assert_eq!(briefs[0].feature, "Orders export");
    assert_eq!(briefs[0].project, cwd);

    // One of a kind is no repeated work: the model does not run.
    let run = m.suggest_specialists(Some(&first.id)).await.unwrap();
    assert!(
        run.suggestions.is_empty() && run.note.contains("No two"),
        "{}",
        run.note
    );
    assert!(model.asked.lock().is_empty());

    // The same role in a second feature, whose owner goes: its brief stays.
    let second = m
        .create_session(owner_opts(&cwd, "Invoices"))
        .await
        .unwrap();
    adhoc(
        &m,
        &calls,
        &second.id,
        "Migration writer",
        "Write SQL migrations for the invoices table; make sure they roll back cleanly.",
    )
    .await;
    m.delete(&second.id, false).await.unwrap();
    assert_eq!(m.adhoc_briefs().unwrap().len(), 3);

    // Off: nothing runs.
    m.set_suggestion_settings(SuggestionSettings {
        enabled: false,
        ..Default::default()
    })
    .unwrap();
    let run = m.suggest_specialists(None).await.unwrap();
    assert!(run.note.contains("off"), "{}", run.note);
    assert!(model.asked.lock().is_empty());
    m.set_suggestion_settings(SuggestionSettings::default())
        .unwrap();

    // On: the model reads the two alike, bounded, and finds the role; the
    // tester is left out, a specialist covers it.
    let mut rx = m.subscribe();
    let run = m.suggest_specialists(Some(&first.id)).await.unwrap();
    assert_eq!(model.asked.lock().len(), 1);
    let asked = model.asked.lock()[0].clone();
    assert!(asked.len() <= aura_core::suggestions::MODEL_INPUT_LIMIT);
    assert!(
        asked.contains("Migration writer · feature: Invoices") && !asked.contains("onboarding"),
        "{asked}"
    );
    assert!(
        asked.contains("- Tester (QA) (tester)"),
        "existing specialists are named: {asked}"
    );
    assert_eq!(run.suggestions.len(), 1, "{}", run.note);
    let s = &run.suggestions[0];
    assert_eq!(
        (s.id.as_str(), s.specialist.id.as_str()),
        ("r1", "migration-writer")
    );
    assert_eq!(s.status, SuggestionStatus::Pending);
    assert_eq!(
        s.specialist.scope,
        SpecialistScope::Project,
        "both briefs come from one repository"
    );
    assert_eq!(s.specialist.project.as_deref(), Some(cwd.as_str()));
    assert_eq!(s.evidence.len(), 2);
    assert!(
        s.reason.contains("2 ad-hoc workers") && s.reason.contains("2 features"),
        "{}",
        s.reason
    );
    assert!(wait_cards(&m, &first.id, 1)
        .await
        .contains(&("role_suggestion".into(), "r1".into())));
    let announced = drain(&mut rx).await;
    assert!(announced.iter().any(|e| matches!(e, Event::SpecialistSuggestionsUpdated { suggestions } if suggestions.len() == 1)));
    // Nothing is created until the user says so.
    assert!(m
        .specialists(Some(&cwd))
        .unwrap()
        .iter()
        .all(|x| x.id != "migration-writer"));

    // Asked again, the same briefs are not looked at again.
    let run = m.suggest_specialists(None).await.unwrap();
    assert!(
        run.suggestions.is_empty() && run.note.contains("No two"),
        "{}",
        run.note
    );
    assert_eq!(model.asked.lock().len(), 1);

    // Dismissed, it is not made again from the same briefs, also when the
    // model finds it once more among new ones.
    m.resolve_role_suggestion("r1", false, None).unwrap();
    assert!(m
        .resolve_role_suggestion("r1", true, None)
        .unwrap_err()
        .to_string()
        .contains("dismissed already"));
    let third = m.create_session(owner_opts(&cwd, "Refunds")).await.unwrap();
    adhoc(
        &m,
        &calls,
        &third.id,
        "Migration writer",
        "Write the SQL migration for the refunds table, with a rollback.",
    )
    .await;
    // The briefs come most recent first: the refunds, invoices, then orders.
    *model.answer.lock() = r#"{"roles":[{"name":"Migration writer","role":"Writes migrations","description":"","instructions":"Write reversible migrations.","briefs":["b2","b3"]}]}"#.into();
    let run = m.suggest_specialists(Some(&third.id)).await.unwrap();
    assert_eq!(model.asked.lock().len(), 2);
    assert!(run.suggestions.is_empty(), "{}", run.note);
    assert!(run.note.contains("suggested before"), "{}", run.note);
    // With a new brief behind it, it is suggested again.
    *model.answer.lock() = r#"{"roles":[{"name":"Migration writer","role":"Writes migrations","description":"","instructions":"Write reversible migrations.","briefs":["b1","b2","b3"]}]}"#.into();
    let fourth = m.create_session(owner_opts(&cwd, "Payouts")).await.unwrap();
    adhoc(
        &m,
        &calls,
        &fourth.id,
        "Migration writer",
        "Write SQL migrations for payouts that roll back.",
    )
    .await;
    let run = m.suggest_specialists(Some(&fourth.id)).await.unwrap();
    assert_eq!(run.suggestions.len(), 1, "{}", run.note);
    assert_eq!(run.suggestions[0].id, "r2");

    // Accepted, it becomes a specialist once.
    let accepted = m.resolve_role_suggestion("r2", true, None).unwrap();
    assert_eq!(accepted.status, SuggestionStatus::Accepted);
    assert_eq!(accepted.accepted_id.as_deref(), Some("migration-writer"));
    assert!(m
        .specialists(Some(&cwd))
        .unwrap()
        .iter()
        .any(|x| x.id == "migration-writer"));
    assert!(m.resolve_role_suggestion("r2", true, None).is_err());
    let all = m.role_suggestions().unwrap();
    assert_eq!(
        all.iter().map(|s| s.status).collect::<Vec<_>>(),
        [SuggestionStatus::Dismissed, SuggestionStatus::Accepted]
    );
}

#[tokio::test]
async fn delivering_a_feature_looks_for_repeated_roles_in_the_background() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let model = Arc::new(FakeModel::default());
    *model.answer.lock() = MIGRATIONS.into();
    m.set_suggestion_model(model.clone());
    let one = tempfile::tempdir().unwrap();
    let two = tempfile::tempdir().unwrap();
    let (a, b) = (
        one.path().to_string_lossy().to_string(),
        two.path().to_string_lossy().to_string(),
    );
    let first = m.create_session(owner_opts(&a, "Orders")).await.unwrap();
    adhoc(
        &m,
        &calls,
        &first.id,
        "Migration writer",
        "Write the SQL migrations for the orders table and check they roll back.",
    )
    .await;
    let owner = m.create_session(owner_opts(&b, "Invoices")).await.unwrap();
    adhoc(
        &m,
        &calls,
        &owner.id,
        "Migration writer",
        "Write SQL migrations for the invoices table; make sure they roll back cleanly.",
    )
    .await;
    m.deliver_report(&owner.id, report_spec()).unwrap();
    // Found in two repositories, it is suggested for every project, in the delivering owner's chat.
    let cards = wait_cards(&m, &owner.id, 2).await;
    assert!(
        cards.contains(&("role_suggestion".into(), "r1".into())),
        "{cards:?}"
    );
    let s = &m.role_suggestions().unwrap()[0];
    assert_eq!(s.specialist.scope, SpecialistScope::Global);
    assert_eq!(s.owner_id.as_deref(), Some(owner.id.as_str()));
    // Without a model, a pass that needs one says so.
    let (m, _calls, _provider) = owner_setup(Default::default());
    m.save_specialist(specialist("x", "y")).unwrap();
    let run = m.suggest_specialists(None).await.unwrap();
    assert!(run.note.contains("No two"), "{}", run.note);
}

// ------------------------------------------------- final review fixes

#[tokio::test]
async fn an_owner_the_user_stopped_is_sent_nothing_until_the_user_resumes_it() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    allow_live(&m, 2).await;
    let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
    let designer = teammate(&m, &calls, &owner.id, "Designer", "approve the plan").await;
    let builder = teammate(&m, &calls, &owner.id, "Builder", "build").await;
    wait_status(&m, &designer.id, SessionStatus::WaitingApproval).await;
    let q = m
        .ask_user(
            &owner.id,
            AskSpec {
                question: "Which theme first?".into(),
                ..Default::default()
            },
        )
        .unwrap();
    m.hold_meeting(&owner.id, meeting("Live", &["Designer"]))
        .await
        .unwrap();
    let reports = sent_reports(&calls).len();
    m.stop_by_request(&owner.id).await.unwrap();

    // While it is stopped: a teammate asks it, the user answers its question,
    // the live round ends (the designer answers once free), and the
    // designer's own work ends, which is a report.
    m.ask_owner(&builder.id, "Is the beta in scope?").unwrap();
    m.answer_question(&owner.id, &q.id, None, "Dark".into())
        .unwrap();
    m.respond_approval(&designer.id, "ap1", approve())
        .await
        .unwrap();
    wait_feature(&m, &owner.id, |f| {
        f.meetings[0].status == MeetingStatus::WaitingOnChair
    })
    .await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    for held in [
        "[Aura] Live meeting notes",
        "[Aura] Question from a teammate",
        "[Aura] Decision from the user",
    ] {
        assert_eq!(count_sent(&calls, held), 0, "{held} restarted the owner");
    }
    assert_eq!(
        sent_reports(&calls).len(),
        reports,
        "a report restarted the owner"
    );
    assert!(!m
        .send_when_free(&owner.id, "[Aura] Review. x".into())
        .await
        .unwrap());

    // The user sets it going again: then everything comes, one at a time.
    m.send(
        &owner.id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_sent(&calls, "[Aura] Live meeting notes.", 1).await;
    wait_sent(&calls, "[Aura] Question from a teammate.", 1).await;
    wait_sent(&calls, "[Aura] Decision from the user.", 1).await;
    wait_reports(&calls, reports + 1).await;
}

#[tokio::test]
async fn an_owner_the_user_stopped_stays_stopped_across_a_restart() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, _calls, _provider) = owner_setup(store.clone());
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        let q = m
            .ask_user(
                &owner.id,
                AskSpec {
                    question: "Which theme first?".into(),
                    ..Default::default()
                },
            )
            .unwrap();
        m.stop_by_request(&owner.id).await.unwrap();
        m.answer_question(&owner.id, &q.id, None, "Dark".into())
            .unwrap();
        m.shutdown().await;
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(count_sent(&calls, "[Aura] Decision from the user"), 0);
    m.send(
        &owner_id,
        Input {
            text: "go on".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_sent(&calls, "[Aura] Decision from the user.", 1).await;
}

#[tokio::test]
async fn a_folderless_owner_meets_its_team_without_naming_a_folder() {
    let (m, calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    m.enable_orchestrator_dirs(dir.path().join("owners"));
    let owner = m.create_session(owner_opts("", "")).await.unwrap();
    assert!(owner.folderless);
    m.start_worker(
        &owner.id,
        WorkerSpec {
            agent: "claude".into(),
            prompt: "look".into(),
            title: Some("Designer".into()),
            cwd: Some(dir.path().to_string_lossy().to_string()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    wait_reports(&calls, 1).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    // Its own team needs no folder, written or live.
    m.hold_meeting(&owner.id, meeting("Written", &["Designer"]))
        .await
        .unwrap();
    wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
    wait_status(&m, &owner.id, SessionStatus::Idle).await;
    m.set_feature_meeting_mode(&owner.id, Some(MeetingMode::Live))
        .await
        .unwrap();
    let live = m
        .hold_meeting(&owner.id, meeting("Live", &["Designer"]))
        .await
        .unwrap();
    assert_eq!(live.mode, MeetingMode::Live);
    // Guests are hired, so they need one.
    let err = m
        .hold_meeting(
            &owner.id,
            MeetingSpec {
                guests: vec!["tester".into()],
                ..meeting("Guests", &[])
            },
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("`cwd` is required"), "{err}");
}

#[tokio::test]
async fn a_restart_after_a_live_rounds_deadline_keeps_the_answers_its_transcripts_hold() {
    let store: Arc<MemoryStore> = Default::default();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner_id = {
        let (m, calls, _provider) = owner_setup(store.clone());
        allow_live(&m, 2).await;
        let owner = m.create_session(owner_opts(&cwd, "")).await.unwrap();
        teammate(&m, &calls, &owner.id, "Designer", "look").await;
        m.hold_meeting(&owner.id, meeting("Recovery", &["Designer"]))
            .await
            .unwrap();
        wait_feature(&m, &owner.id, |f| f.meetings[0].delivered).await;
        m.shutdown().await;
        // As if the daemon went between the designer's turn completing and
        // its answer being recorded, and came back after the round's deadline.
        let mut f = m.feature(&owner.id).unwrap();
        let mt = &mut f.meetings[0];
        mt.status = MeetingStatus::Collecting;
        mt.delivered = false;
        mt.turns[0].status = AttendeeStatus::Asked;
        mt.turns[0].text = None;
        mt.turns[0].at = None;
        mt.attendees[0].status = AttendeeStatus::Asked;
        mt.attendees[0].answer = None;
        mt.deadline = now() - chrono::Duration::minutes(1);
        store
            .save_feature_record(NAMESPACE, &owner.id, &serde_json::to_string(&f).unwrap())
            .unwrap();
        owner.id
    };
    let (m, calls, _provider) = owner_setup(store);
    m.restore().unwrap();
    let f = wait_feature(&m, &owner_id, |f| f.meetings[0].delivered).await;
    assert_eq!(f.meetings[0].turns[0].status, AttendeeStatus::Answered);
    assert_eq!(f.meetings[0].turns[0].text.as_deref(), Some("hello"));
    assert_eq!(f.meetings[0].status, MeetingStatus::WaitingOnChair);
    // The owner had these very notes before the daemon went: not sent twice.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(count_sent(&calls, "[Aura] Live meeting notes"), 0);
    assert_eq!(
        count_sent(&calls, "[Aura] Live meeting."),
        0,
        "not asked again"
    );
}

// ------------------------------------------------------------- workspaces

fn names(list: &[Workspace]) -> Vec<&str> {
    list.iter().map(|w| w.name.as_str()).collect()
}

/// A session as stored by an earlier Aura: `id`, under orchestrator `under`.
fn stored_session(id: &str, orchestrator: bool, under: Option<&str>) -> Session {
    let mut s = Session::new(&CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: "/tmp".into(),
        orchestrator,
        orchestrator_id: under.map(Into::into),
        ..Default::default()
    });
    s.id = id.into();
    s
}

#[tokio::test]
async fn workspaces_have_unique_names_and_aura_keeps_at_least_one() {
    let (m, _calls, _starts, _store) = setup();
    let mut rx = m.subscribe();
    // None stored: the default one is made.
    let list = m.list_workspaces().unwrap();
    assert_eq!(names(&list), vec![DEFAULT_WORKSPACE_NAME]);
    assert_eq!(m.list_workspaces().unwrap(), list, "made once");

    let client = m.create_workspace("  Client X  ").unwrap();
    assert_eq!(client.name, "Client X", "trimmed");
    let research = m.create_workspace("Research").unwrap();
    assert!(client.position < research.position);
    assert_eq!(
        names(&m.list_workspaces().unwrap()),
        vec!["Default", "Client X", "Research"]
    );
    for (bad, why) in [
        ("client x", "already exists"),
        ("   ", "needs a name"),
        (&"x".repeat(41), "at most 40"),
    ] {
        let err = m.create_workspace(bad).unwrap_err().to_string();
        assert!(err.contains(why), "{bad}: {err}");
    }
    assert!(
        m.create_workspace(&"é".repeat(40)).is_ok(),
        "40 characters, not bytes"
    );

    // A rename may change the case of its own name, not take another's.
    assert_eq!(
        m.rename_workspace(&client.id, "CLIENT X").unwrap().name,
        "CLIENT X"
    );
    let err = m
        .rename_workspace(&client.id, "research")
        .unwrap_err()
        .to_string();
    assert!(err.contains("“Research” already exists"), "{err}");
    assert!(m.rename_workspace("nope", "Y").is_err());

    // Every change is announced with the whole list.
    let announced: Vec<Vec<Workspace>> = drain(&mut rx)
        .await
        .into_iter()
        .filter_map(|e| match e {
            Event::WorkspacesChanged { workspaces } => Some(workspaces),
            _ => None,
        })
        .collect();
    assert_eq!(announced.len(), 5, "{announced:?}");
    assert_eq!(announced.last().unwrap(), &m.list_workspaces().unwrap());

    // The last one cannot go.
    for w in m.list_workspaces().unwrap().into_iter().skip(1) {
        m.delete_workspace(&w.id, None).unwrap();
    }
    let only = &m.list_workspaces().unwrap()[0];
    let err = m.delete_workspace(&only.id, None).unwrap_err().to_string();
    assert!(err.contains("needs at least one"), "{err}");
}

#[tokio::test]
async fn a_store_from_before_workspaces_loads_into_a_default_workspace() {
    let store = Arc::new(MemoryStore::default());
    let mut lead = stored_session("lead", true, None);
    lead.group = Some("backend".into());
    lead.pinned = true;
    let worker = stored_session("w1", false, Some("lead"));
    let mut plain = stored_session("plain", false, None);
    plain.archived = true;
    // As an earlier Aura stored them: without the field at all.
    for s in [&lead, &worker, &plain] {
        let mut json = serde_json::to_value(s).unwrap();
        json.as_object_mut().unwrap().remove("workspace");
        let old: Session = serde_json::from_value(json).unwrap();
        assert_eq!(old.workspace, "");
        store.upsert_session(&old).unwrap();
    }
    let task_json = serde_json::json!({
        "id": "t1", "name": "Nightly", "prompt": "check", "agent": "claude",
        "model": null, "effort": null, "permission_mode": null, "sandbox_mode": null,
        "cwd": "/tmp", "enabled": true,
        "schedule": { "unit": "hours", "every": 1 },
        "created_at": "2026-11-01T08:00:00Z", "updated_at": "2026-11-01T08:00:00Z",
        "anchor": "2026-11-01T08:00:00Z"
    });
    store
        .save_feature_record("scheduled_tasks", "t1", &task_json.to_string())
        .unwrap();
    assert_eq!(store.scheduled_tasks().unwrap()[0].workspace, "");

    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let list = m.list_workspaces().unwrap();
    assert_eq!(names(&list), vec!["Default"]);
    let default = &list[0].id;
    for s in [&lead, &worker, &plain] {
        let now = m.get_session(&s.id).unwrap();
        assert_eq!(&now.workspace, default, "{}", s.id);
        // Nothing else changes: the sidebar looks as before.
        assert_eq!(
            (now.group, now.pinned, now.archived, now.last_activity),
            (s.group.clone(), s.pinned, s.archived, s.last_activity)
        );
        assert_eq!(
            &store
                .list_sessions()
                .unwrap()
                .iter()
                .find(|x| x.id == s.id)
                .unwrap()
                .workspace,
            default,
            "stored"
        );
    }
    assert_eq!(&store.scheduled_tasks().unwrap()[0].workspace, default);

    // Idempotent: a second start makes no second default.
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    assert_eq!(m.list_workspaces().unwrap(), list);

    // A session in a workspace gone meanwhile follows its orchestrator, or goes to the first.
    let other = m.create_workspace("Other").unwrap();
    m.set_session_workspace("lead", &other.id).unwrap();
    for id in ["w1", "plain"] {
        let mut s = store
            .list_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap();
        s.workspace = "gone".into();
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    assert_eq!(m.get_session("w1").unwrap().workspace, other.id);
    assert_eq!(&m.get_session("plain").unwrap().workspace, default);
}

#[tokio::test]
async fn sessions_go_where_they_are_asked_or_where_the_user_last_was() {
    let (m, _calls, _starts, _store) = setup();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let create = |workspace: Option<&str>| {
        let m = m.clone();
        let opts = CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            workspace: workspace.map(Into::into),
            ..Default::default()
        };
        async move { m.create_session(opts).await }
    };
    // Nothing yet: the default workspace is made for it.
    let first = create(None).await.unwrap();
    let default = m.list_workspaces().unwrap()[0].id.clone();
    assert_eq!(first.workspace, default);

    let client = m.create_workspace("Client").unwrap();
    let research = m.create_workspace("Research").unwrap();
    assert_eq!(create(Some(&client.id)).await.unwrap().workspace, client.id);
    // Without one: the last active workspace.
    m.touch_workspace(&research.id).unwrap();
    assert_eq!(
        m.last_active_workspace().as_deref(),
        Some(research.id.as_str())
    );
    assert_eq!(create(None).await.unwrap().workspace, research.id);
    assert_eq!(create(Some("")).await.unwrap().workspace, research.id);
    // One that does not exist is refused, and is no place to be active in.
    let err = create(Some("nope")).await.unwrap_err().to_string();
    assert!(err.contains("no workspace `nope`"), "{err}");
    assert!(m.touch_workspace("nope").is_err());

    // A fork stays in its source's workspace, wherever the user is.
    let in_client = create(Some(&client.id)).await.unwrap();
    wait_native_id(&m, &in_client.id).await;
    assert_eq!(m.fork(&in_client.id).await.unwrap().workspace, client.id);
}

#[tokio::test]
async fn workers_start_in_their_orchestrators_workspace() {
    let (m, _calls, _provider) = orchestrator_setup();
    m.enable_orchestration("/opt/aura/aura".into(), "/data".into());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let client = m.create_workspace("Client").unwrap();
    let elsewhere = m.create_workspace("Elsewhere").unwrap();
    let orch = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator: true,
            workspace: Some(client.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    // The user works elsewhere meanwhile.
    m.touch_workspace(&elsewhere.id).unwrap();
    // As the `start_session` tool does.
    let worker = m
        .start_worker(
            &orch.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "x".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(worker.workspace, client.id);
    // A worker made through the API goes there too, whatever it asks for.
    let direct = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd,
            orchestrator_id: Some(orch.id.clone()),
            workspace: Some(elsewhere.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(direct.workspace, client.id);
}

#[tokio::test]
async fn hired_specialists_join_their_owners_workspace() {
    let (m, _calls, _provider) = owner_setup(Default::default());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let team = m.create_workspace("Team").unwrap();
    let owner = m
        .create_session(CreateSessionOpts {
            workspace: Some(team.id.clone()),
            ..owner_opts(&cwd, "Ship it")
        })
        .await
        .unwrap();
    m.touch_workspace(&m.list_workspaces().unwrap()[0].id)
        .unwrap();
    m.save_specialist(specialist("designer", "Design every state."))
        .unwrap();
    // As the `hire` tool does.
    let w = m
        .hire(
            &owner.id,
            HireSpec {
                specialist: "designer".into(),
                worker: WorkerSpec {
                    prompt: "design the toggle".into(),
                    ..Default::default()
                },
            },
        )
        .await
        .unwrap();
    assert_eq!(w.workspace, team.id);
}

#[tokio::test]
async fn moving_an_orchestrator_moves_every_session_under_it() {
    let store = Arc::new(MemoryStore::default());
    for s in [
        stored_session("lead", true, None),
        stored_session("w1", true, Some("lead")),
        stored_session("w1a", false, Some("w1")),
        stored_session("w2", false, Some("lead")),
        stored_session("plain", false, None),
        stored_session("orphan", false, Some("deleted-long-ago")),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let default = m.list_workspaces().unwrap()[0].id.clone();
    let infra = m.create_workspace("Infra").unwrap();
    let before = m.get_session("w1a").unwrap().last_activity;

    let moved = m.set_session_workspace("lead", &infra.id).unwrap();
    assert_eq!(
        moved.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec!["lead", "w1", "w2", "w1a"]
    );
    for id in ["lead", "w1", "w1a", "w2"] {
        assert_eq!(m.get_session(id).unwrap().workspace, infra.id, "{id}");
        let stored = store.list_sessions().unwrap();
        assert_eq!(
            stored.iter().find(|s| s.id == id).unwrap().workspace,
            infra.id
        );
    }
    assert_eq!(m.get_session("plain").unwrap().workspace, default);
    assert_eq!(
        m.get_session("w1a").unwrap().last_activity,
        before,
        "a move is not activity"
    );

    // A worker stays with its orchestrator, even one that orchestrates.
    for id in ["w1", "w2"] {
        let err = m
            .set_session_workspace(id, &default)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("workers stay with their orchestrator"),
            "{err}"
        );
    }
    assert_eq!(m.get_session("w1").unwrap().workspace, infra.id);
    // One whose orchestrator is gone moves on its own.
    assert_eq!(
        m.set_session_workspace("orphan", &infra.id).unwrap().len(),
        1
    );
    // Nowhere to go.
    assert!(m.set_session_workspace("lead", "nope").is_err());
    assert!(m.set_session_workspace("nope", &infra.id).is_err());
    // Moving to where it is already changes nothing, and says so.
    let mut rx = m.subscribe();
    assert_eq!(m.set_session_workspace("lead", &infra.id).unwrap().len(), 4);
    assert!(drain(&mut rx).await.is_empty());
}

#[tokio::test]
async fn deleting_a_workspace_moves_its_sessions_and_tasks_and_deletes_none() {
    let store = Arc::new(MemoryStore::default());
    for s in [
        stored_session("lead", true, None),
        stored_session("w1", false, Some("lead")),
        stored_session("stay", false, None),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let default = m.list_workspaces().unwrap()[0].id.clone();
    let old = m.create_workspace("Old").unwrap();
    let target = m.create_workspace("Target").unwrap();
    let empty = m.create_workspace("Empty").unwrap();
    m.set_session_workspace("lead", &old.id).unwrap();
    let mut task: ScheduledTask = serde_json::from_value(serde_json::json!({
        "id": "t1", "name": "Nightly", "prompt": "check", "agent": "claude",
        "model": null, "effort": null, "permission_mode": null, "sandbox_mode": null,
        "cwd": "/tmp", "enabled": true,
        "schedule": { "unit": "hours", "every": 1 },
        "created_at": "2026-11-01T08:00:00Z", "updated_at": "2026-11-01T08:00:00Z",
        "anchor": "2026-11-01T08:00:00Z"
    }))
    .unwrap();
    task.workspace = old.id.clone();
    store.save_scheduled_task(&task).unwrap();
    m.touch_workspace(&old.id).unwrap();

    // Holding something, it needs a place to move it to.
    let err = m.delete_workspace(&old.id, None).unwrap_err().to_string();
    assert!(
        err.contains("“Old” holds 2 sessions and 1 scheduled task") && err.contains("`move_to`"),
        "{err}"
    );
    assert!(m.delete_workspace(&old.id, Some(&old.id)).is_err());
    assert!(m.delete_workspace(&old.id, Some("nope")).is_err());
    assert_eq!(m.list_workspaces().unwrap().len(), 4, "nothing deleted");

    let left = m.delete_workspace(&old.id, Some(&target.id)).unwrap();
    assert_eq!(names(&left), vec!["Default", "Target", "Empty"]);
    assert_eq!(left, m.list_workspaces().unwrap());
    assert_eq!(m.list_sessions().len(), 3, "no session deleted");
    for id in ["lead", "w1"] {
        assert_eq!(m.get_session(id).unwrap().workspace, target.id, "{id}");
    }
    assert_eq!(m.get_session("stay").unwrap().workspace, default);
    assert_eq!(store.scheduled_tasks().unwrap()[0].workspace, target.id);
    // The user was active there: now in the workspace that took its sessions.
    assert_eq!(
        m.last_active_workspace().as_deref(),
        Some(target.id.as_str())
    );

    // An empty one goes without a target.
    m.delete_workspace(&empty.id, None).unwrap();
    assert_eq!(
        names(&m.list_workspaces().unwrap()),
        vec!["Default", "Target"]
    );
    assert!(m.delete_workspace(&empty.id, None).is_err(), "gone");
}

#[tokio::test]
async fn deleting_many_sessions_says_what_happened_to_each() {
    let store = Arc::new(StuckSession {
        inner: MemoryStore::default(),
        stuck: "w1".into(),
    });
    for s in [
        stored_session("lead", true, None),
        stored_session("w1", true, Some("lead")),
        stored_session("w1a", false, Some("w1")),
        stored_session("w2", false, Some("lead")),
        stored_session("plain", false, None),
        stored_session("other", false, None),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let ids: Vec<String> = ["lead", "w2", "plain", "missing", "plain"]
        .map(String::from)
        .to_vec();
    let result = m.delete_many(&ids, false).await;

    let mut deleted = result.deleted.clone();
    deleted.sort();
    // w2 went with lead: skipped when its turn came, not failed.
    assert_eq!(deleted, vec!["lead", "plain", "w2"]);
    assert_eq!(
        result
            .failed
            .iter()
            .map(|f| (f.id.as_str(), f.error.as_str()))
            .collect::<Vec<_>>(),
        vec![("w1", "disk full"), ("missing", "unknown session missing")]
    );
    // What could not go stays, detached from the orchestrator that went; its
    // own worker stays with it, in neither list.
    let mut left: Vec<String> = m.list_sessions().into_iter().map(|s| s.id).collect();
    left.sort();
    assert_eq!(left, vec!["other", "w1", "w1a"]);
    assert_eq!(m.get_session("w1").unwrap().orchestrator_id, None);
    assert_eq!(
        m.get_session("w1a").unwrap().orchestrator_id.as_deref(),
        Some("w1")
    );

    // Nothing asked for, nothing done.
    assert_eq!(m.delete_many(&[], false).await, BulkDeleteResult::default());
}

/// A store that fails to save the sessions named in `sessions`, and the
/// scheduled tasks while `tasks` is set, until told otherwise.
#[derive(Default)]
struct FailingSaves {
    inner: MemoryStore,
    sessions: Mutex<Vec<String>>,
    tasks: Mutex<bool>,
}

impl Store for FailingSaves {
    fn feature_records(&self, namespace: &str) -> anyhow::Result<Vec<(String, String)>> {
        self.inner.feature_records(namespace)
    }
    fn save_feature_record(&self, namespace: &str, id: &str, value: &str) -> anyhow::Result<()> {
        if namespace == "scheduled_tasks" && *self.tasks.lock() {
            anyhow::bail!("disk full");
        }
        self.inner.save_feature_record(namespace, id, value)
    }
    fn delete_feature_record(&self, namespace: &str, id: &str) -> anyhow::Result<()> {
        self.inner.delete_feature_record(namespace, id)
    }
    fn upsert_session(&self, s: &Session) -> anyhow::Result<()> {
        if self.sessions.lock().contains(&s.id) {
            anyhow::bail!("disk full");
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

/// An orchestra (`lead` over `w1`, which orchestrates `w1a`, and `w2`)
/// restored from `store`.
fn orchestra_on(store: Arc<FailingSaves>) -> Manager {
    for s in [
        stored_session("lead", true, None),
        stored_session("w1", true, Some("lead")),
        stored_session("w1a", false, Some("w1")),
        stored_session("w2", false, Some("lead")),
    ] {
        store.upsert_session(&s).unwrap();
    }
    let m = Manager::new(store, vec![], None);
    m.restore().unwrap();
    m
}

/// Each session's workspace, in memory and as stored.
fn workspaces_of(m: &Manager, store: &FailingSaves, ids: &[&str]) -> Vec<(String, String)> {
    let stored = store.list_sessions().unwrap();
    ids.iter()
        .map(|id| {
            (
                m.get_session(id).unwrap().workspace,
                stored
                    .iter()
                    .find(|s| s.id == *id)
                    .unwrap()
                    .workspace
                    .clone(),
            )
        })
        .collect()
}

const ORCHESTRA: [&str; 4] = ["lead", "w1", "w1a", "w2"];

#[tokio::test]
async fn a_tree_move_that_cannot_be_stored_leaves_the_whole_tree_where_it_was() {
    let store = Arc::new(FailingSaves::default());
    let m = orchestra_on(store.clone());
    let home = m.list_workspaces().unwrap()[0].id.clone();
    let away = m.create_workspace("Away").unwrap().id;
    let everywhere = |ws: &str| vec![(ws.to_string(), ws.to_string()); 4];

    // The orchestrator, saved last, and a worker in the middle.
    for failing in ["lead", "w1"] {
        *store.sessions.lock() = vec![failing.into()];
        let err = m.set_session_workspace("lead", &away).unwrap_err();
        assert!(format!("{err:#}").contains("disk full"), "{err:#}");
        assert_eq!(
            workspaces_of(&m, &store, &ORCHESTRA),
            everywhere(&home),
            "{failing} failed: in memory and stored, nothing moved"
        );
    }
    // A retry moves all of it, the orchestrator too.
    store.sessions.lock().clear();
    assert_eq!(m.set_session_workspace("lead", &away).unwrap().len(), 4);
    assert_eq!(workspaces_of(&m, &store, &ORCHESTRA), everywhere(&away));
}

#[tokio::test]
async fn a_workspace_delete_that_cannot_be_stored_moves_nothing() {
    let store = Arc::new(FailingSaves::default());
    let m = orchestra_on(store.clone());
    let old = m.create_workspace("Old").unwrap().id;
    let target = m.create_workspace("Target").unwrap().id;
    m.set_session_workspace("lead", &old).unwrap();
    let mut task: ScheduledTask = serde_json::from_value(serde_json::json!({
        "id": "t1", "name": "Nightly", "prompt": "check", "agent": "claude",
        "model": null, "effort": null, "permission_mode": null, "sandbox_mode": null,
        "cwd": "/tmp", "enabled": true,
        "schedule": { "unit": "hours", "every": 1 },
        "created_at": "2026-11-01T08:00:00Z", "updated_at": "2026-11-01T08:00:00Z",
        "anchor": "2026-11-01T08:00:00Z"
    }))
    .unwrap();
    task.workspace = old.clone();
    store.save_scheduled_task(&task).unwrap();
    let unchanged = |m: &Manager| {
        assert_eq!(
            workspaces_of(m, &store, &ORCHESTRA),
            vec![(old.clone(), old.clone()); 4]
        );
        assert_eq!(store.scheduled_tasks().unwrap()[0].workspace, old);
        assert!(m.list_workspaces().unwrap().iter().any(|w| w.id == old));
    };

    // A session that cannot be moved.
    *store.sessions.lock() = vec!["w1a".into()];
    assert!(m.delete_workspace(&old, Some(&target)).is_err());
    unchanged(&m);
    // A task that cannot be moved, after every session was.
    store.sessions.lock().clear();
    *store.tasks.lock() = true;
    assert!(m.delete_workspace(&old, Some(&target)).is_err());
    unchanged(&m);

    *store.tasks.lock() = false;
    m.delete_workspace(&old, Some(&target)).unwrap();
    assert_eq!(
        workspaces_of(&m, &store, &ORCHESTRA),
        vec![(target.clone(), target.clone()); 4]
    );
    assert_eq!(store.scheduled_tasks().unwrap()[0].workspace, target);
}

#[tokio::test]
async fn a_tree_left_split_joins_its_leader_when_the_daemon_starts() {
    let store = Arc::new(FailingSaves::default());
    let (a, b) = {
        let m = orchestra_on(store.clone());
        (
            m.create_workspace("A").unwrap().id,
            m.create_workspace("B").unwrap().id,
        )
    };
    // As a move that could not be undone left it: the workers moved, their
    // orchestrators did not.
    for (id, ws) in [("lead", &a), ("w1", &b), ("w1a", &b), ("w2", &a)] {
        let mut s = store
            .list_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap();
        s.workspace = ws.clone();
        store.upsert_session(&s).unwrap();
    }
    let mut plain = stored_session("plain", false, None);
    plain.workspace = b.clone();
    store.upsert_session(&plain).unwrap();

    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    assert_eq!(
        workspaces_of(&m, &store, &ORCHESTRA),
        vec![(a.clone(), a.clone()); 4]
    );
    assert_eq!(
        m.get_session("plain").unwrap().workspace,
        b,
        "a leader stays"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_announcements_arrive_in_the_order_of_the_changes() {
    let (m, _calls, _starts, _store) = setup();
    m.list_workspaces().unwrap();
    for round in 0..5 {
        let mut rx = m.subscribe();
        let threads: Vec<_> = (0..4)
            .map(|t| {
                let m = m.clone();
                std::thread::spawn(move || {
                    for i in 0..20 {
                        let w = m.create_workspace(&format!("r{round} t{t} {i}")).unwrap();
                        m.rename_workspace(&w.id, &format!("r{round} t{t} {i}!"))
                            .unwrap();
                        m.delete_workspace(&w.id, None).unwrap();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let announced: Vec<Vec<Workspace>> = drain(&mut rx)
            .await
            .into_iter()
            .filter_map(|e| match e {
                Event::WorkspacesChanged { workspaces } => Some(workspaces),
                _ => None,
            })
            .collect();
        assert_eq!(announced.len(), 4 * 20 * 3);
        // The last word is the registry as it is: nothing deleted comes back.
        assert_eq!(announced.last().unwrap(), &m.list_workspaces().unwrap());
        // Each announcement differs from the one before by the one change made.
        for pair in announced.windows(2) {
            let diff = pair[0].len().abs_diff(pair[1].len());
            assert!(diff <= 1, "{pair:?}");
        }
    }
}

#[tokio::test]
async fn deleting_many_sessions_keeps_their_worktrees_and_branches() {
    let worktrees = Arc::new(Worktrees::default());
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: Default::default(),
    });
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![provider],
        Some(worktrees.clone()),
    );
    let repo = tempfile::tempdir().unwrap();
    let repo = repo.path().to_string_lossy().to_string();
    let on_branch = |branch: &str, orchestrator: bool| CreateSessionOpts {
        provider: ProviderKind::Claude,
        cwd: repo.clone(),
        orchestrator,
        worktree: Some(WorktreeOpts {
            branch: branch.into(),
            base: None,
            path: None,
        }),
        ..Default::default()
    };
    let lead = m.create_session(on_branch("lead", true)).await.unwrap();
    let worker = m
        .start_worker(
            &lead.id,
            WorkerSpec {
                agent: "claude".into(),
                prompt: "work".into(),
                cwd: Some(repo.clone()),
                branch: Some("worker".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let plain = m.create_session(on_branch("plain", false)).await.unwrap();
    let paths: Vec<String> = [&lead, &worker, &plain]
        .iter()
        .map(|s| s.worktree.as_ref().unwrap().path.clone())
        .collect();

    let result = m
        .delete_many(&[lead.id.clone(), plain.id.clone()], false)
        .await;
    assert_eq!(result.deleted.len(), 3);
    assert!(result.failed.is_empty());
    assert!(m.list_sessions().is_empty());
    assert!(
        worktrees.removed.lock().is_empty(),
        "no worktree (nor its branch) removed"
    );
    for p in paths {
        assert!(std::path::Path::new(&p).is_dir(), "{p} kept");
    }
}

/// A manager on a store that fails on demand, with the fake provider's
/// knobs and starts in hand.
fn failing_saves_setup() -> (Manager, Arc<FailingSaves>, Knobs, Starts) {
    let knobs: Knobs = Default::default();
    let starts: Starts = Default::default();
    let provider = Arc::new(FakeProvider {
        calls: Default::default(),
        starts: starts.clone(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: knobs.clone(),
    });
    let store = Arc::new(FailingSaves::default());
    let m = Manager::new(store.clone(), vec![provider], None);
    (m, store, knobs, starts)
}

fn stored(store: &FailingSaves, id: &str) -> Session {
    store
        .list_sessions()
        .unwrap()
        .into_iter()
        .find(|s| s.id == id)
        .unwrap()
}

#[tokio::test]
async fn a_native_id_the_store_cannot_take_still_resumes_the_conversation() {
    let (m, store, knobs, starts) = failing_saves_setup();
    let (id, send) = session_with_sink(&m, &knobs).await;
    wait_native_id(&m, &id).await;

    *store.sessions.lock() = vec![id.clone()];
    send(Event::NativeId {
        session_id: id.clone(),
        native_id: "native-2".into(),
    });
    for _ in 0..100 {
        if m.get_session(&id).unwrap().native_id.as_deref() == Some("native-2") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        m.get_session(&id).unwrap().native_id.as_deref(),
        Some("native-2"),
        "the live session has it, though the store failed"
    );
    assert_ne!(stored(&store, &id).native_id.as_deref(), Some("native-2"));

    // The next change that is stored carries it, and the next start resumes it.
    store.sessions.lock().clear();
    m.stop(&id).await.unwrap();
    assert_eq!(stored(&store, &id).native_id.as_deref(), Some("native-2"));
    m.send(
        &id,
        Input {
            text: "again".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        starts.lock().last().unwrap().0.as_deref(),
        Some("native-2"),
        "resumed with the id the store could not take"
    );
}

#[tokio::test]
async fn a_stop_the_store_cannot_take_still_stops_the_session() {
    let (m, store, knobs, _starts) = failing_saves_setup();
    let (id, send) = session_with_sink(&m, &knobs).await;
    send(Event::TurnStarted {
        session_id: id.clone(),
        turn: turn(&id, "t1", TurnStatus::Running),
    });
    wait_status(&m, &id, SessionStatus::Running).await;

    *store.sessions.lock() = vec![id.clone()];
    let mut rx = m.subscribe();
    m.stop(&id).await.unwrap();
    let s = m.get_session(&id).unwrap();
    assert_eq!(s.status, SessionStatus::Idle, "not left running");
    assert!(!m.waiting_on_user(&s), "nothing a scheduled run waits on");
    assert!(
        drain(&mut rx).await.iter().any(|e| matches!(
            e,
            Event::SessionUpdated { session } if session.id == id && session.status == SessionStatus::Idle
        )),
        "the app is told it stopped"
    );
    assert_eq!(stored(&store, &id).status, SessionStatus::Running);

    // Stored with its next change.
    store.sessions.lock().clear();
    m.rename(&id, "renamed").unwrap();
    assert_eq!(stored(&store, &id).status, SessionStatus::Idle);
}

#[tokio::test]
async fn workers_of_scheduled_runs_from_before_are_marked_at_load() {
    let store = Arc::new(MemoryStore::default());
    let mut run = stored_session("run", true, None);
    run.scheduled_task_id = Some("t1".into());
    run.scheduled_task_name = Some("Nightly".into());
    let before: Vec<Session> = vec![
        run,
        stored_session("sub", true, Some("run")),
        stored_session("deep", false, Some("sub")),
        stored_session("lead", true, None),
        stored_session("worker", false, Some("lead")),
        stored_session("orphan", false, Some("deleted-long-ago")),
    ];
    for s in &before {
        // As stored before the field existed.
        let mut json = serde_json::to_value(s).unwrap();
        json.as_object_mut().unwrap().remove("scheduled_run");
        store
            .upsert_session(&serde_json::from_value(json).unwrap())
            .unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let stored = |id: &str| {
        store
            .list_sessions()
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
    };
    for id in ["run", "sub", "deep"] {
        assert_eq!(
            m.get_session(id).unwrap().scheduled_run.as_deref(),
            Some("t1"),
            "{id}"
        );
        assert_eq!(
            stored(id).scheduled_run.as_deref(),
            Some("t1"),
            "{id} stored"
        );
    }
    for id in ["sub", "deep"] {
        assert_eq!(m.get_session(id).unwrap().scheduled_task_id, None, "{id}");
    }
    for id in ["lead", "worker", "orphan"] {
        assert_eq!(m.get_session(id).unwrap().scheduled_run, None, "{id}");
    }
    for s in &before {
        assert_eq!(stored(&s.id).last_activity, s.last_activity, "not activity");
    }

    // Only the run deleted since (a delete that failed under it): the
    // workers that stay keep it at the next start, with no run to walk to.
    store.delete_session("run").unwrap();
    let mut sub = stored("sub");
    sub.orchestrator_id = None;
    store.upsert_session(&sub).unwrap();
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    for id in ["sub", "deep"] {
        assert_eq!(
            m.get_session(id).unwrap().scheduled_run.as_deref(),
            Some("t1"),
            "{id}"
        );
    }
}

// ---------------------------------------------------------------------------
// Usage history and session templates

#[tokio::test]
async fn a_completed_turn_is_kept_as_usage_history_once_and_outlives_its_session() {
    let (m, knobs) = setup_with_knobs();
    let (id, send) = session_with_sink(&m, &knobs).await;
    let t = |turn_id: &str, usage: Option<Usage>| Event::TurnCompleted {
        session_id: id.clone(),
        turn: Turn {
            usage,
            ..turn(&id, turn_id, TurnStatus::Completed)
        },
    };
    send(t(
        "t1",
        Some(Usage {
            input_tokens: 100,
            output_tokens: 10,
            cached_input_tokens: 40,
            cache_write_tokens: 15,
            total_cost_usd: Some(0.5),
            context_window: Some(200_000),
            context_used: Some(50_000),
            ..Default::default()
        }),
    ));
    // Nothing spent, or no usage at all: nothing kept.
    send(t("t2", Some(Usage::default())));
    send(t("t3", None));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let u = m
        .usage_session(&usage::SessionUsageQuery {
            id: id.clone(),
            include_workers: false,
        })
        .unwrap();
    assert_eq!(u.turns.len(), 1, "{:?}", u.turns);
    let turn = &u.turns[0];
    assert_eq!((turn.cache_read_tokens, turn.cache_write_tokens), (25, 15));
    assert_eq!(
        (turn.context_used, turn.cost_usd, turn.estimated),
        (Some(50_000), Some(0.5), false)
    );
    // Deleted, it still counts.
    m.delete(&id, false).await.unwrap();
    let s = m.usage_summary(&UsageQuery::default()).unwrap();
    assert_eq!(s.totals.turns, 1);
    assert_eq!(s.groups[0].totals.cost_usd, 0.5);
}

fn usage_record(
    session: &str,
    turn: &str,
    orchestrator: Option<&str>,
    feature: Option<&str>,
    cost: f64,
) -> UsageRecord {
    UsageRecord {
        session_id: session.into(),
        turn_id: turn.into(),
        at: "2026-11-01T10:00:00Z".parse().unwrap(),
        provider: ProviderKind::Claude,
        agent: None,
        model: Some("claude-opus-5-5".into()),
        effort: None,
        project: Some("/tmp".into()),
        feature_id: feature.map(Into::into),
        attributed: feature.is_some(),
        orchestrator_id: orchestrator.map(Into::into),
        session_title: format!("{session} then"),
        input_tokens: 10,
        output_tokens: 10,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        context_used: Some(100),
        context_window: Some(1_000),
        cost_usd: Some(cost),
    }
}

#[tokio::test]
async fn an_orchestrators_usage_rolls_its_workers_up_deleted_ones_included() {
    let store = Arc::new(MemoryStore::default());
    let mut lead = stored_session("lead", true, None);
    lead.feature_owner = true;
    lead.title = "Checkout".into();
    store.upsert_session(&lead).unwrap();
    store
        .upsert_session(&stored_session("w1", false, Some("lead")))
        .unwrap();
    // w2 was deleted; its worker w3 too. Only their records know them.
    for r in [
        usage_record("lead", "a", None, Some("lead"), 1.0),
        usage_record("w1", "b", Some("lead"), Some("lead"), 2.0),
        usage_record("w2", "c", Some("lead"), Some("lead"), 3.0),
        usage_record("w3", "d", Some("w2"), Some("lead"), 4.0),
        usage_record("other", "e", None, None, 8.0),
    ] {
        store.add_usage_record(&r).unwrap();
    }
    let m = Manager::new(store.clone(), vec![], None);
    m.restore().unwrap();
    let u = m
        .usage_session(&usage::SessionUsageQuery {
            id: "lead".into(),
            include_workers: true,
        })
        .unwrap();
    assert_eq!(u.totals.cost_usd, 1.0);
    assert_eq!(u.all_totals.cost_usd, 10.0);
    let workers: Vec<_> = u
        .workers
        .iter()
        .map(|w| (w.key.as_str(), w.label.as_str(), w.totals.cost_usd))
        .collect();
    assert_eq!(
        workers,
        [("w2", "w2 then", 7.0), ("w1", "claude · tmp", 2.0)],
        "live titles first"
    );
    let by_feature = m
        .usage_summary(&UsageQuery {
            group_by: UsageGroupBy::Feature,
            ..Default::default()
        })
        .unwrap();
    let got: Vec<_> = by_feature
        .groups
        .iter()
        .map(|g| (g.label.as_str(), g.totals.cost_usd))
        .collect();
    assert_eq!(got, [("Checkout", 10.0), ("no feature", 8.0)]);
    assert!(m
        .usage_session(&usage::SessionUsageQuery {
            id: "nobody".into(),
            include_workers: false
        })
        .is_err());
}

/// A store whose writes of one namespace fail while `fail` is set.
#[derive(Default)]
struct Flaky {
    inner: MemoryStore,
    fail: std::sync::atomic::AtomicBool,
}

impl Store for Flaky {
    fn feature_records(&self, ns: &str) -> anyhow::Result<Vec<(String, String)>> {
        self.inner.feature_records(ns)
    }
    fn save_feature_record(&self, ns: &str, id: &str, v: &str) -> anyhow::Result<()> {
        if ns == "usage_reports" && self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            anyhow::bail!("disk full");
        }
        self.inner.save_feature_record(ns, id, v)
    }
    fn delete_feature_record(&self, ns: &str, id: &str) -> anyhow::Result<()> {
        self.inner.delete_feature_record(ns, id)
    }
    fn upsert_session(&self, s: &Session) -> anyhow::Result<()> {
        self.inner.upsert_session(s)
    }
    fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        self.inner.delete_session(id)
    }
    fn list_sessions(&self) -> anyhow::Result<Vec<Session>> {
        self.inner.list_sessions()
    }
    fn append_event(&self, id: &str, e: &Event) -> anyhow::Result<u64> {
        self.inner.append_event(id, e)
    }
    fn events(&self, id: &str, after: u64, limit: usize) -> anyhow::Result<Vec<StoredEvent>> {
        self.inner.events(id, after, limit)
    }
    fn search(&self, q: &str, limit: usize) -> anyhow::Result<Vec<SearchHit>> {
        self.inner.search(q, limit)
    }
    fn get_setting(&self, k: &str) -> anyhow::Result<Option<String>> {
        self.inner.get_setting(k)
    }
    fn set_setting(&self, k: &str, v: &str) -> anyhow::Result<()> {
        self.inner.set_setting(k, v)
    }
    fn save_scrollback(&self, id: &str, d: &[u8]) -> anyhow::Result<()> {
        self.inner.save_scrollback(id, d)
    }
    fn load_scrollback(&self, id: &str) -> anyhow::Result<Option<Vec<u8>>> {
        self.inner.load_scrollback(id)
    }
}

#[tokio::test]
async fn the_daily_usage_summary_is_written_once_a_day_retried_after_a_failure_and_chained() {
    use chrono::TimeZone;
    let store = Arc::new(Flaky::default());
    let m = Manager::new(store.clone(), vec![], None);
    let mut rx = m.subscribe();
    let local = |d: chrono::NaiveDate, h: u32, mi: u32| {
        chrono::Local
            .from_local_datetime(&d.and_hms_opt(h, mi, 0).unwrap())
            .earliest()
            .unwrap()
    };
    // Days far from today, so the setting's "already past today" does not apply.
    let day1 = chrono::Local::now().date_naive() + chrono::Duration::days(30);
    let day2 = day1.succ_opt().unwrap();
    let mut r = usage_record("s", "t", None, None, 2.0);
    r.at = (local(day1, 12, 0)).with_timezone(&chrono::Utc);
    store.add_usage_record(&r).unwrap();
    // Off by default.
    assert!(m.daily_usage_due(local(day1, 23, 59)).unwrap().is_none());
    assert!(m
        .set_daily_usage(usage::DailyUsageSettings {
            enabled: true,
            time: "25:00".into()
        })
        .unwrap_err()
        .to_string()
        .contains("HH:MM"));
    let set = usage::DailyUsageSettings {
        enabled: true,
        time: "18:00".into(),
    };
    m.set_daily_usage(set.clone()).unwrap();
    assert_eq!(m.daily_usage(), set);
    assert!(
        m.daily_usage_due(local(day1, 17, 59)).unwrap().is_none(),
        "not yet"
    );
    // Keeping it fails: nothing marks the day done, so the next look tries again.
    store.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(m.daily_usage_due(local(day1, 18, 0)).is_err());
    store.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    // A late run still ends at the day's time.
    let first = m
        .daily_usage_due(local(day1, 18, 45))
        .unwrap()
        .expect("retried");
    assert_eq!(first.id, format!("daily-{day1}"));
    assert_eq!(first.to, local(day1, 18, 0).with_timezone(&chrono::Utc));
    assert_eq!(first.totals.turns, 1);
    assert!(
        m.daily_usage_due(local(day1, 23, 0)).unwrap().is_none(),
        "once a day"
    );
    // The next one starts where this one ended.
    let second = m
        .daily_usage_due(local(day2, 18, 5))
        .unwrap()
        .expect("next day");
    assert_eq!(second.from, first.to);
    assert_eq!(
        m.usage_reports().unwrap(),
        vec![second.clone(), first.clone()]
    );
    let posted = drain(&mut rx)
        .await
        .into_iter()
        .filter(|e| matches!(e, Event::UsageReport { .. }))
        .count();
    assert_eq!(posted, 2);
}

#[tokio::test]
async fn a_deleted_leader_without_turns_of_its_own_still_shows_its_workers() {
    let store = Arc::new(MemoryStore::default());
    store
        .add_usage_record(&usage_record("w1", "a", Some("gone-lead"), None, 2.0))
        .unwrap();
    let m = Manager::new(store.clone(), vec![], None);
    let u = m
        .usage_session(&usage::SessionUsageQuery {
            id: "gone-lead".into(),
            include_workers: true,
        })
        .unwrap();
    assert_eq!(u.title, "deleted session");
    assert_eq!(u.all_totals.cost_usd, 2.0);
    assert_eq!(u.workers[0].key, "w1");
}

#[tokio::test]
async fn usage_reports_compare_with_the_period_before() {
    let (m, _calls, _starts, store) = setup();
    let mut now = usage_record("s", "now", None, None, 3.0);
    now.at = "2026-11-02T10:00:00Z".parse().unwrap();
    let mut before = usage_record("s", "before", None, None, 1.0);
    before.at = "2026-11-01T10:00:00Z".parse().unwrap();
    store.add_usage_record(&now).unwrap();
    store.add_usage_record(&before).unwrap();
    let q = usage::UsageReportQuery {
        from: "2026-11-02T00:00:00Z".parse().unwrap(),
        to: "2026-11-03T00:00:00Z".parse().unwrap(),
        title: Some("Today".into()),
        tz_offset_minutes: 0,
        time_zone: None,
    };
    let r = m.usage_report(&q).unwrap();
    assert_eq!((r.totals.cost_usd, r.previous.cost_usd), (3.0, 1.0));
    assert!(r.markdown.contains("+200%"), "{}", r.markdown);
    assert!(r.markdown.contains("Biggest sessions"), "{}", r.markdown);
    assert_eq!(
        m.usage_report(&q).unwrap().markdown,
        r.markdown,
        "deterministic"
    );
    let bad = usage::UsageReportQuery { to: q.from, ..q };
    assert!(m
        .usage_report(&bad)
        .unwrap_err()
        .to_string()
        .contains("after"));
}

#[tokio::test]
async fn session_templates_are_kept_listed_by_name_and_announced() {
    let (m, _calls, _starts, _store) = setup();
    let mut rx = m.subscribe();
    let input = |name: &str| TemplateInput {
        name: name.into(),
        provider: ProviderKind::Claude,
        model: Some("opus".into()),
        prompt: Some("Review the open PRs".into()),
        ..Default::default()
    };
    let review = m.create_template(input("Review")).unwrap();
    let bugs = m.create_template(input("bugfix")).unwrap();
    let names = |m: &Manager| {
        m.list_templates()
            .unwrap()
            .into_iter()
            .map(|t| t.input.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&m), ["bugfix", "Review"]);
    let err = m.create_template(input("REVIEW")).unwrap_err().to_string();
    assert!(err.contains("already"), "{err}");
    // Renaming to its own name is fine; to another's is not.
    let renamed = m.update_template(&review.id, input("Review PRs")).unwrap();
    assert_eq!(
        (renamed.id.as_str(), renamed.created_at),
        (review.id.as_str(), review.created_at)
    );
    assert!(m.update_template(&bugs.id, input("review prs")).is_err());
    assert!(m.update_template("nope", input("x")).is_err());
    m.delete_template(&bugs.id).unwrap();
    assert!(m.delete_template(&bugs.id).is_err());
    assert_eq!(names(&m), ["Review PRs"]);
    let announced: Vec<Vec<SessionTemplate>> = drain(&mut rx)
        .await
        .into_iter()
        .filter_map(|e| match e {
            Event::TemplatesChanged { templates } => Some(templates),
            _ => None,
        })
        .collect();
    assert_eq!(announced.len(), 4);
    assert_eq!(announced.last().unwrap(), &m.list_templates().unwrap());
}

#[tokio::test]
async fn a_features_cost_rolls_up_its_team_and_goes_into_the_delivery_report() {
    let store = Arc::new(MemoryStore::default());
    let (m, _calls, _provider) = owner_setup(store.clone());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Ship")).await.unwrap();
    let worker = m.hire(&owner.id, hire_spec("ux-designer")).await.unwrap();
    for r in [
        usage_record(&owner.id, "a", None, Some(&owner.id), 1.0),
        usage_record(&worker.id, "b", Some(&owner.id), Some(&owner.id), 2.0),
        // A deleted worker's worker: only the records know it.
        usage_record("gone", "c", Some(&worker.id), Some(&owner.id), 4.0),
        usage_record("unrelated", "d", None, None, 99.0),
    ] {
        store.add_usage_record(&r).unwrap();
    }
    let c = m.feature_cost(&owner.id).unwrap();
    assert_eq!(c.totals.cost_usd, 7.0);
    let ids: Vec<_> = c.sessions.iter().map(|s| s.session_id.as_str()).collect();
    assert_eq!(ids, [owner.id.as_str(), "gone", worker.id.as_str()]);
    assert!(c.sessions[1].deleted && !c.sessions[2].deleted);
    assert!(m.feature_cost("nobody").is_err());

    let f = m
        .deliver_report(
            &owner.id,
            ReportSpec {
                notes: "Known limit.".into(),
                ..report_spec()
            },
        )
        .unwrap();
    let report = f.report.unwrap();
    assert_eq!(
        report.notes, "Known limit.",
        "what the owner wrote is left alone"
    );
    assert!(
        report.cost.starts_with("Total:") && report.cost.contains("$7.00"),
        "{}",
        report.cost
    );
}

fn spent_turn(session: &str, id: &str, cost: f64) -> Event {
    Event::TurnCompleted {
        session_id: session.into(),
        turn: Turn {
            usage: Some(Usage {
                input_tokens: 10,
                output_tokens: 10,
                total_cost_usd: Some(cost),
                ..Default::default()
            }),
            ..turn(session, id, TurnStatus::Completed)
        },
    }
}

#[tokio::test]
async fn a_workers_cost_stops_counting_for_the_feature_once_it_is_promoted_and_stays_after_deletion(
) {
    let store = Arc::new(MemoryStore::default());
    let (m, _calls, provider) = owner_setup(store.clone());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Ship")).await.unwrap();
    let worker = m.hire(&owner.id, hire_spec("ux-designer")).await.unwrap();
    let sink = provider.knobs.lock().sink.clone().unwrap();
    let cost = |m: &Manager| m.feature_cost(&owner.id).unwrap();
    let settle = || tokio::time::sleep(Duration::from_millis(100));

    // A fresh worker is listed right away, with nothing spent. `hire` waits
    // until the events of its first prompt are handled, so the (unpriced)
    // turn of that prompt is already there.
    let c = cost(&m);
    let row = c
        .sessions
        .iter()
        .find(|s| s.session_id == worker.id)
        .unwrap();
    assert_eq!((row.totals.turns, c.totals.cost_usd), (1, 0.0));

    // Before the promotion.
    sink.send(spent_turn(&worker.id, "t1", 2.0)).unwrap();
    settle().await;
    assert_eq!(cost(&m).totals.cost_usd, 2.0);

    // Promoted to an orchestrator of its own: later turns are not the feature's.
    m.set_orchestrator(&worker.id, true).await.unwrap();
    let sink = provider.knobs.lock().sink.clone().unwrap();
    sink.send(spent_turn(&worker.id, "t2", 50.0)).unwrap();
    // The promoted worker starts a child of its own, which spends too.
    let child = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: cwd.clone(),
            orchestrator_id: Some(worker.id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    let sink = provider.knobs.lock().sink.clone().unwrap();
    sink.send(spent_turn(&child.id, "t3", 70.0)).unwrap();
    settle().await;
    assert_eq!(cost(&m).totals.cost_usd, 2.0);
    assert!(cost(&m).sessions.iter().all(|s| s.session_id != child.id));

    // Deleted: the turn before stays, the one after still does not count.
    m.delete(&worker.id, false).await.unwrap();
    let c = cost(&m);
    assert_eq!(c.totals.cost_usd, 2.0);
    let row = c
        .sessions
        .iter()
        .find(|s| s.session_id == worker.id)
        .unwrap();
    // Its first prompt's turn and t1; t2 ran after the promotion.
    assert_eq!((row.deleted, row.totals.turns), (true, 2));
}

#[tokio::test]
async fn a_deleted_workers_workers_still_count_when_it_never_spent_anything() {
    let store = Arc::new(MemoryStore::default());
    let (m, _calls, _provider) = owner_setup(store.clone());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Ship")).await.unwrap();
    // "mid" was deleted without a turn of its own; "leaf" under it was too.
    store
        .add_usage_record(&usage_record(
            "leaf",
            "a",
            Some("mid"),
            Some(&owner.id),
            3.0,
        ))
        .unwrap();
    let c = m.feature_cost(&owner.id).unwrap();
    assert_eq!(c.totals.cost_usd, 3.0);
    assert!(c
        .sessions
        .iter()
        .any(|s| s.session_id == "leaf" && s.deleted));
}

#[tokio::test]
async fn the_cost_of_a_delivery_is_its_own_field_and_never_touches_the_owners_notes() {
    let store = Arc::new(MemoryStore::default());
    let (m, _calls, _provider) = owner_setup(store.clone());
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().to_string_lossy().to_string();
    let owner = m.create_session(owner_opts(&cwd, "Ship")).await.unwrap();
    store
        .add_usage_record(&usage_record(&owner.id, "a", None, Some(&owner.id), 1.0))
        .unwrap();
    let notes = "See the ## Cost of rollback below.\n\n## Cost\nThe flag costs nothing.\n\n## Rollback\nRevert the merge.";
    let spec = ReportSpec {
        notes: notes.into(),
        ..report_spec()
    };
    let first = m
        .deliver_report(&owner.id, spec.clone())
        .unwrap()
        .report
        .unwrap();
    assert_eq!(
        first.notes, notes,
        "authored Cost and Rollback sections stay"
    );
    assert!(
        first.cost.starts_with("Total:") && first.cost.contains("$1.00"),
        "{}",
        first.cost
    );
    // An identical retry leaves exactly the same record: one cost, notes as written.
    let again = m.deliver_report(&owner.id, spec).unwrap().report.unwrap();
    assert_eq!((&again.notes, &again.cost), (&first.notes, &first.cost));
    assert_eq!(again.cost.matches("Total:").count(), 1);
    // A retry that carries the generated text along in its notes keeps it as written.
    let carried = ReportSpec {
        notes: format!("{notes}\n\n{}", first.cost),
        ..report_spec()
    };
    let third = m
        .deliver_report(&owner.id, carried.clone())
        .unwrap()
        .report
        .unwrap();
    assert_eq!(third.notes, carried.notes.trim());
    assert_eq!(third.cost, first.cost);
}

#[tokio::test]
async fn usage_limit_groups_live_sessions_and_resumes_once_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MemoryStore::default());
    let calls: Calls = Default::default();
    let knobs: Knobs = Default::default();
    let provider = Arc::new(FakeProvider {
        calls: calls.clone(),
        starts: Default::default(),
        prompts: Default::default(),
        mcp: Default::default(),
        knobs: knobs.clone(),
    });
    let m = Manager::new(store.clone(), vec![provider.clone()], None);
    let mut rx = m.subscribe();
    let mut ids: Vec<String> = Vec::new();
    let reset = now() - chrono::Duration::minutes(2);
    for i in 0..4 {
        let s = m
            .create_session(CreateSessionOpts {
                provider: ProviderKind::Claude,
                orchestrator: i == 1,
                orchestrator_id: (i == 2).then(|| ids[1].clone()),
                cwd: dir.path().to_string_lossy().into(),
                ..Default::default()
            })
            .await
            .unwrap();
        knobs.lock().sinks[&s.id]
            .send(Event::UsageLimitReached {
                session_id: s.id.clone(),
                provider: s.provider,
                account_key: "account".into(),
                resets_at: Some(reset),
                raw_message: "Usage limit reached".into(),
            })
            .unwrap();
        while !matches!(rx.recv().await.unwrap(), Event::ResumePlansChanged {}) {}
        ids.push(s.id);
        assert_eq!(m.resume_plans().len(), 1);
        assert_eq!(m.resume_plans()[0].session_ids, ids);
    }
    let p = m.resume_plans().remove(0);
    let decision = |revision| ResumeDecision {
        id: p.id.clone(),
        revision,
        session_ids: ids[..3].to_vec(),
        at: None,
    };
    assert!(m.decide_resume(decision(1)).is_err());
    m.decide_resume(decision(p.revision)).unwrap();
    assert_eq!(
        m.resume_plans()[0].resume_at,
        Some(reset + chrono::Duration::minutes(1))
    );
    m.send(
        &ids[0],
        Input {
            text: "manual".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    m.shutdown().await;
    let restarted = Manager::new(store, vec![provider], None);
    restarted.restore().unwrap();
    assert_eq!(restarted.resume_plans()[0].session_ids, ids[1..3]);
    restarted.launch_usage_resumes();
    for _ in 0..50 {
        if calls
            .lock()
            .iter()
            .any(|c| c.contains("Aura resumed these workers"))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        calls
            .lock()
            .iter()
            .filter(|c| c.starts_with("send:[Aura] Usage limit reset."))
            .count(),
        2
    );
    assert!(calls
        .lock()
        .iter()
        .any(|c| c.contains("Aura resumed these workers") && c.contains(&ids[2])));
    assert!(restarted.resume_plans().is_empty());
}
