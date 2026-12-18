use aura_core::*;
use aura_rpc::client::RpcClient;
use aura_rpc::server::RpcServer;
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

/// A provider that has no structured mode; only terminal sessions.
struct TerminalOnly;
#[async_trait::async_trait]
impl Provider for TerminalOnly {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Terminal
    }
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            kind: ProviderKind::Terminal,
            display_name: "Terminal".into(),
            available: true,
            version: None,
            binary: None,
            capabilities: CapabilitySet {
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
        _s: &Session,
        _f: bool,
        _sink: EventSink,
    ) -> anyhow::Result<Box<dyn Driver>> {
        anyhow::bail!("no structured mode")
    }
    fn terminal_command(&self, _s: &Session) -> Vec<String> {
        aura_pty::default_shell()
    }
}

#[tokio::test]
async fn terminal_session_roundtrip_over_ws() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn Store> = Arc::new(MemoryStore::default());
    let manager = Manager::new(store, vec![Arc::new(TerminalOnly)], None);
    let server = RpcServer::start(manager.clone(), dir.path(), None)
        .await
        .unwrap();
    let client = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();

    // bad token is refused
    assert!(RpcClient::connect(server.info.port, "nope").await.is_err());

    let pong: String = client.call_as("daemon.ping", json!({})).await.unwrap();
    assert_eq!(pong, "pong");

    let providers: Vec<ProviderInfo> = client.call_as("provider.list", json!({})).await.unwrap();
    assert_eq!(providers.len(), 1);

    let mut events = client.events();
    let mut pty = client.pty_output();
    let session: Session = client
        .call_as(
            "session.create",
            json!({
                "provider": "terminal",
                "cwd": dir.path().to_string_lossy(),
                "command": ["/bin/sh"],
                "title": "shell"
            }),
        )
        .await
        .unwrap();
    assert_eq!(session.mode, SessionMode::Terminal);
    assert_eq!(session.status, SessionStatus::Running);

    // SessionCreated arrives, after the default workspace this store did not have yet
    let ev = loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
        if !matches!(ev, Event::WorkspacesChanged { .. }) {
            break ev;
        }
    };
    assert!(matches!(ev, Event::SessionCreated { .. }));

    client
        .call("pty.attach", json!({ "id": session.id }))
        .await
        .unwrap();
    client
        .pty_input(&session.id, b"echo marker_$((40+2))\n")
        .await
        .unwrap();

    let mut out = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !out.contains("marker_42") && tokio::time::Instant::now() < deadline {
        if let Ok(Ok((sid, data))) =
            tokio::time::timeout(Duration::from_millis(500), pty.recv()).await
        {
            assert_eq!(sid, session.id);
            out.push_str(&String::from_utf8_lossy(&data));
        }
    }
    assert!(out.contains("marker_42"), "pty output was {out:?}");

    // scrollback via attach contains the marker too
    let att = client
        .call("pty.attach", json!({ "id": session.id }))
        .await
        .unwrap();
    let sb = att["scrollback"].as_str().unwrap();
    assert!(!sb.is_empty());

    // exit the shell -> ProcessExited + status Exited
    client.pty_input(&session.id, b"exit 7\n").await.unwrap();
    let mut exited = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while !exited && tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Event::ProcessExited { exit_code, .. })) =
            tokio::time::timeout(Duration::from_millis(500), events.recv()).await
        {
            assert_eq!(exit_code, Some(7));
            exited = true;
        }
    }
    assert!(exited);
    tokio::time::sleep(Duration::from_millis(100)).await;
    let s: Session = client
        .call_as("session.get", json!({ "id": session.id }))
        .await
        .unwrap();
    assert_eq!(s.status, SessionStatus::Exited);

    // restart and delete
    let s: Session = client
        .call_as("session.restart", json!({ "id": session.id }))
        .await
        .unwrap();
    assert_eq!(s.status, SessionStatus::Running);
    client
        .call("session.delete", json!({ "id": session.id }))
        .await
        .unwrap();
    let list: Vec<Session> = client.call_as("session.list", json!({})).await.unwrap();
    assert!(list.is_empty());

    // unknown method
    assert!(client.call("nope.nothing", json!({})).await.is_err());

    // fs helpers
    let home: Option<String> = client.call_as("fs.home", json!({})).await.unwrap();
    assert!(home.is_some());
    let _ = server.shutdown.send(());
}

#[test]
fn names_both_versions_and_the_fix_on_a_mismatch() {
    assert_eq!(aura_rpc::client::version_mismatch("0.2.9", "0.2.9"), None);
    let why = aura_rpc::client::version_mismatch("0.2.8", "0.2.9").unwrap();
    assert!(
        why.contains("aurad 0.2.8")
            && why.contains("aura 0.2.9")
            && why.contains("Restart the daemon from the app"),
        "{why}"
    );
}

/// A daemon of another version stays usable; only what it cannot answer fails, saying why.
#[tokio::test]
async fn explains_errors_from_a_daemon_of_another_version() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn Store> = Arc::new(MemoryStore::default());
    let manager = Manager::new(store, vec![Arc::new(TerminalOnly)], None);
    let server = RpcServer::start(manager, dir.path(), None).await.unwrap();

    let same = RpcClient::connect_from_dir(dir.path()).await.unwrap();
    assert_eq!(same.mismatch(), None);
    let err = same
        .call("pulls.newer_method", json!({}))
        .await
        .unwrap_err()
        .to_string();
    assert!(!err.contains("Restart the daemon"), "{err}");

    aura_rpc::server::write_daemon_info(
        dir.path(),
        &aura_rpc::DaemonInfo {
            version: "0.0.1".into(),
            ..server.info.clone()
        },
    )
    .unwrap();
    let other = RpcClient::connect_from_dir(dir.path()).await.unwrap();
    assert!(other.mismatch().unwrap().contains("aurad 0.0.1"));
    let pong: String = other.call_as("daemon.ping", json!({})).await.unwrap();
    assert_eq!(pong, "pong");
    let err = other
        .call("pulls.newer_method", json!({}))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("unknown method pulls.newer_method")
            && err.contains("aurad 0.0.1")
            && err.contains("Restart the daemon from the app"),
        "{err}"
    );
    let err = other
        .call("session.get", json!({}))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("Restart the daemon from the app"), "{err}");
    let err = other
        .call_as::<Vec<Session>>("daemon.ping", json!({}))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("could not read the reply to daemon.ping") && err.contains("aurad 0.0.1"),
        "{err}"
    );
}

#[tokio::test]
async fn workspaces_over_ws() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn Store> = Arc::new(MemoryStore::default());
    let manager = Manager::new(store, vec![Arc::new(TerminalOnly)], None);
    let server = RpcServer::start(manager.clone(), dir.path(), None)
        .await
        .unwrap();
    let client = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();
    let mut events = client.events();

    let list: Vec<Workspace> = client.call_as("workspace.list", json!({})).await.unwrap();
    assert_eq!(list.len(), 1);
    let default = list[0].clone();
    let infra: Workspace = client
        .call_as("workspace.create", json!({ "name": "Infra" }))
        .await
        .unwrap();
    let err = client
        .call("workspace.create", json!({ "name": "INFRA" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("already exists"), "{err}");
    let renamed: Workspace = client
        .call_as(
            "workspace.rename",
            json!({ "id": infra.id, "name": "Infra 2" }),
        )
        .await
        .unwrap();
    assert_eq!(renamed.name, "Infra 2");
    // The list is announced as it changes.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut announced = None;
    while announced.is_none() && tokio::time::Instant::now() < deadline {
        if let Ok(Ok(Event::WorkspacesChanged { workspaces })) =
            tokio::time::timeout(Duration::from_millis(500), events.recv()).await
        {
            if workspaces.iter().any(|w| w.name == "Infra 2") {
                announced = Some(workspaces);
            }
        }
    }
    assert_eq!(announced.unwrap().len(), 2);

    // Created without one: where the user last was.
    client
        .call("workspace.touch", json!({ "id": infra.id }))
        .await
        .unwrap();
    let create = |workspace: Option<&str>| {
        let mut p = json!({
            "provider": "terminal",
            "cwd": dir.path().to_string_lossy(),
            "command": ["/bin/sh"],
        });
        if let Some(w) = workspace {
            p["workspace"] = json!(w);
        }
        client.call_as::<Session>("session.create", p)
    };
    let a = create(None).await.unwrap();
    assert_eq!(a.workspace, infra.id);
    let b = create(Some(&default.id)).await.unwrap();
    assert_eq!(b.workspace, default.id);

    let moved: Vec<Session> = client
        .call_as(
            "session.set_workspace",
            json!({ "id": b.id, "workspace": infra.id }),
        )
        .await
        .unwrap();
    assert_eq!(moved.len(), 1);
    assert_eq!(moved[0].workspace, infra.id);

    // Holding sessions, a workspace needs somewhere to put them.
    assert!(client
        .call("workspace.delete", json!({ "id": infra.id }))
        .await
        .is_err());
    let left: Vec<Workspace> = client
        .call_as(
            "workspace.delete",
            json!({ "id": infra.id, "move_to": default.id }),
        )
        .await
        .unwrap();
    assert_eq!(left, vec![default.clone()]);

    let result: BulkDeleteResult = client
        .call_as(
            "session.delete_many",
            json!({ "ids": [a.id, "nope", b.id] }),
        )
        .await
        .unwrap();
    assert_eq!(result.deleted, vec![a.id.clone(), b.id.clone()]);
    assert_eq!(result.failed.len(), 1);
    assert_eq!(result.failed[0].id, "nope");
    let list: Vec<Session> = client.call_as("session.list", json!({})).await.unwrap();
    assert!(list.is_empty());
    let _ = server.shutdown.send(());
}

fn git_fixture(cwd: &std::path::Path, args: &[&str]) -> String {
    let output = aura_core::process::output(
        std::process::Command::new("git")
            .arg("-C")
            .arg(cwd)
            .args(args),
    )
    .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[tokio::test]
async fn session_creation_and_update_use_the_tracked_base_without_overwriting_work() {
    use std::{fs, path::Path};
    let temp = tempfile::tempdir().unwrap();
    let producer = temp.path().join("producer");
    let local = temp.path().join("local");
    fs::create_dir(&producer).unwrap();
    git_fixture(&producer, &["init", "-q", "-b", "main"]);
    git_fixture(&producer, &["config", "user.email", "test@example.com"]);
    git_fixture(&producer, &["config", "user.name", "Test"]);
    git_fixture(&producer, &["commit", "-qm", "base", "--allow-empty"]);
    let old = git_fixture(&producer, &["rev-parse", "HEAD"]);
    git_fixture(
        temp.path(),
        &[
            "clone",
            "-q",
            "-o",
            "upstream",
            producer.to_str().unwrap(),
            local.to_str().unwrap(),
        ],
    );
    git_fixture(&local, &["config", "user.email", "test@example.com"]);
    git_fixture(&local, &["config", "user.name", "Test"]);
    git_fixture(&producer, &["commit", "-qm", "second", "--allow-empty"]);
    let new = git_fixture(&producer, &["rev-parse", "HEAD"]);

    let manager = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(TerminalOnly)],
        Some(Arc::new(aura_git::Git)),
    );
    let server = RpcServer::start(manager.clone(), &temp.path().join("daemon"), None)
        .await
        .unwrap();
    let client = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();
    let create = |worktree| {
        client.call_as::<Session>(
            "session.create",
            json!({
                "provider": "terminal", "cwd": local, "worktree": worktree,
            }),
        )
    };
    let implicit = create(json!({"branch": "implicit"})).await.unwrap();
    assert_eq!(
        git_fixture(Path::new(&implicit.cwd), &["rev-parse", "HEAD"]),
        new
    );

    // The local checkout stays put even after the tracking ref advances.
    let plain = create(serde_json::Value::Null).await.unwrap();
    assert_eq!(git_fixture(&local, &["rev-parse", "upstream/main"]), new);
    assert_eq!(git_fixture(&local, &["rev-parse", "HEAD"]), old);
    let status = client
        .call("git.session_base_status", json!({"id": plain.id}))
        .await
        .unwrap();
    assert_eq!(
        status,
        json!({"upstream": "upstream/main", "behind": 1, "ahead": 0})
    );

    let explicit = create(json!({"branch": "explicit", "base": "main"}))
        .await
        .unwrap();
    let worktree = Path::new(&explicit.cwd);
    assert_eq!(git_fixture(worktree, &["rev-parse", "HEAD"]), old);
    let id = json!({"id": explicit.id});
    assert_eq!(
        client
            .call("git.session_base_status", id.clone())
            .await
            .unwrap(),
        json!({"upstream": "upstream/main", "behind": 1, "ahead": 0})
    );

    fs::write(worktree.join("keep.txt"), "keep").unwrap();
    let err = client
        .call("git.update_session_base", id.clone())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("untracked files"), "{err}");
    assert_eq!(
        fs::read_to_string(worktree.join("keep.txt")).unwrap(),
        "keep"
    );
    assert_eq!(git_fixture(worktree, &["rev-parse", "HEAD"]), old);
    fs::remove_file(worktree.join("keep.txt")).unwrap();

    assert_eq!(
        client
            .call("git.update_session_base", id.clone())
            .await
            .unwrap(),
        json!({"upstream": "upstream/main", "behind": 0, "ahead": 0})
    );
    assert_eq!(git_fixture(worktree, &["rev-parse", "HEAD"]), new);

    git_fixture(&local, &["merge", "--ff-only", "upstream/main"]);
    git_fixture(&local, &["commit", "-qm", "local-only", "--allow-empty"]);
    let local_tip = git_fixture(&local, &["rev-parse", "HEAD"]);
    let ahead = create(json!({"branch": "ahead"})).await.unwrap();
    assert_eq!(
        git_fixture(Path::new(&ahead.cwd), &["rev-parse", "HEAD"]),
        local_tip
    );
    assert_eq!(
        ahead.worktree.unwrap().base_ref.as_deref(),
        Some("refs/remotes/upstream/main")
    );

    manager.shutdown().await;
    client.call("daemon.shutdown", json!({})).await.unwrap();
    server.wait().await;
}

#[tokio::test]
async fn worktree_cleanup_rpc_rechecks_session_ownership_and_preserves_local_work() {
    use std::{fs, path::Path};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("repo");
    fs::create_dir(&root).unwrap();
    git_fixture(&root, &["init", "-q", "-b", "main"]);
    git_fixture(&root, &["config", "user.email", "test@example.com"]);
    git_fixture(&root, &["config", "user.name", "Test"]);
    fs::write(root.join(".gitignore"), "cache/\n").unwrap();
    git_fixture(&root, &["add", ".gitignore"]);
    git_fixture(&root, &["commit", "-qm", "base", "--allow-empty"]);

    let manager = Manager::new(
        Arc::new(MemoryStore::default()),
        vec![Arc::new(TerminalOnly)],
        Some(Arc::new(aura_git::Git)),
    );
    let server = RpcServer::start(manager.clone(), &temp.path().join("daemon"), None)
        .await
        .unwrap();
    let client = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();
    let session: Session = client.call_as("session.create", json!({
        "provider": "terminal", "cwd": root, "title": "Owner", "worktree": { "branch": "worker" },
    })).await.unwrap();
    let worktree = Path::new(&session.cwd);
    let list = || client.call("git.worktree_cleanup_list", json!({"cwd": root}));
    let remove = |request| {
        client.call(
            "git.worktree_cleanup_remove",
            json!({"cwd": root, "worktree": request}),
        )
    };

    let listing = list().await.unwrap();
    assert_eq!(listing["entries"].as_array().unwrap().len(), 1);
    let entry = &listing["entries"][0];
    assert_eq!(entry["sessions"], json!(["Owner"]));
    assert_eq!(entry["live_session"], true);
    assert_eq!(entry["tree"]["merged"], true);
    let mut request = json!({ "path": session.cwd, "branch": "worker", "head": entry["tree"]["head"],
        "discard_changes": true, "delete_branch": true, "changed": 0, "untracked": 0, "ignored": 0 });
    assert!(remove(request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("in use"));
    manager.set_archived(&session.id, true).await.unwrap();

    fs::create_dir(worktree.join("cache")).unwrap();
    fs::write(worktree.join("cache/data"), "keep").unwrap();
    assert_eq!(list().await.unwrap()["entries"][0]["tree"]["ignored"], 1);
    request["discard_changes"] = json!(false);
    assert!(remove(request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("ignored"));
    assert!(worktree.join("cache/data").is_file());
    request["ignored"] = json!(1);

    fs::write(worktree.join("precious.txt"), "keep").unwrap();
    assert_eq!(list().await.unwrap()["entries"][0]["tree"]["untracked"], 1);
    request["discard_changes"] = json!(false);
    assert!(remove(request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("has changes"));
    assert!(worktree.join("precious.txt").is_file());
    request["untracked"] = json!(1);

    git_fixture(worktree, &["commit", "-qm", "local work", "--allow-empty"]);
    request["discard_changes"] = json!(true);
    assert!(remove(request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("changed"));
    request["head"] = json!(git_fixture(worktree, &["rev-parse", "HEAD"]));
    request["delete_branch"] = json!(false);
    assert!(remove(request.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("Merge this worktree"));
    assert!(worktree.join("precious.txt").is_file());

    git_fixture(&root, &["merge", "--ff-only", "worker"]);
    request["delete_branch"] = json!(true);
    assert_eq!(
        remove(request).await.unwrap(),
        json!({"branch_deleted": true, "branch_error": null})
    );
    assert!(!worktree.exists());

    client.call("daemon.shutdown", json!({})).await.unwrap();
    server.wait().await;
}

#[tokio::test]
async fn system_prompts_part_by_part_and_conditions_over_ws() {
    let dir = tempfile::tempdir().unwrap();
    let store: Arc<dyn Store> = Arc::new(MemoryStore::default());
    let manager = Manager::new(store, vec![Arc::new(TerminalOnly)], None);
    let server = RpcServer::start(manager.clone(), dir.path(), None)
        .await
        .unwrap();
    let client = RpcClient::connect(server.info.port, &server.info.token)
        .await
        .unwrap();
    let session: Session = client
        .call_as(
            "session.create",
            json!({
                "provider": "terminal",
                "cwd": dir.path().to_string_lossy(),
                "command": ["/bin/sh"],
                "system_prompt": "Be brief."
            }),
        )
        .await
        .unwrap();

    let e: EffectivePrompt = client
        .call_as("prompts.effective", json!({ "id": session.id }))
        .await
        .unwrap();
    assert_eq!(e.text, manager.instructions_for(&session).unwrap());
    assert_eq!(e.text, aura_core::prompts::join(&e.parts));
    assert_eq!(
        e.parts.last().map(|p| (p.label.as_str(), p.source)),
        Some(("Session prompt", PromptSource::User))
    );

    let r: RenderedPrompt = client
        .call_as(
            "prompts.render",
            json!({
                "text": "A{{#if orchestrator}} B{{/if}}{{#if sunny}}C{{/if}}",
                "context": { "orchestrator": true, "worker": false, "feature_owner": false,
                             "load_balancer": false, "agent": "claude" }
            }),
        )
        .await
        .unwrap();
    assert_eq!(r.text, "A B{{#if sunny}}C{{/if}}");
    assert_eq!(r.warnings.len(), 1, "{:?}", r.warnings);
}
