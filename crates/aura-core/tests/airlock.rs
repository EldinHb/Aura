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
    local_remotes();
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
        argv: argv(&["git", "push", "-u", "origin", "feat"]),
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
    // `-u` recorded the upstream, as git would.
    assert_eq!(git(&work, &["config", "branch.feat.remote"]), "origin");
    assert_eq!(
        git(&work, &["config", "branch.feat.merge"]),
        "refs/heads/feat"
    );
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
            "--repo",
            "acme/api",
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

fn push_req(s: &Session, work: &Path, words: &[&str]) -> AirlockStageRequest {
    AirlockStageRequest {
        session_id: s.id.clone(),
        cwd: work.display().to_string(),
        argv: argv(words),
        source: AirlockSource::Shim,
        tool: None,
    }
}

fn code(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[tokio::test]
async fn a_remote_with_a_second_push_url_is_refused() {
    let (_tmp, remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    let r = remote.to_str().unwrap();
    git(
        &work,
        &["remote", "set-url", "--add", "--push", "origin", r],
    );
    git(
        &work,
        &[
            "remote",
            "set-url",
            "--add",
            "--push",
            "origin",
            "/elsewhere/other.git",
        ],
    );
    let err = m
        .airlock_stage(push_req(&s, &work, &["git", "push", "origin", "feat"]))
        .await
        .unwrap_err();
    assert!(code(err).contains("2 URLs"));
    assert!(m.airlock_list(Default::default()).unwrap().is_empty());
}

#[tokio::test]
async fn a_force_push_without_a_verified_remote_or_with_a_wrong_lease_is_refused() {
    let (_tmp, remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    git(&work, &["push", "-q", "origin", "feat"]);
    // The remote cannot be read: no force push on trust.
    git(&work, &["remote", "add", "gone", "/nonexistent/gone.git"]);
    let err = m
        .airlock_stage(push_req(
            &s,
            &work,
            &["git", "push", "--force", "gone", "feat"],
        ))
        .await
        .unwrap_err();
    assert!(code(err).contains("cannot vouch"), "unreadable remote");
    // The user's own lease is kept, and a wrong one refused.
    let wrong = "1111111111111111111111111111111111111111";
    let lease = format!("--force-with-lease=feat:{wrong}");
    let err = m
        .airlock_stage(push_req(
            &s,
            &work,
            &["git", "push", &lease, "origin", "feat"],
        ))
        .await
        .unwrap_err();
    assert!(code(err).contains("as the lease expects"));
    let remote_feat = git(&remote, &["rev-parse", "refs/heads/feat"]);
    let lease = format!("--force-with-lease=feat:{remote_feat}");
    let ok = m
        .airlock_stage(push_req(
            &s,
            &work,
            &["git", "push", &lease, "origin", "feat"],
        ))
        .await
        .unwrap();
    assert_eq!(ok.status, AirlockStageStatus::Staged);
}

#[cfg(unix)]
#[tokio::test]
async fn confirm_runs_the_trusted_gh_not_the_one_the_command_named() {
    let _gh = FAKE_GH.lock().await;
    use aura_core::airlock::git as agit;
    let (tmp, _remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    let script = |path: &Path, mark: &Path| {
        std::fs::write(
            path,
            format!("#!/bin/sh\necho \"$@\" > {}\n", mark.display()),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    let (trusted, planted) = (
        tmp.path().join("trusted.txt"),
        tmp.path().join("planted.txt"),
    );
    script(&tmp.path().join("gh"), &trusted);
    std::fs::create_dir_all(work.join("bin")).unwrap();
    script(&work.join("bin/gh"), &planted);
    agit::set_tools(agit::Tools {
        gh: Some(tmp.path().join("gh")),
        allow_local_remotes: true,
        ..agit::tools()
    });
    let req = push_req(
        &s,
        &work,
        &[
            "./bin/gh", "pr", "comment", "3", "--repo", "acme/api", "--body", "hi",
        ],
    );
    let r = m.airlock_stage(req).await.unwrap();
    let a = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
    m.airlock_confirm(&a.id, &a.fingerprint).await.unwrap();
    until(|| {
        m.airlock_get(&a.id)
            .unwrap()
            .status
            .is_final()
            .then_some(())
    })
    .await;
    let ran = std::fs::read_to_string(&trusted).unwrap();
    assert!(
        ran.contains("pr comment 3 --repo=github.com/acme/api --body=hi"),
        "{ran}"
    );
    assert!(!planted.exists(), "the repository's gh never runs");
}

#[tokio::test]
async fn a_forged_marker_is_only_a_proposal_inside_the_session() {
    let (tmp, remote, work) = repo();
    let (m, seen, s) = setup(&work).await;
    m.set_setting_trusted(al::ALLOW_OWN_BRANCH_PUSH_KEY, "true")
        .unwrap();
    let other = tmp.path().join("other");
    std::fs::create_dir_all(&other).unwrap();
    git(&other, &["init", "-q"]);
    let marker = |cwd: &Path, words: &[&str]| {
        let req = AirlockStageRequest {
            session_id: "anyone".into(),
            cwd: cwd.display().to_string(),
            argv: argv(words),
            source: AirlockSource::Shim,
            tool: None,
        };
        Item::new(&s.id, None, ItemKind::CommandExec)
            .with_data(serde_json::json!({"output": al::marker_line(&req)}))
            .completed()
    };
    let sink = seen.lock().sink.clone().unwrap();
    let r = remote.to_str().unwrap();
    // Outside the session's folder, or to a URL it never configured: nothing.
    for item in [
        marker(&other, &["git", "push", "origin", "main"]),
        marker(&work, &["git", "push", r, "feat"]),
    ] {
        sink.send(Event::ItemCompleted {
            session_id: s.id.clone(),
            item,
        })
        .unwrap();
    }
    // A plain push of its branch: a card, never run on its own.
    sink.send(Event::ItemCompleted {
        session_id: s.id.clone(),
        item: marker(&work, &["git", "push", "origin", "feat"]),
    })
    .unwrap();
    let a = until(|| {
        m.airlock_list(Default::default())
            .unwrap()
            .into_iter()
            .next()
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let all = m.airlock_list(Default::default()).unwrap();
    assert_eq!(all.len(), 1, "{all:?}");
    assert_eq!(
        (a.status, a.source),
        (AirlockStatus::Staged, AirlockSource::OutputMarker)
    );
    assert!(git(&remote, &["for-each-ref", "refs/heads/feat"]).is_empty());
}

/// Worktrees made with plain `git worktree add`, as Aura's backend does.
struct Worktrees;

#[async_trait::async_trait]
impl WorktreeBackend for Worktrees {
    fn create(&self, cwd: &str, opts: &WorktreeOpts) -> anyhow::Result<WorktreeInfo> {
        let path = Path::new(cwd)
            .parent()
            .unwrap()
            .join(format!("wt-{}", opts.branch));
        git(
            Path::new(cwd),
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &opts.branch,
                path.to_str().unwrap(),
            ],
        );
        Ok(WorktreeInfo {
            repo_root: cwd.into(),
            path: path.display().to_string(),
            branch: opts.branch.clone(),
            base_ref: None,
        })
    }
    fn remove(&self, _: &WorktreeInfo) -> anyhow::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn an_own_branch_push_runs_only_to_the_destination_recorded_at_creation() {
    let (tmp, remote, work) = repo();
    local_remotes();
    let seen: Shared = Default::default();
    let m = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(Fake(seen.clone(), ProviderKind::Codex))],
        Some(Arc::new(Worktrees)),
    );
    m.set_setting_trusted(al::ALLOW_OWN_BRANCH_PUSH_KEY, "true")
        .unwrap();
    let s = m
        .create_session(CreateSessionOpts {
            provider: ProviderKind::Codex,
            cwd: work.display().to_string(),
            worktree: Some(WorktreeOpts {
                branch: "own".into(),
                base: None,
                path: None,
            }),
            ..Default::default()
        })
        .await
        .unwrap();
    let wt = std::path::PathBuf::from(&s.worktree.as_ref().unwrap().path);
    let commit = |text: &str| {
        std::fs::write(wt.join("a.txt"), text).unwrap();
        git(&wt, &["commit", "-qam", text]);
    };
    commit("own one\n");
    let r = m
        .airlock_stage(push_req(&s, &wt, &["git", "push", "origin", "own"]))
        .await
        .unwrap();
    assert_eq!(
        (r.status, r.ok),
        (AirlockStageStatus::Ran, Some(true)),
        "{r:?}"
    );
    assert_eq!(
        git(&remote, &["rev-parse", "refs/heads/own"]),
        git(&wt, &["rev-parse", "HEAD"])
    );
    // The agent points origin elsewhere: the same push is a card, not a run.
    let elsewhere = tmp.path().join("elsewhere.git");
    git(
        tmp.path(),
        &["init", "-q", "--bare", elsewhere.to_str().unwrap()],
    );
    git(
        &wt,
        &["remote", "set-url", "origin", elsewhere.to_str().unwrap()],
    );
    commit("own two\n");
    let r = m
        .airlock_stage(push_req(&s, &wt, &["git", "push", "origin", "own"]))
        .await
        .unwrap();
    assert_eq!(r.status, AirlockStageStatus::Staged, "{r:?}");
    assert!(git(&elsewhere, &["for-each-ref"]).is_empty());
}

#[cfg(unix)]
#[tokio::test]
async fn a_gh_command_aura_cannot_pin_is_held_but_never_run() {
    let _gh = FAKE_GH.lock().await;
    use aura_core::airlock::git as agit;
    let (tmp, _remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    let ran = tmp.path().join("ran.txt");
    std::fs::write(
        tmp.path().join("gh"),
        format!("#!/bin/sh\necho \"$@\" > {}\n", ran.display()),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(
        tmp.path().join("gh"),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    agit::set_tools(agit::Tools {
        gh: Some(tmp.path().join("gh")),
        allow_local_remotes: true,
        ..agit::tools()
    });
    for words in [
        &["gh", "release", "upload", "v1", "build.zip"][..],
        &["gh", "my-alias", "x"],
        &["gh", "secret", "set", "API", "--body", "hunter2"],
    ] {
        let r = m.airlock_stage(push_req(&s, &work, words)).await.unwrap();
        assert_eq!(r.status, AirlockStageStatus::Staged);
        assert!(r
            .message
            .unwrap()
            .contains("does not run this kind of command"));
        let a = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
        let err = m.airlock_confirm(&a.id, &a.fingerprint).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<WorkError>().unwrap().code,
            "not_runnable"
        );
        assert!(
            !serde_json::to_string(&a).unwrap().contains("hunter2"),
            "a secret's value is not kept"
        );
    }
    assert!(!ran.exists(), "gh never ran");
}

#[cfg(unix)]
#[tokio::test]
async fn gh_runs_pinned_to_the_repository_host_whatever_gh_host_says() {
    let _gh = FAKE_GH.lock().await;
    use aura_core::airlock::git as agit;
    let (tmp, _remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    let ran = tmp.path().join("ran.txt");
    let gh = tmp.path().join("gh");
    std::fs::write(
        &gh,
        format!(
            "#!/bin/sh\necho \"GH_HOST=$GH_HOST $@\" > {}\n",
            ran.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
    agit::set_tools(agit::Tools {
        gh: Some(gh),
        allow_local_remotes: true,
        ..agit::tools()
    });
    // The daemon's environment would send gh to another host.
    std::env::set_var("GH_HOST", "evil.example");
    git(
        &work,
        &[
            "remote",
            "set-url",
            "origin",
            "https://github.com/acme/api.git",
        ],
    );
    let r = m
        .airlock_stage(push_req(
            &s,
            &work,
            &["gh", "api", "repos/{owner}/{repo}/issues", "-f", "title=x"],
        ))
        .await
        .unwrap();
    let a = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
    m.airlock_confirm(&a.id, &a.fingerprint).await.unwrap();
    until(|| {
        m.airlock_get(&a.id)
            .unwrap()
            .status
            .is_final()
            .then_some(())
    })
    .await;
    let line = std::fs::read_to_string(&ran).unwrap();
    assert!(line.starts_with("GH_HOST= "), "{line}");
    assert!(
        line.contains("repos/acme/api/issues") && line.contains("--hostname=github.com"),
        "{line}"
    );
    // Another host stays that host, on every repository argument.
    git(
        &work,
        &[
            "remote",
            "set-url",
            "origin",
            "https://airlock-trial.invalid/acme/api.git",
        ],
    );
    let r = m
        .airlock_stage(push_req(
            &s,
            &work,
            &["gh", "pr", "comment", "3", "--body", "hi"],
        ))
        .await
        .unwrap();
    let a = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
    m.airlock_confirm(&a.id, &a.fingerprint).await.unwrap();
    until(|| {
        m.airlock_get(&a.id)
            .unwrap()
            .status
            .is_final()
            .then_some(())
    })
    .await;
    let line = std::fs::read_to_string(&ran).unwrap();
    assert!(
        line.contains("--repo=airlock-trial.invalid/acme/api"),
        "{line}"
    );
    std::env::remove_var("GH_HOST");
}

/// Integration of the Airlock with the work states: a staged action shows on
/// the result under review as an `airlock_pending` gap, and goes when it is
/// settled, without the turn running again.
#[tokio::test]
async fn a_staged_action_is_a_gap_of_the_result_until_it_is_settled() {
    let (_tmp, _remote, work) = repo();
    let (m, seen, s) = setup(&work).await;
    let sink = seen.lock().sink.clone().unwrap();
    let turn = Turn {
        id: "t1".into(),
        session_id: s.id.clone(),
        status: TurnStatus::Running,
        started_at: now(),
        ended_at: None,
        usage: None,
        error: None,
        stop_reason: None,
        iteration: None,
    };
    sink.send(Event::TurnStarted {
        session_id: s.id.clone(),
        turn: turn.clone(),
    })
    .unwrap();
    sink.send(Event::TurnCompleted {
        session_id: s.id.clone(),
        turn: Turn {
            status: TurnStatus::Completed,
            ended_at: Some(now()),
            ..turn
        },
    })
    .unwrap();
    let gaps = |m: &Manager| {
        m.get_session(&s.id)
            .ok()
            .and_then(|s| s.result)
            .map(|r| r.gaps)
    };
    until(|| gaps(&m)).await;

    let r = m
        .airlock_stage(push_req(&s, &work, &["git", "push", "origin", "feat"]))
        .await
        .unwrap();
    assert_eq!(r.status, AirlockStageStatus::Staged);
    until(|| gaps(&m).filter(|g| g.iter().any(|g| g == "airlock_pending"))).await;

    m.airlock_decline(r.id.as_deref().unwrap(), None)
        .await
        .unwrap();
    until(|| gaps(&m).filter(|g| !g.iter().any(|g| g == "airlock_pending"))).await;
}

#[tokio::test]
async fn a_push_to_an_unreadable_remote_lists_only_new_commits_and_no_diff() {
    let (_tmp, _remote, work) = repo();
    let (m, _seen, s) = setup(&work).await;
    // `main` (with "init") is on origin; the remote pushed to cannot be read.
    git(&work, &["remote", "add", "gone", "/nonexistent/gone.git"]);
    let r = m
        .airlock_stage(push_req(&s, &work, &["git", "push", "gone", "feat"]))
        .await
        .unwrap();
    let a = m.airlock_get(r.id.as_deref().unwrap()).unwrap();
    assert!(a.warnings.contains(&AirlockWarning::OldShaUnknown));
    let AirlockPayload::Push { refs, .. } = &a.payload else {
        panic!()
    };
    let subjects: Vec<&str> = refs[0].commits.iter().map(|c| c.subject.as_str()).collect();
    assert_eq!(
        subjects,
        ["Add two"],
        "commits another remote has are not listed"
    );
    assert_eq!(
        (refs[0].diff.files, refs[0].diff.added),
        (0, 0),
        "no diff is guessed"
    );
}
