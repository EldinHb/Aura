//! The Airlock (`airlock.*`): staging, confirming and declining an agent's
//! external actions. See [`crate::airlock`] and `docs/design/airlock.md`.

use super::*;
use crate::airlock::resolve::{self, ResolveContext, Resolved};
use crate::airlock::{
    self as al, AgentAirlock, AirlockAction, AirlockFilter, AirlockKind, AirlockPayload,
    AirlockReceipt, AirlockRepoSettings, AirlockSource, AirlockStageRequest, AirlockStageResult,
    AirlockStageStatus, AirlockStatus, AirlockWarning,
};
use crate::work::WorkError;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

/// Feature-record namespace of what the daemon recorded about each session
/// when it was made (see [`Origin`]), by session id.
const ORIGINS: &str = "airlock_origins";
/// Feature-record namespace of the Airlock's actions, by id.
const ACTIONS: &str = "airlock_actions";
/// Settled actions kept; older ones are forgotten.
const KEEP_SETTLED: usize = 300;
/// Output kept per stream in a receipt.
const TAIL: usize = 4 * 1024;
/// How long an approved GitHub MCP call may be made.
const MCP_ALLOWANCE_MINUTES: i64 = 60;

/// What the Airlock holds in memory.
#[derive(Default)]
pub(super) struct State {
    loaded: bool,
    actions: BTreeMap<String, AirlockAction>,
    /// Approved MCP calls the agent may now make once: (session, fingerprint, until).
    allowances: Vec<(SessionId, String, DateTime<Utc>)>,
    /// Agents must not start without the Airlock (see `require_airlock`).
    required: bool,
    /// Approvals let through after all (the Airlock was off for them).
    passed: std::collections::HashSet<String>,
}

/// A session as the daemon recorded it when it made it, before its agent
/// ran: what confinement and the own-branch rule trust, rather than the
/// repository's config as it is later.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Origin {
    /// The session's folder, canonical.
    root: std::path::PathBuf,
    /// For a worktree: its branch, the remote it pushes to and that
    /// remote's push URL.
    branch: Option<String>,
    remote: Option<String>,
    url: Option<String>,
}

impl Manager {
    // ----------------------------------------------------------------- state

    /// Record a new session's folder and push destination (see [`Origin`]).
    pub(super) async fn airlock_record_origin(&self, s: &Session) {
        let dir = s
            .worktree
            .as_ref()
            .map(|w| w.path.clone())
            .unwrap_or_else(|| s.cwd.clone());
        let Ok(root) = std::fs::canonicalize(&dir) else {
            return;
        };
        let (mut branch, mut remote, mut url) = (None, None, None);
        if let Some(wt) = &s.worktree {
            let r = al::git::opt(&root, &["config", &format!("branch.{}.remote", wt.branch)])
                .await
                .unwrap_or_else(|| "origin".into());
            let urls = al::git::opt(&root, &["remote", "get-url", "--push", "--all", &r]).await;
            // A URL holding a credential is never kept; that session's
            // own-branch pushes are then always staged.
            if let Some(u) = urls.filter(|u| u.lines().count() == 1 && !al::has_credential(u)) {
                url = Some(u.trim().to_string());
                remote = Some(r);
                branch = Some(wt.branch.clone());
            }
        }
        let origin = Origin {
            root,
            branch,
            remote,
            url,
        };
        if let Err(e) = self.inner.store.save_feature_record(
            ORIGINS,
            &s.id,
            &serde_json::to_string(&origin).unwrap_or_default(),
        ) {
            tracing::warn!(
                "could not record session {}'s folder for the airlock: {e}",
                s.id
            );
        }
    }

    fn origin_of(&self, id: &str) -> Option<Origin> {
        self.inner
            .store
            .feature_records(ORIGINS)
            .ok()?
            .into_iter()
            .find(|(k, _)| k == id)
            .and_then(|(_, v)| serde_json::from_str(&v).ok())
    }

    /// Read the stored actions once. An action that was running when the
    /// daemon stopped cannot be known to have finished: it fails.
    fn airlock_load(&self) {
        let mut st = self.inner.airlock.lock();
        if st.loaded {
            return;
        }
        st.loaded = true;
        let records = self
            .inner
            .store
            .feature_records(ACTIONS)
            .unwrap_or_else(|e| {
                tracing::warn!("could not read airlock actions: {e}");
                vec![]
            });
        for (_, json) in records {
            let Ok(mut a) = serde_json::from_str::<AirlockAction>(&json) else {
                continue;
            };
            if a.status == AirlockStatus::Running {
                a.status = AirlockStatus::Failed;
                let now = crate::now();
                a.receipt = Some(AirlockReceipt {
                    exit_code: None,
                    stdout_tail: String::new(),
                    stderr_tail:
                        "Aura stopped while this ran; check the remote before running it again."
                            .into(),
                    url: None,
                    remote_sha: None,
                    confirmed_at: a.decided_at.unwrap_or(now),
                    finished_at: now,
                    duration_ms: 0,
                });
                let _ = self.inner.store.save_feature_record(
                    ACTIONS,
                    &a.id,
                    &serde_json::to_string(&a).unwrap_or_default(),
                );
            }
            st.actions.insert(a.id.clone(), a);
        }
    }

    /// Keep `a`: in memory, in the store, and tell the clients.
    fn airlock_save(&self, a: &AirlockAction) {
        if let Err(e) = self.inner.store.save_feature_record(
            ACTIONS,
            &a.id,
            &serde_json::to_string(a).unwrap_or_default(),
        ) {
            tracing::warn!("could not store airlock action {}: {e}", a.id);
        }
        let forget: Vec<String> = {
            let mut st = self.inner.airlock.lock();
            st.actions.insert(a.id.clone(), a.clone());
            let mut settled: Vec<(DateTime<Utc>, String)> = st
                .actions
                .values()
                .filter(|a| a.status.is_final())
                .map(|a| (a.decided_at.unwrap_or(a.staged_at), a.id.clone()))
                .collect();
            if settled.len() <= KEEP_SETTLED {
                vec![]
            } else {
                settled.sort();
                let n = settled.len() - KEEP_SETTLED;
                let ids: Vec<String> = settled.into_iter().take(n).map(|(_, id)| id).collect();
                for id in &ids {
                    st.actions.remove(id);
                }
                ids
            }
        };
        for id in forget {
            let _ = self.inner.store.delete_feature_record(ACTIONS, &id);
        }
        // A push changes what the branch's collisions are measured from.
        if a.kind == AirlockKind::Push && a.status == AirlockStatus::Done {
            self.collisions_touch(&a.session_id);
        }
        self.broadcast(Event::AirlockChanged { action: a.clone() });
    }

    /// Staged actions past `airlock.expire_hours` expire; the agent is not told.
    fn airlock_expire(&self) {
        let hours = self.setting_u64(al::EXPIRE_HOURS_KEY, al::EXPIRE_HOURS_DEFAULT);
        let cutoff = crate::now() - ChronoDuration::hours(hours as i64);
        let expired: Vec<AirlockAction> = self
            .inner
            .airlock
            .lock()
            .actions
            .values()
            .filter(|a| a.status == AirlockStatus::Staged && a.staged_at < cutoff)
            .cloned()
            .collect();
        for mut a in expired {
            a.status = AirlockStatus::Expired;
            a.decided_at = Some(crate::now());
            self.airlock_save(&a);
        }
    }

    fn setting_u64(&self, key: &str, default: u64) -> u64 {
        self.get_setting(key)
            .ok()
            .flatten()
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(default)
    }

    fn setting_bool(&self, key: &str, default: bool) -> bool {
        match self.get_setting(key).ok().flatten().as_deref() {
            Some("true") => true,
            Some("false") => false,
            _ => default,
        }
    }

    /// Whether the Airlock stages in `repo_root`, and whether pushes to the
    /// session's own branch are let through there.
    fn airlock_policy(&self, repo_root: Option<&str>) -> (bool, bool) {
        let global_on = self.get_setting(al::MODE_KEY).ok().flatten().as_deref() != Some("off");
        let global_own = self.setting_bool(al::ALLOW_OWN_BRANCH_PUSH_KEY, false);
        let repo: Option<AirlockRepoSettings> = repo_root.and_then(|root| {
            let raw = self.get_setting(al::REPOS_KEY).ok().flatten()?;
            let mut all: BTreeMap<String, AirlockRepoSettings> = serde_json::from_str(&raw).ok()?;
            all.remove(root)
        });
        let on = match repo.as_ref().map(|r| r.mode.as_str()) {
            Some("stage") => true,
            Some("off") => false,
            _ => global_on,
        };
        let own = repo
            .and_then(|r| r.allow_own_branch_push)
            .unwrap_or(global_own);
        (on, own)
    }

    fn airlock_hosts(&self) -> Vec<String> {
        self.get_setting(al::HOSTS_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_else(|| al::HOSTS_DEFAULT.iter().map(|h| h.to_string()).collect())
    }

    /// The top of a session's tree.
    fn leader_of(&self, s: &Session) -> SessionId {
        let mut id = s.id.clone();
        let mut next = s.orchestrator_id.clone();
        let mut hops = 0;
        while let Some(o) = next {
            hops += 1;
            if hops > 16 {
                break;
            }
            id = o.clone();
            next = self.get_session(&o).ok().and_then(|o| o.orchestrator_id);
        }
        id
    }

    pub(super) async fn repo_root_of(&self, cwd: &str) -> Option<String> {
        let backend = self.inner.worktrees.clone()?;
        let cwd = cwd.to_string();
        tokio::task::spawn_blocking(move || backend.repo_root(&cwd))
            .await
            .ok()
            .flatten()
    }

    /// `proof.sensitive_patterns` (or the defaults) plus the repository's
    /// `.aura/sensitive`.
    fn sensitive_patterns(&self, repo_root: Option<&str>) -> Vec<String> {
        use crate::work::proof;
        let mut patterns: Vec<String> = self
            .get_setting(proof::SENSITIVE_PATTERNS_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_else(|| {
                proof::SENSITIVE_PATTERNS_DEFAULT
                    .iter()
                    .map(|p| p.to_string())
                    .collect()
            });
        if let Some(root) = repo_root {
            if let Ok(text) = std::fs::read_to_string(Path::new(root).join(proof::SENSITIVE_FILE)) {
                patterns.extend(
                    text.lines()
                        .map(str::trim)
                        .filter(|l| !l.is_empty() && !l.starts_with('#'))
                        .map(String::from),
                );
            }
        }
        patterns
    }

    // ----------------------------------------------------------------- stage

    /// Stage an agent's command if it is gated (`airlock.stage`).
    pub async fn airlock_stage(&self, req: AirlockStageRequest) -> Result<AirlockStageResult> {
        self.airlock_load();
        let s = self.get_session(&req.session_id).map_err(|_| {
            WorkError::new(
                "unknown_session",
                format!("unknown session {}", req.session_id),
            )
        })?;
        let not_gated = || AirlockStageResult {
            status: AirlockStageStatus::NotGated,
            id: None,
            message: None,
            ok: None,
        };
        let cwd = if req.cwd.is_empty() {
            s.cwd.clone()
        } else {
            req.cwd.clone()
        };
        let repo_root = self.repo_root_of(&cwd).await;
        let (on, allow_own) = self.airlock_policy(repo_root.as_deref());
        if !on {
            return Ok(not_gated());
        }
        let resolved = match &req.tool {
            Some(tool) => {
                if !al::parse::gated_mcp(&tool.server, &tool.name) {
                    return Ok(not_gated());
                }
                if al::has_credential(&tool.arguments.to_string()) {
                    return Err(WorkError::new(
                        "credential",
                        "the tool call holds a credential; Aura's airlock does not stage credentials",
                    )
                    .into());
                }
                let r = resolve::mcp(&tool.server, &tool.name, &tool.arguments);
                if self.take_allowance(&s.id, &r.fingerprint) {
                    return Ok(not_gated());
                }
                r
            }
            None => {
                if al::parse::gated(&req.argv).is_none() {
                    return Ok(not_gated());
                }
                let ctx = ResolveContext {
                    prs: s.prs.clone(),
                    root: self.session_root(&s).await,
                    marker: req.source == AirlockSource::OutputMarker,
                };
                resolve::resolve(&req.argv, Path::new(&cwd), &ctx)
                    .await
                    .map_err(|e| {
                        WorkError::new(
                            "unresolved",
                            format!("Aura's airlock could not read this command: {e:#}"),
                        )
                    })?
            }
        };
        // An own-branch push the user lets through: Aura runs it, keeping a
        // receipt. Never for a marker, which is only a proposal.
        let own_push = allow_own
            && req.source != AirlockSource::OutputMarker
            && self.is_own_branch_push(&s, &resolved).await;
        // The same action, still waiting: the same card.
        if !own_push {
            let existing = self
                .inner
                .airlock
                .lock()
                .actions
                .values()
                .find(|a| {
                    a.session_id == s.id
                        && a.fingerprint == resolved.fingerprint
                        && a.status == AirlockStatus::Staged
                })
                .cloned();
            if let Some(a) = existing {
                return Ok(staged(&a));
            }
        }
        let mut warnings = resolved.warnings.clone();
        let patterns = self.sensitive_patterns(repo_root.as_deref());
        if resolved
            .paths
            .iter()
            .any(|p| patterns.iter().any(|g| resolve::glob_match(g, p)))
        {
            warnings.push(AirlockWarning::SensitivePath);
        }
        if resolved.kind == AirlockKind::Push && self.has_conflict_collision(&s.id) {
            warnings.push(AirlockWarning::Collision);
        }
        let action = AirlockAction {
            id: crate::new_id(),
            session_id: s.id.clone(),
            leader_id: self.leader_of(&s),
            repo_root,
            cwd,
            kind: resolved.kind,
            source: req.source,
            argv: resolved
                .shown_argv
                .clone()
                .unwrap_or_else(|| req.argv.clone()),
            summary: resolved.summary.clone(),
            payload: resolved.payload.clone(),
            warnings,
            fingerprint: resolved.fingerprint.clone(),
            status: AirlockStatus::Staged,
            staged_at: crate::now(),
            decided_at: None,
            decline_note: None,
            receipt: None,
        };
        if own_push {
            let mut a = action;
            a.status = AirlockStatus::Running;
            a.decided_at = Some(crate::now());
            self.airlock_save(&a);
            let done = self.airlock_run(a, resolved, false).await;
            let ok = done.status == AirlockStatus::Done;
            return Ok(AirlockStageResult {
                status: AirlockStageStatus::Ran,
                id: Some(done.id.clone()),
                message: Some(al::receipt_message(&done)),
                ok: Some(ok),
            });
        }
        self.airlock_save(&action);
        Ok(staged(&action))
    }

    /// A plain push of the session's own worktree branch, from that branch,
    /// at its current commit, to the remote it tracks (else `origin`), and
    /// not to the default branch.
    async fn is_own_branch_push(&self, s: &Session, r: &Resolved) -> bool {
        let (Some(wt), Some(own), Some(origin)) = (&s.worktree, &r.own, self.origin_of(&s.id))
        else {
            return false;
        };
        // The destination the daemon recorded when it made the session, not
        // the repository's config now (which the agent can change).
        let (Some(branch), Some(remote), Some(url)) = (origin.branch, origin.remote, origin.url)
        else {
            return false;
        };
        let dir = Path::new(&wt.path);
        let branch_ref = format!("refs/heads/{branch}");
        let head = al::git::opt(dir, &["rev-parse", "--verify", "--quiet", &branch_ref]).await;
        let default = resolve::default_branch(dir, &remote).await;
        branch == wt.branch
            && own.local_ref == branch_ref
            && r.push_refs == [branch_ref.clone()]
            && own.remote.as_deref() == Some(remote.as_str())
            && own.url == url
            && head.as_deref() == Some(own.new_sha.as_str())
            && default.as_deref() != Some(branch.as_str())
    }

    /// The session's folder, canonical, as the daemon recorded it when it
    /// made the session (else its worktree or folder now): never what the
    /// repository says it is.
    pub(super) async fn session_root(&self, s: &Session) -> std::path::PathBuf {
        if let Some(o) = self.origin_of(&s.id) {
            return o.root;
        }
        let dir = s
            .worktree
            .as_ref()
            .map(|w| w.path.clone())
            .unwrap_or_else(|| s.cwd.clone());
        std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.into())
    }

    fn take_allowance(&self, session: &str, fingerprint: &str) -> bool {
        let now = crate::now();
        let mut st = self.inner.airlock.lock();
        st.allowances.retain(|(_, _, until)| *until > now);
        match st
            .allowances
            .iter()
            .position(|(s, f, _)| s == session && f == fingerprint)
        {
            Some(i) => {
                st.allowances.remove(i);
                true
            }
            None => false,
        }
    }

    // ------------------------------------------------------------ the cards

    /// The Airlock's actions, newest first (`airlock.list`).
    pub fn airlock_list(&self, filter: AirlockFilter) -> Result<Vec<AirlockAction>> {
        self.airlock_load();
        self.airlock_expire();
        let mut list: Vec<AirlockAction> = self
            .inner
            .airlock
            .lock()
            .actions
            .values()
            .filter(|a| {
                filter
                    .session_id
                    .as_ref()
                    .is_none_or(|s| &a.session_id == s)
            })
            .filter(|a| filter.leader_id.as_ref().is_none_or(|l| &a.leader_id == l))
            .filter(|a| filter.status.is_none_or(|st| a.status == st))
            .cloned()
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.staged_at));
        Ok(list)
    }

    /// One action (`airlock.get`).
    pub fn airlock_get(&self, id: &str) -> Result<AirlockAction> {
        self.airlock_load();
        self.airlock_expire();
        self.inner
            .airlock
            .lock()
            .actions
            .get(id)
            .cloned()
            .ok_or_else(|| not_found(id))
    }

    /// Run a staged action the user confirmed (`airlock.confirm`). The
    /// fingerprint is the one the user saw; a change since makes it stale.
    pub async fn airlock_confirm(&self, id: &str, fingerprint: &str) -> Result<AirlockAction> {
        let mut a = self.airlock_get(id)?;
        if !runnable(&a) {
            return Err(WorkError::new(
                "not_runnable",
                "Aura does not run this kind of command; decline it, or run it yourself",
            )
            .into());
        }
        match a.status {
            AirlockStatus::Staged => {}
            AirlockStatus::Expired => {
                return Err(
                    WorkError::new("expired", "this action expired; ask the agent again").into(),
                )
            }
            AirlockStatus::Stale => {
                return Err(WorkError::new(
                    "stale",
                    "this action changed since it was staged; re-stage it",
                )
                .into())
            }
            _ => {
                return Err(WorkError::new("not_staged", "this action is no longer waiting").into())
            }
        }
        // What runs is resolved again now; it must be what the user saw.
        let fresh = match a.kind {
            AirlockKind::McpWrite => match &a.payload {
                AirlockPayload::McpWrite {
                    server,
                    tool,
                    arguments,
                } => Ok(resolve::mcp(server, tool, arguments)),
                _ => Err(anyhow!("not an MCP action")),
            },
            _ => match self.get_session(&a.session_id) {
                Ok(s) => {
                    let ctx = ResolveContext {
                        prs: s.prs.clone(),
                        root: self.session_root(&s).await,
                        marker: a.source == AirlockSource::OutputMarker,
                    };
                    resolve::resolve(&a.argv, Path::new(&a.cwd), &ctx).await
                }
                Err(e) => Err(e),
            },
        };
        let changed = match &fresh {
            Ok(r) => r.fingerprint != a.fingerprint,
            Err(_) => true,
        };
        if fingerprint != a.fingerprint || changed {
            a.status = AirlockStatus::Stale;
            self.airlock_save(&a);
            return Err(WorkError::new(
                "stale",
                "this action changed since it was staged; re-stage it",
            )
            .into());
        }
        // Claimed under the lock: a second confirm finds it running.
        {
            let mut st = self.inner.airlock.lock();
            match st.actions.get_mut(id) {
                Some(cur) if cur.status == AirlockStatus::Staged => {
                    cur.status = AirlockStatus::Running;
                }
                _ => {
                    return Err(
                        WorkError::new("not_staged", "this action is no longer waiting").into(),
                    )
                }
            }
        }
        a.status = AirlockStatus::Running;
        a.decided_at = Some(crate::now());
        self.airlock_save(&a);
        let resolved = fresh?;
        let me = self.clone();
        let running = a.clone();
        tokio::spawn(async move {
            me.airlock_run(running, resolved, true).await;
        });
        Ok(a)
    }

    /// Run a confirmed action and keep its receipt; tell the agent when `tell`.
    async fn airlock_run(&self, mut a: AirlockAction, r: Resolved, tell: bool) -> AirlockAction {
        let confirmed_at = a.decided_at.unwrap_or_else(crate::now);
        let started = std::time::Instant::now();
        let receipt = if a.kind == AirlockKind::McpWrite {
            self.inner.airlock.lock().allowances.push((
                a.session_id.clone(),
                a.fingerprint.clone(),
                crate::now() + ChronoDuration::minutes(MCP_ALLOWANCE_MINUTES),
            ));
            AirlockReceipt {
                exit_code: Some(0),
                stdout_tail: "Approved; the agent may make this call once.".into(),
                stderr_tail: String::new(),
                url: None,
                remote_sha: None,
                confirmed_at,
                finished_at: crate::now(),
                duration_ms: 0,
            }
        } else {
            let timeout = std::time::Duration::from_secs(
                self.setting_u64(al::RUN_TIMEOUT_S_KEY, al::RUN_TIMEOUT_S_DEFAULT),
            );
            let out = run_exec(&r.exec, timeout).await;
            let (code, stdout, stderr) = match out {
                Ok(o) => (o.code, o.stdout, o.stderr),
                Err(e) => (None, String::new(), format!("{e:#}")),
            };
            // What the remote has now, read from the pinned URL.
            let remote_sha = match (&r.exec, &a.payload, code) {
                (resolve::Exec::Push { url, .. }, AirlockPayload::Push { refs, .. }, Some(0)) => {
                    match refs.first() {
                        Some(p) => match al::git::Shadow::empty().await {
                            Ok(sh) => sh
                                .network(
                                    &["ls-remote".into(), url.clone(), p.remote_ref.clone()],
                                    al::git::TIMEOUT,
                                )
                                .await
                                .ok()
                                .filter(|o| o.ok())
                                .and_then(|o| o.stdout.split_whitespace().next().map(String::from)),
                            Err(_) => None,
                        },
                        None => None,
                    }
                }
                _ => None,
            };
            AirlockReceipt {
                exit_code: code,
                url: find_url(&stdout).or_else(|| find_url(&stderr)),
                // Output may carry what a remote or gh echoed: never kept whole.
                stdout_tail: al::redact(&tail(&stdout)),
                stderr_tail: al::redact(&tail(&stderr)),
                remote_sha,
                confirmed_at,
                finished_at: crate::now(),
                duration_ms: started.elapsed().as_millis() as u64,
            }
        };
        a.status = if receipt.exit_code == Some(0) {
            AirlockStatus::Done
        } else {
            AirlockStatus::Failed
        };
        a.receipt = Some(receipt);
        self.airlock_save(&a);
        if tell {
            self.queue_note(
                &a.session_id,
                orchestrator::Note {
                    text: al::receipt_message(&a),
                    about: None,
                },
            );
        }
        a
    }

    /// Decline a staged action (`airlock.decline`); the agent is told.
    pub async fn airlock_decline(&self, id: &str, note: Option<String>) -> Result<AirlockAction> {
        let mut a = self.airlock_get(id)?;
        {
            let mut st = self.inner.airlock.lock();
            match st.actions.get_mut(id) {
                Some(cur) if cur.status == AirlockStatus::Staged => {
                    cur.status = AirlockStatus::Declined;
                }
                _ => {
                    return Err(
                        WorkError::new("not_staged", "this action is no longer waiting").into(),
                    )
                }
            }
        }
        a.status = AirlockStatus::Declined;
        a.decided_at = Some(crate::now());
        a.decline_note = note.filter(|n| !n.trim().is_empty());
        self.airlock_save(&a);
        self.queue_note(
            &a.session_id,
            orchestrator::Note {
                text: al::decline_message(&a.summary, a.decline_note.as_deref()),
                about: None,
            },
        );
        Ok(a)
    }

    /// Stage a stale action again from its command (`airlock.restage`).
    pub async fn airlock_restage(&self, id: &str) -> Result<AirlockAction> {
        let a = self.airlock_get(id)?;
        if a.status != AirlockStatus::Stale {
            return Err(WorkError::new("not_stale", "only a stale action can be re-staged").into());
        }
        let tool = match &a.payload {
            AirlockPayload::McpWrite {
                server,
                tool,
                arguments,
            } => Some(crate::airlock::AirlockStageTool {
                server: server.clone(),
                name: tool.clone(),
                arguments: arguments.clone(),
            }),
            _ => None,
        };
        let res = self
            .airlock_stage(AirlockStageRequest {
                session_id: a.session_id.clone(),
                cwd: a.cwd.clone(),
                argv: a.argv.clone(),
                source: a.source,
                tool,
            })
            .await?;
        match res.id {
            Some(new) => self.airlock_get(&new),
            None => Err(WorkError::new(
                "not_gated",
                "the Airlock is off here now; the agent may run it itself",
            )
            .into()),
        }
    }

    // ------------------------------------------------------ the agent's side

    /// A completed item of a session (live, not replayed): stages from an
    /// `AURA-AIRLOCK-STAGE` line in a command's output. Changes nothing on
    /// the session; called under the event lock, so it must not block.
    pub(super) fn airlock_on_item_completed(&self, session_id: &str, item: &Item) {
        if item.kind != ItemKind::CommandExec {
            return;
        }
        let output = item
            .data
            .get("output")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut reqs = al::markers_in(output);
        reqs.extend(al::markers_in(&item.text));
        for mut req in reqs {
            // Whatever the line claims, it is this session's.
            req.session_id = session_id.to_string();
            req.source = AirlockSource::OutputMarker;
            let me = self.clone();
            tokio::spawn(async move {
                if let Err(e) = me.airlock_stage(req).await {
                    tracing::warn!("could not stage from a command's output: {e:#}");
                }
            });
        }
    }

    /// A provider asks to run a gated command or GitHub MCP write: stage it
    /// and decline the approval with the agent message, before the approval
    /// shows. True when the event is taken.
    pub(super) fn airlock_intercepts(&self, session_id: &str, ev: &Event) -> bool {
        let Event::ApprovalRequested { approval, .. } = ev else {
            return false;
        };
        if self.inner.airlock.lock().passed.remove(&approval.id) {
            return false;
        }
        let Some(req) = self.gated_approval(session_id, approval) else {
            return false;
        };
        let me = self.clone();
        let original = approval.clone();
        let sid = session_id.to_string();
        tokio::spawn(async move {
            let message = match me.airlock_stage(req).await {
                Ok(r) if r.status != AirlockStageStatus::NotGated => r.message,
                // Off here after all: the user decides on the approval as usual.
                Ok(_) => None,
                Err(e) => Some(format!("{e:#} Do not run it.")),
            };
            let Some(message) = message else {
                me.inner.airlock.lock().passed.insert(original.id.clone());
                me.handle_event(
                    Event::ApprovalRequested {
                        session_id: sid,
                        approval: original,
                    },
                    None,
                );
                return;
            };
            let driver = me
                .inner
                .runtimes
                .lock()
                .get(&sid)
                .and_then(|r| r.driver.clone());
            let Some(driver) = driver else { return };
            let decision = ApprovalDecision {
                option: ApprovalOption::Decline,
                updated_input: None,
                message: Some(message.clone()),
            };
            if let Err(e) = driver.respond_approval(&original.id, decision).await {
                tracing::warn!("could not decline a staged approval: {e:#}");
            }
            // Codex and ACP answer a declined approval without its text: the
            // agent only learns "denied". Tell it what happened when it is free.
            me.queue_note(
                &sid,
                orchestrator::Note {
                    text: format!("{}{message}", crate::prompts::aura_header("Airlock")),
                    about: None,
                },
            );
        });
        true
    }

    /// The approval's command or MCP tool, as a stage request, when gated.
    fn gated_approval(&self, session_id: &str, approval: &Approval) -> Option<AirlockStageRequest> {
        let s = self.get_session(session_id).ok()?;
        let root = s
            .worktree
            .as_ref()
            .map(|w| w.repo_root.clone())
            .unwrap_or_else(|| s.cwd.clone());
        if !self.airlock_policy(Some(&root)).0 {
            return None;
        }
        let source = match s.provider {
            ProviderKind::Codex => AirlockSource::CodexApproval,
            ProviderKind::Claude => AirlockSource::ClaudeHook,
            _ => AirlockSource::AcpPermission,
        };
        let p = &approval.payload;
        let cwd = p
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or(&s.cwd)
            .to_string();
        if let Some(command) = p.get("command") {
            let text = match command {
                Value::String(c) => c.clone(),
                Value::Array(parts) => parts
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|w| {
                        if w.contains(' ') {
                            format!("'{w}'")
                        } else {
                            w.to_string()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" "),
                _ => return None,
            };
            let argv = al::parse::split_shell(&text)
                .into_iter()
                .find(|a| al::parse::gated(a).is_some())?;
            return Some(AirlockStageRequest {
                session_id: session_id.into(),
                cwd,
                argv,
                source,
                tool: None,
            });
        }
        let name = p.get("tool_name").and_then(Value::as_str)?;
        let (server, tool) = al::parse::mcp_tool_of(name)?;
        al::parse::gated_mcp(&server, &tool).then(|| AirlockStageRequest {
            session_id: session_id.into(),
            cwd,
            argv: vec![],
            source,
            tool: Some(crate::airlock::AirlockStageTool {
                server,
                name: tool,
                arguments: p.get("input").cloned().unwrap_or(Value::Null),
            }),
        })
    }

    /// The Airlock's env and hook for an agent about to start, when the
    /// Airlock is on and `aura` is known.
    pub(super) fn agent_airlock(&self, s: &Session) -> Result<Option<AgentAirlock>> {
        if self.get_setting(al::MODE_KEY).ok().flatten().as_deref() == Some("off") {
            return Ok(None);
        }
        let required = self.inner.airlock.lock().required;
        let unprotected = || {
            self.get_setting(al::ALLOW_UNPROTECTED_KEY)
                .ok()
                .flatten()
                .as_deref()
                == Some("true")
        };
        // Fails closed: an agent the Airlock should cover and cannot does not
        // start, unless the user said it may (Settings → Airlock).
        let refuse = |why: String| -> Result<Option<AgentAirlock>> {
            if !required || unprotected() {
                tracing::warn!("starting {} without the Airlock: {why}", s.id);
                return Ok(None);
            }
            Err(WorkError::new(
                "airlock_unavailable",
                format!(
                    "Aura's airlock could not be set up for this agent ({why}), so it was not started. \
                     Fix it, turn the Airlock off, or allow agents without it in Settings → Airlock."
                ),
            )
            .into())
        };
        let Some((aura, data_dir)) = self.aura_cli() else {
            return refuse("the `aura` program was not found next to aurad".into());
        };
        let bin = data_dir.join("airlock").join("bin");
        if let Err(e) = install_bin(&bin, &aura).and_then(|()| verify_bin(&bin, &aura)) {
            return refuse(format!("the shims in {}: {e:#}", bin.display()));
        }
        let sep = if cfg!(windows) { ";" } else { ":" };
        let path = std::env::var("PATH").unwrap_or_default();
        let daemon_env: Vec<(String, String)> = std::env::vars().collect();
        let mut env = vec![
            ("PATH".to_string(), format!("{}{sep}{path}", bin.display())),
            ("AURA_DATA_DIR".to_string(), data_dir.display().to_string()),
            ("AURA_AIRLOCK".to_string(), "1".to_string()),
            ("AURA_SESSION_ID".to_string(), s.id.clone()),
        ];
        env.extend(al::git_config_env(&self.airlock_hosts(), &daemon_env));
        // Credentials by name, from the daemon's and the login environment:
        // never in an agent's (the agent CLIs' own sign-in keys excepted).
        let denied = |k: &str| {
            (al::TOKEN_VARS.contains(&k) || al::is_credential_var(k))
                && !al::AGENT_KEEPS.contains(&k)
        };
        let mut remove: Vec<String> = al::TOKEN_VARS.iter().map(|v| v.to_string()).collect();
        for k in daemon_env
            .iter()
            .map(|(k, _)| k)
            .chain(crate::which::login_env().iter().map(|(k, _)| k))
        {
            if denied(k) && !remove.contains(k) {
                remove.push(k.clone());
            }
        }
        let shell_env = crate::which::login_env()
            .iter()
            .filter(|(k, _)| {
                !env.iter().any(|(e, _)| e == k) && !k.starts_with("GIT_CONFIG_") && !denied(k)
            })
            .cloned()
            .collect();
        Ok(Some(AgentAirlock {
            env,
            shell_env,
            remove,
            hook: format!("{} airlock hook", shell_quote(&aura.display().to_string())),
        }))
    }

    /// The daemon runs agents only with the Airlock (when it is on): set by
    /// aurad. A manager without it (embedded, tests) starts them without.
    pub fn require_airlock(&self) {
        self.inner.airlock.lock().required = true;
    }

    fn has_conflict_collision(&self, session_id: &str) -> bool {
        self.collision_list(None, Some(session_id))
            .map(|c| {
                c.iter()
                    .any(|c| c.worst == crate::collisions::CollisionSeverity::Conflict)
            })
            .unwrap_or(false)
    }

    /// Expire staged actions; the B2 tick calls it.
    pub(super) fn airlock_tick(&self) {
        if self.inner.airlock.lock().loaded {
            self.airlock_expire();
        }
    }
}

/// Whether Aura runs this action on confirm (not an unmodelled command).
fn runnable(a: &AirlockAction) -> bool {
    !matches!(&a.payload, AirlockPayload::IssueWrite { fields, .. } if fields["runnable"] == false)
}

fn staged(a: &AirlockAction) -> AirlockStageResult {
    let message = if runnable(a) {
        al::staged_message(&a.id, &a.summary)
    } else {
        al::manual_message(&a.id, &a.summary)
    };
    AirlockStageResult {
        status: AirlockStageStatus::Staged,
        id: Some(a.id.clone()),
        message: Some(message),
        ok: None,
    }
}

fn not_found(id: &str) -> anyhow::Error {
    WorkError::new("not_found", format!("no airlock action {id}")).into()
}

/// Write the shims and link the remote helper into `bin`.
fn install_bin(bin: &Path, aura: &Path) -> Result<()> {
    // The folder itself, never a link to somewhere else.
    if std::fs::symlink_metadata(bin).is_ok_and(|m| !m.is_dir()) {
        std::fs::remove_file(bin)?;
    }
    std::fs::create_dir_all(bin)?;
    let quoted = shell_quote(&aura.display().to_string());
    for (name, body) in al::SHIMS {
        let path = bin.join(name);
        let body = body.replace("AURA", &quoted);
        let current = std::fs::symlink_metadata(&path)
            .ok()
            .filter(|m| m.is_file())
            .and_then(|_| std::fs::read_to_string(&path).ok());
        // An existing shim with the right content gets its mode back too.
        #[cfg(unix)]
        if current.as_deref() == Some(body.as_str()) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
        }
        if current.as_deref() != Some(body.as_str()) {
            replace_atomically(bin, &path, |tmp| {
                std::fs::write(tmp, &body)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(tmp, std::fs::Permissions::from_mode(0o755))?;
                }
                Ok(())
            })?;
        }
    }
    #[cfg(unix)]
    {
        let helper = bin.join(al::REMOTE_HELPER);
        if std::fs::read_link(&helper).ok().as_deref() != Some(aura) {
            replace_atomically(bin, &helper, |tmp| {
                std::os::unix::fs::symlink(aura, tmp)?;
                Ok(())
            })?;
        }
    }
    // Windows: `aura.exe` under the helper's and the shims' names.
    #[cfg(windows)]
    {
        for old in al::OLD_SHIMS {
            let _ = std::fs::remove_file(bin.join(old));
        }
        for name in al::EXE_SHIMS.iter().chain([&al::REMOTE_HELPER]) {
            // A copy Windows keeps locked (a git using it) is checked below.
            let _ = link_or_copy(aura, &bin.join(name));
        }
    }
    Ok(())
}

/// Make `target` by writing a new entry next to it and renaming it over
/// the old one: the old entry is replaced, a link there is not followed.
fn replace_atomically(
    bin: &Path,
    target: &Path,
    make: impl FnOnce(&Path) -> Result<()>,
) -> Result<()> {
    let tmp = bin.join(format!(".tmp-{}", crate::new_id()));
    let made = make(&tmp).and_then(|()| Ok(std::fs::rename(&tmp, target)?));
    if made.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    made
}

/// The shims and helper in `bin` are Aura's: the shim scripts as written,
/// the helper (and on Windows the exe shims) `aura` itself.
fn verify_bin(bin: &Path, aura: &Path) -> Result<()> {
    let quoted = shell_quote(&aura.display().to_string());
    for (name, body) in al::SHIMS {
        let path = bin.join(name);
        let meta = std::fs::symlink_metadata(&path)?;
        if !meta.is_file() || std::fs::read_to_string(&path)? != body.replace("AURA", &quoted) {
            bail!("{} is not Aura's shim", path.display());
        }
        #[cfg(unix)]
        if !executable(&path) {
            bail!("{} is not executable by this user", path.display());
        }
    }
    #[cfg(unix)]
    {
        let helper = bin.join(al::REMOTE_HELPER);
        if std::fs::read_link(&helper)? != aura {
            bail!("{} is not Aura's helper", helper.display());
        }
        if !executable(aura) {
            bail!("{} is not executable by this user", aura.display());
        }
    }
    // Windows: each is `aura.exe` itself, by its content.
    #[cfg(windows)]
    {
        let want = file_hash(aura)?;
        for name in al::EXE_SHIMS.iter().chain([&al::REMOTE_HELPER]) {
            let path = bin.join(name);
            let meta = std::fs::symlink_metadata(&path)?;
            if !meta.is_file() || file_hash(&path)? != want {
                bail!("{name} is not Aura's");
            }
        }
    }
    Ok(())
}

/// Whether this user may run `path` (`access(X_OK)`).
#[cfg(unix)]
fn executable(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path; access() only reads it.
    unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 }
}

/// sha256 of a file, remembered by its path, size and time.
#[cfg(windows)]
fn file_hash(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    type Key = (std::path::PathBuf, u64, Option<std::time::SystemTime>);
    static SEEN: std::sync::OnceLock<parking_lot::Mutex<HashMap<Key, String>>> =
        std::sync::OnceLock::new();
    let meta = std::fs::metadata(path)?;
    let key = (path.to_path_buf(), meta.len(), meta.modified().ok());
    if let Some(h) = SEEN.get_or_init(Default::default).lock().get(&key) {
        return Ok(h.clone());
    }
    let mut hasher = Sha256::new();
    std::io::copy(&mut std::fs::File::open(path)?, &mut hasher)?;
    let h: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    SEEN.get_or_init(Default::default)
        .lock()
        .insert(key, h.clone());
    Ok(h)
}

/// A hard link of `from` at `to` (a copy across volumes), replacing what
/// was there unless it already is the same file's size and time.
#[cfg(windows)]
fn link_or_copy(from: &Path, to: &Path) -> Result<()> {
    let same = |a: &std::fs::Metadata, b: &std::fs::Metadata| {
        a.len() == b.len() && a.modified().ok() == b.modified().ok()
    };
    if let (Ok(a), Ok(b)) = (std::fs::metadata(from), std::fs::metadata(to)) {
        if same(&a, &b) {
            return Ok(());
        }
    }
    let _ = std::fs::remove_file(to);
    if std::fs::hard_link(from, to).is_err() {
        std::fs::copy(from, to)?;
    }
    Ok(())
}

fn shell_quote(s: &str) -> String {
    if cfg!(windows) {
        format!("\"{s}\"")
    } else if s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "/._-".contains(c))
    {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', r"'\''"))
    }
}

/// Run what a confirmed action resolved to, with the trusted tools only.
async fn run_exec(exec: &resolve::Exec, timeout: std::time::Duration) -> Result<al::git::Out> {
    match exec {
        resolve::Exec::Push {
            repo,
            args,
            upstream,
            ..
        } => {
            let shadow = al::git::Shadow::of(repo).await?;
            let out = shadow.network(args, timeout).await?;
            // `--set-upstream`, as git would have recorded it.
            if out.ok() {
                for u in upstream {
                    for (key, value) in [("remote", &u.remote), ("merge", &u.merge)] {
                        let key = format!("branch.{}.{key}", u.branch);
                        if let Err(e) = al::git::text(repo, &["config", &key, value]).await {
                            tracing::warn!("could not set {key} after a confirmed push: {e:#}");
                        }
                    }
                }
            }
            Ok(out)
        }
        resolve::Exec::Gh { args, input } => {
            let mut args = args.clone();
            // The `--input` body as it was staged, from a file of Aura's.
            let _keep = match input {
                Some(text) => {
                    let shadow = al::git::Shadow::empty().await?;
                    let file = shadow.path().join("input");
                    let mut opts = std::fs::OpenOptions::new();
                    opts.write(true).create_new(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        opts.mode(0o600);
                    }
                    std::io::Write::write_all(&mut opts.open(&file)?, text.as_bytes())?;
                    args.push(format!("--input={}", file.display()));
                    Some(shadow)
                }
                None => None,
            };
            al::git::gh(&args, timeout).await
        }
        resolve::Exec::Allow | resolve::Exec::Manual => bail!("nothing Aura runs"),
    }
}

/// The last 4 KB of `s`, on a character boundary.
fn tail(s: &str) -> String {
    if s.len() <= TAIL {
        return s.to_string();
    }
    let mut start = s.len() - TAIL;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

/// The first GitHub pull request, issue, comment or commit URL in `s`.
fn find_url(s: &str) -> Option<String> {
    let re =
        regex::Regex::new(r"https://[^\s/]+/[^\s/]+/[^\s/]+/(pull|issues|commit|releases)/[^\s)]+")
            .ok()?;
    re.find(s)
        .map(|m| m.as_str().trim_end_matches(['.', ',']).to_string())
}
