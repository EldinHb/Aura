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
        .envelope_set(scope.clone(), Some(Some(1.0)), None)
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

    // A cap below what is used is refused; +50 % resumes the session.
    let err = m
        .envelope_set(scope.clone(), Some(Some(0.5)), None)
        .await
        .unwrap_err();
    assert_eq!(err.downcast_ref::<WorkError>().unwrap().code, "invalid_cap");
    seen.lock().sent.clear();
    let raised = m
        .envelope_raise(EnvelopeRaise {
            id: env.id.clone(),
            add_pct: Some(50.0),
            resume: true,
            ..Default::default()
        })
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
