//! The Airlock against a real git repository with a local bare remote.

use aura_core::airlock::{self as al, AirlockSource, AirlockStageRequest};
use aura_core::*;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

mod common;
use common::*;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// A clone of a bare remote: `main` pushed, `feat` one commit ahead, unpushed.
fn repo() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("remote.git");
    let work = tmp.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(
        tmp.path(),
        &[
            "init",
            "-q",
            "--bare",
            "-b",
            "main",
            remote.to_str().unwrap(),
        ],
    );
    git(&work, &["init", "-q", "-b", "main"]);
    git(&work, &["config", "user.email", "t@t"]);
    git(&work, &["config", "user.name", "t"]);
    std::fs::write(work.join("a.txt"), "one\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-qm", "init"]);
    git(
        &work,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&work, &["push", "-q", "origin", "main"]);
    git(&work, &["checkout", "-qb", "feat"]);
    std::fs::write(work.join("a.txt"), "two\n").unwrap();
    git(&work, &["commit", "-qam", "Add two"]);
    (tmp, remote, work)
}

async fn setup(work: &Path) -> (Manager, Shared, Session) {
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Codex))],
        None,
    );
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Codex,
            cwd: work.display().to_string(),
            ..Default::default()
        })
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
    seen.lock().sent.clear();
    (m, seen, s)
}

fn argv(words: &[&str]) -> Vec<String> {
    words.iter().map(|w| w.to_string()).collect()
}

#[tokio::test]
async fn a_codex_approval_for_a_push_is_staged_and_declined_without_showing() {
    let (_tmp, _remote, work) = repo();
    let (m, seen, s) = setup(&work).await;
    let head = git(&work, &["rev-parse", "HEAD"]);
    let sink = seen.lock().sink.clone().unwrap();
    sink.send(Event::ApprovalRequested {
        session_id: s.id.clone(),
        approval: Approval {
            id: "ap1".into(),
            session_id: s.id.clone(),
            turn_id: None,
            item_id: None,
            kind: ApprovalKind::Command,
            title: "git push".into(),
            description: None,
            payload: serde_json::json!({"command": "/bin/zsh -lc 'git push -u origin feat'", "cwd": work}),
            options: vec![ApprovalOption::Accept, ApprovalOption::Decline],
            created_at: now(),
        },
    })
    .unwrap();
    let (id, message) = until(|| seen.lock().declined.first().cloned()).await;
    assert_eq!(id, "ap1");
    let staged = m.airlock_list(Default::default()).unwrap();
    assert_eq!(staged.len(), 1);
    let a = &staged[0];
    assert_eq!(a.source, AirlockSource::CodexApproval);
    assert!(message.unwrap().contains(&a.id));
    let AirlockPayload::Push { refs, .. } = &a.payload else {
        panic!("{:?}", a.payload)
    };
    assert_eq!(refs[0].remote_ref, "refs/heads/feat");
    assert_eq!(refs[0].new_sha, head);
    assert_eq!(refs[0].commits.len(), 1);
    assert_eq!(refs[0].diff.added, 1);
    // The approval never reached the user; the agent hears what happened.
    let note = until(|| seen.lock().sent.first().cloned()).await;
    assert!(
        note.starts_with("[Aura] Airlock") && note.contains(&a.id),
        "{note}"
    );
    assert_eq!(m.get_session(&s.id).unwrap().pending_count, 0);
    assert!(m.pending().0.is_empty());
}

#[tokio::test]
async fn confirm_runs_what_was_staged_and_a_change_since_makes_it_stale() {
    let (_tmp, remote, work) = repo();
    let (m, seen, s) = setup(&work).await;
    let req = AirlockStageRequest {
        session_id: s.id.clone(),
        cwd: work.display().to_string(),
        argv: argv(&["git", "push", "origin", "feat"]),
        source: AirlockSource::Shim,
        tool: None,
    };
    let r = m.airlock_stage(req.clone()).await.unwrap();
    assert_eq!(r.status, AirlockStageStatus::Staged);
    let first = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
    // The same command again: the same card.
    assert_eq!(m.airlock_stage(req).await.unwrap().id, r.id);

    // A new commit after staging: what would land is not what the user saw.
    std::fs::write(work.join("a.txt"), "three\n").unwrap();
    git(&work, &["commit", "-qam", "Add three"]);
    let err = m
        .airlock_confirm(&first.id, &first.fingerprint)
        .await
        .unwrap_err();
    assert_eq!(err.downcast_ref::<WorkError>().unwrap().code, "stale");
    assert_eq!(
        m.airlock_get(&first.id).unwrap().status,
        AirlockStatus::Stale
    );
    assert!(git(&remote, &["for-each-ref", "refs/heads/feat"]).is_empty());

    let again = m.airlock_restage(&first.id).await.unwrap();
    assert_ne!(again.id, first.id);
    // A fingerprint the user did not see is refused too.
    assert!(m.airlock_confirm(&again.id, "other").await.is_err());
    let again = m.airlock_restage(&again.id).await.unwrap();
    m.airlock_confirm(&again.id, &again.fingerprint)
        .await
        .unwrap();
    let done = until(|| {
        let a = m.airlock_get(&again.id).unwrap();
        a.status.is_final().then_some(a)
    })
    .await;
    assert_eq!(done.status, AirlockStatus::Done, "{:?}", done.receipt);
    let head = git(&work, &["rev-parse", "HEAD"]);
    assert_eq!(git(&remote, &["rev-parse", "refs/heads/feat"]), head);
    assert_eq!(
        done.receipt.unwrap().remote_sha.as_deref(),
        Some(head.as_str())
    );
    let note = until(|| seen.lock().sent.first().cloned()).await;
    assert!(
        note.contains("Airlock receipt") && note.contains("done"),
        "{note}"
    );
}

#[tokio::test]
async fn a_marker_in_a_sandboxed_command_output_is_staged() {
    let (_tmp, _remote, work) = repo();
    let (m, seen, s) = setup(&work).await;
    let req = AirlockStageRequest {
        session_id: "forged".into(),
        cwd: work.display().to_string(),
        argv: argv(&[
            "gh",
            "pr",
            "create",
            "--title",
            "Rate limits",
            "--body",
            "Adds them",
            "--base",
            "main",
        ]),
        source: AirlockSource::Shim,
        tool: None,
    };
    let item = Item::new(&s.id, None, ItemKind::CommandExec)
        .with_data(serde_json::json!({"command": "gh pr create", "output": format!("{}\nstaged\n", al::marker_line(&req))}))
        .completed();
    let sink = seen.lock().sink.clone().unwrap();
    sink.send(Event::ItemCompleted {
        session_id: s.id.clone(),
        item,
    })
    .unwrap();
    let a = until(|| {
        m.airlock_list(Default::default())
            .unwrap()
            .into_iter()
            .next()
    })
    .await;
    assert_eq!(a.session_id, s.id, "the marker cannot name another session");
    assert_eq!(a.source, AirlockSource::OutputMarker);
    let AirlockPayload::PrCreate {
        title, head, base, ..
    } = &a.payload
    else {
        panic!()
    };
    assert_eq!(
        (title.as_str(), head.as_str(), base.as_str()),
        ("Rate limits", "feat", "main")
    );
}
