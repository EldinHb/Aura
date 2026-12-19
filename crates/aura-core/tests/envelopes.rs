//! An envelope's wrap-up and stop through the manager, with a fake Claude.

mod common;
use aura_core::*;
use common::*;
use std::sync::Arc;

fn turn(sid: &str, id: &str, status: TurnStatus, cost: Option<f64>) -> Turn {
    Turn {
        id: id.into(),
        session_id: sid.into(),
        status,
        started_at: now(),
        ended_at: (status != TurnStatus::Running).then(now),
        usage: cost.map(|c| Usage {
            output_tokens: 10,
            total_cost_usd: Some(c),
            ..Default::default()
        }),
        error: None,
        stop_reason: None,
        iteration: None,
    }
}

fn usage(total: f64) -> Usage {
    Usage {
        output_tokens: 10,
        total_cost_usd: Some(total),
        running_totals: true,
        ..Default::default()
    }
}

#[tokio::test]
async fn wrap_up_at_80_then_stop_and_block_at_100_then_raise_and_resume() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Claude))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let scope = EnvelopeScope::Session {
        session_id: s.id.clone(),
    };
    let env = m
        .envelope_set(scope.clone(), Some(Some(1.0)), None, false)
        .await
        .unwrap()
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "go".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let sink = seen.lock().sink.clone().unwrap();
    let send = |ev| sink.send(ev).unwrap();

    // A turn that ends at $0.85: wrap-up, delivered when the session is free.
    send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: turn(&s.id, "t1", TurnStatus::Running, None),
    });
    send(Event::Usage {
        session_id: s.id.clone(),
        usage: usage(0.85),
    });
    send(Event::TurnCompleted {
        session_id: s.id.clone(),
        turn: turn(&s.id, "t1", TurnStatus::Completed, Some(0.85)),
    });
    let wrap = until(|| {
        seen.lock()
            .sent
            .iter()
            .find(|t| t.contains("Envelope 80%"))
            .cloned()
    })
    .await;
    assert!(
        wrap.contains("$0.85 of $1.00 used") && wrap.contains("Wrap up"),
        "{wrap}"
    );
    assert_eq!(
        m.envelope_get(&scope).unwrap().unwrap().state,
        EnvelopeState::WrapUp
    );

    // The next turn passes $1.00 while it runs: stopped, and the session is blocked.
    send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: turn(&s.id, "t2", TurnStatus::Running, None),
    });
    send(Event::Usage {
        session_id: s.id.clone(),
        usage: usage(1.05),
    });
    until(|| (seen.lock().interrupts > 0).then_some(())).await;
    let blocked = until(|| m.get_session(&s.id).unwrap().blocker).await;
    let Blocker::Envelope {
        envelope_id,
        measure,
        used,
        cap,
    } = blocked
    else {
        panic!("{blocked:?}")
    };
    assert_eq!(
        (envelope_id.as_str(), measure, cap),
        (env.id.as_str(), EnvelopeMeasure::Usd, 1.0)
    );
    assert!((used - 1.05).abs() < 1e-9);
    assert_eq!(
        m.envelope_get(&scope).unwrap().unwrap().state,
        EnvelopeState::Reached
    );
    send(Event::TurnCompleted {
        session_id: s.id.clone(),
        turn: turn(&s.id, "t2", TurnStatus::Interrupted, Some(0.2)),
    });
    // Nothing starts a turn while it is reached: not the user, not a note.
    seen.lock().sent.clear();
    let held = m
        .send(
            &s.id,
            Input {
                text: "go on".into(),
                ..Default::default()
            },
        )
        .await;
    assert_eq!(
        held.unwrap_err().downcast_ref::<WorkError>().unwrap().code,
        "envelope_reached"
    );
    assert!(!m
        .send_when_free(&s.id, "[Aura] note".into())
        .await
        .unwrap_or(false));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(seen.lock().sent.is_empty(), "{:?}", seen.lock().sent);
    // Not a steer either, whether a turn runs or not.
    let steer = |text: &str| Input {
        text: text.into(),
        steer: true,
        ..Default::default()
    };
    let held = m.send(&s.id, steer("one more thing")).await.unwrap_err();
    assert_eq!(
        held.downcast_ref::<WorkError>().unwrap().code,
        "envelope_reached"
    );

    // A cap below what is used is refused; +50 % resumes the session.
    let err = m
        .envelope_set(scope.clone(), Some(Some(0.5)), None, true)
        .await
        .unwrap_err();
    assert_eq!(err.downcast_ref::<WorkError>().unwrap().code, "invalid_cap");
    seen.lock().sent.clear();
    let raised = m
        .envelope_raise(
            EnvelopeRaise {
                id: env.id.clone(),
                add_pct: Some(50.0),
                resume: true,
                ..Default::default()
            },
            true,
        )
        .await
        .unwrap();
    assert_eq!(raised.cap_usd, Some(1.5));
    assert_ne!(raised.state, EnvelopeState::Reached);
    assert_eq!(m.get_session(&s.id).unwrap().blocker, None);
    assert!(seen.lock().sent.iter().any(|t| t == "Continue."));
}

#[tokio::test]
async fn new_sessions_get_the_default_caps() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Codex))],
        None,
    );
    m.set_setting(envelopes::DEFAULT_USD_KEY, "5").unwrap();
    m.set_setting(envelopes::DEFAULT_MINUTES_KEY, "60").unwrap();
    let opts = |model: &str| CreateSessionOpts {
        provider: ProviderKind::Codex,
        model: Some(model.into()),
        cwd: std::env::temp_dir().display().to_string(),
        ..Default::default()
    };
    let get = |s: &Session| {
        m.envelope_get(&EnvelopeScope::Session {
            session_id: s.id.clone(),
        })
        .unwrap()
        .unwrap()
    };
    let priced = m.create_session(opts("gpt-5")).await.unwrap();
    let e = get(&priced);
    assert_eq!((e.cap_usd, e.cap_minutes), (Some(5.0), Some(60.0)));
    // A model without a known price: the time cap only.
    let unpriced = m.create_session(opts("some-local-model")).await.unwrap();
    let e = get(&unpriced);
    assert_eq!((e.cap_usd, e.cap_minutes), (None, Some(60.0)));
}

#[tokio::test]
async fn only_the_window_raises_or_removes_a_cap_or_changes_the_airlock() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Claude))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let scope = EnvelopeScope::Session {
        session_id: s.id.clone(),
    };
    let refused =
        |e: anyhow::Error| e.downcast_ref::<WorkError>().map(|w| w.code) == Some("not_window");
    // Setting and lowering a cap is anyone's.
    let env = m
        .envelope_set(scope.clone(), Some(Some(5.0)), None, false)
        .await
        .unwrap()
        .unwrap();
    m.envelope_set(scope.clone(), Some(Some(4.0)), None, false)
        .await
        .unwrap();
    // Raising, removing or raising by `envelope.raise` is not.
    assert!(refused(
        m.envelope_set(scope.clone(), Some(Some(9.0)), None, false)
            .await
            .unwrap_err()
    ));
    assert!(refused(
        m.envelope_set(scope.clone(), Some(None), None, false)
            .await
            .unwrap_err()
    ));
    let raise = EnvelopeRaise {
        id: env.id.clone(),
        add_pct: Some(50.0),
        ..Default::default()
    };
    assert!(refused(
        m.envelope_raise(raise.clone(), false).await.unwrap_err()
    ));
    assert_eq!(m.envelope_get(&scope).unwrap().unwrap().cap_usd, Some(4.0));
    // The Airlock's settings: the window's only.
    // However the key is spelled; and a misspelling is never kept as a key.
    for key in ["airlock.mode", "AIRLOCK.MODE", " airlock.mode"] {
        assert!(refused(m.set_setting(key, "off").unwrap_err()), "{key:?}");
    }
    let odd = m.set_setting_trusted("AIRLOCK.MODE", "off").unwrap_err();
    assert_eq!(odd.downcast_ref::<WorkError>().unwrap().code, "invalid_key");
    assert_eq!(m.get_setting("AIRLOCK.MODE").unwrap(), None);
    m.set_setting_trusted("airlock.mode", "off").unwrap();
    m.envelope_raise(raise, true).await.unwrap();
}

#[tokio::test]
async fn a_steer_never_starts_a_turn() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Codex))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Codex,
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let steer = Input {
        text: "also this".into(),
        steer: true,
        ..Default::default()
    };
    let err = m.send(&s.id, steer).await.unwrap_err();
    assert_eq!(err.downcast_ref::<WorkError>().unwrap().code, "no_turn");
    assert!(seen.lock().sent.is_empty());
}

#[tokio::test]
async fn a_tiny_time_cap_wraps_up_and_stops_on_time_between_ticks() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Claude))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let scope = EnvelopeScope::Session {
        session_id: s.id.clone(),
    };
    // 3 s: the wrap-up is due at 2.4 s, the stop at 3 s; the tick is 30 s.
    m.envelope_set(scope.clone(), None, Some(Some(0.05)), true)
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "go".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let sink = seen.lock().sink.clone().unwrap();
    sink.send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: turn(&s.id, "t1", TurnStatus::Running, None),
    })
    .unwrap();
    let start = std::time::Instant::now();
    let wrap = until(|| {
        seen.lock()
            .sent
            .iter()
            .find(|t| t.contains("Envelope 80%"))
            .cloned()
    })
    .await;
    assert!(
        wrap.contains("of 0 min used") || wrap.contains(" of 0 min"),
        "{wrap}"
    );
    until(|| m.get_session(&s.id).unwrap().blocker).await;
    assert!(start.elapsed() < std::time::Duration::from_secs(6));
}

#[tokio::test]
async fn time_used_adds_up_across_turns_and_a_synthetic_turn_takes_nothing_away() {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Claude))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: std::env::temp_dir().display().to_string(),
            ..Default::default()
        })
        .await
        .unwrap();
    let scope = EnvelopeScope::Session {
        session_id: s.id.clone(),
    };
    m.envelope_set(scope.clone(), None, Some(Some(1.0)), true)
        .await
        .unwrap();
    m.send(
        &s.id,
        Input {
            text: "go".into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let sink = seen.lock().sink.clone().unwrap();
    let ago = |secs: i64| now() - chrono::Duration::seconds(secs);
    // A turn that has run 50 s of the minute: past 80 %, the wrap-up.
    let t1 = Turn {
        started_at: ago(50),
        ..turn(&s.id, "t1", TurnStatus::Running, None)
    };
    sink.send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: t1.clone(),
    })
    .unwrap();
    until(|| {
        seen.lock()
            .sent
            .iter()
            .any(|t| t.contains("Envelope 80%"))
            .then_some(())
    })
    .await;
    // Claude's answer to the wrap-up ends the turn as one it never said
    // started, of no length (`started_at == ended_at`): the 50 s still count.
    let _ = t1;
    let at = now();
    sink.send(Event::TurnCompleted {
        session_id: s.id.clone(),
        turn: Turn {
            started_at: at,
            ended_at: Some(at),
            ..turn(&s.id, "synthetic", TurnStatus::Completed, None)
        },
    })
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let used = m.envelope_get(&scope).unwrap().unwrap().used_minutes;
    assert!(used >= 0.8, "used {used}");
    // The next turn takes it past the minute: stopped and blocked.
    sink.send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: Turn {
            started_at: ago(15),
            ..turn(&s.id, "t2", TurnStatus::Running, None)
        },
    })
    .unwrap();
    let blocked = until(|| m.get_session(&s.id).unwrap().blocker).await;
    assert!(matches!(blocked, Blocker::Envelope { .. }), "{blocked:?}");
}
