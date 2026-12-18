//! Refresh remote-tracking refs and compare a session to its starting branch.

use crate::{git, git_allow, ops};
use anyhow::{bail, Context, Result};
use aura_core::WorktreeOpts;
use serde::Serialize;
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use ts_rs::TS;

const FETCH_TIMEOUT: Duration = Duration::from_secs(8);
/// After a failed fetch (offline, say), creating a worktree does not try
/// again for this long, so it does not wait out the timeout each time.
const FAILED_COOLDOWN: Duration = Duration::from_secs(60);
/// The background fetch for the behind chip runs at most this often per
/// repository.
const BACKGROUND_INTERVAL: Duration = Duration::from_secs(600);

/// Why a fetch is wanted, which decides when an earlier one is enough.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchReason {
    /// A worktree is being created, or the Inspector opened: fetch unless
    /// the last fetch failed within [`FAILED_COOLDOWN`].
    Fresh,
    /// The behind chip's background refresh: at most every
    /// [`BACKGROUND_INTERVAL`].
    Background,
    /// The user asked (Update): always fetch.
    Now,
}

#[derive(Default)]
struct FetchState {
    /// When the last fetch finished, and its error if it failed.
    last: Option<(Instant, Option<String>)>,
}

type FetchGate = Arc<tokio::sync::Mutex<FetchState>>;
static RECENT_FETCHES: LazyLock<parking_lot::Mutex<HashMap<(String, String), FetchGate>>> =
    LazyLock::new(Default::default);

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct BaseStatus {
    pub upstream: String,
    pub behind: u32,
    /// Commits on the session's branch that the base does not have. With
    /// `behind` too the two diverged and Update cannot fast-forward.
    pub ahead: u32,
}

fn head_branch(cwd: &str) -> Option<String> {
    git(cwd, &["symbolic-ref", "--quiet", "HEAD"])
        .ok()
        .map(|s| s.trim().to_owned())
}

fn symbolic_ref(cwd: &str, name: &str) -> Option<String> {
    git(
        cwd,
        &[
            "rev-parse",
            "--symbolic-full-name",
            "--verify",
            "--end-of-options",
            name,
        ],
    )
    .ok()
    .map(|s| s.trim().to_owned())
    .filter(|s| !s.is_empty())
}

fn branch_setting(cwd: &str, branch: &str, key: &str) -> Option<String> {
    let branch = branch.strip_prefix("refs/heads/")?;
    git(cwd, &["config", "--get", &format!("branch.{branch}.{key}")])
        .ok()
        .map(|s| s.trim_end().to_owned())
}

pub(crate) fn upstream(cwd: &str, branch: &str) -> Option<String> {
    let name = branch.strip_prefix("refs/heads/")?;
    let upstream = symbolic_ref(cwd, &format!("{name}@{{upstream}}"))?;
    upstream.starts_with("refs/remotes/").then_some(upstream)
}

/// Resolve the creation point and the base to monitor. Explicit refs always
/// supply the exact creation point, even when they have an upstream.
pub(crate) fn creation_base(cwd: &str, explicit: Option<&str>) -> Result<(String, String)> {
    let base = explicit.unwrap_or("HEAD");
    let source = if base == "HEAD" {
        head_branch(cwd)
    } else {
        symbolic_ref(cwd, base)
    };
    let tracking = source.as_deref().and_then(|r| upstream(cwd, r));
    let local = commit_id(cwd, base)?;
    let commit = if explicit.is_none() {
        tracking
            .as_deref()
            .and_then(|reference| commit_id(cwd, reference).ok())
            .filter(|tip| git(cwd, &["merge-base", "--is-ancestor", &local, tip]).is_ok())
            .unwrap_or(local)
    } else {
        local
    };
    let monitor = tracking.or(source).unwrap_or_else(|| commit.clone());
    Ok((commit, monitor))
}

fn commit_id(cwd: &str, reference: &str) -> Result<String> {
    Ok(git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
    )?
    .trim()
    .to_owned())
}

pub(crate) fn remotes(cwd: &str) -> Result<Vec<String>> {
    Ok(git(cwd, &["remote"])?.lines().map(str::to_owned).collect())
}

pub(crate) fn ref_remote<'a>(reference: &str, remotes: &'a [String]) -> Option<&'a str> {
    let reference = reference.strip_prefix("refs/remotes/")?;
    remotes
        .iter()
        .filter(|name| {
            reference
                .strip_prefix(name.as_str())
                .is_some_and(|tail| tail.starts_with('/'))
        })
        .max_by_key(|name| name.len())
        .map(String::as_str)
}

pub(crate) async fn refresh(cwd: &str, worktree: Option<&WorktreeOpts>) -> Result<()> {
    let cwd = cwd.to_owned();
    let worktree = worktree.cloned();
    let target =
        tokio::task::spawn_blocking(move || refresh_target(&cwd, worktree.as_ref())).await??;
    if let Some((root, common, remote)) = target {
        fetch_recent(&root, common, &remote, FetchReason::Fresh).await?;
    }
    Ok(())
}

fn refresh_target(
    cwd: &str,
    worktree: Option<&WorktreeOpts>,
) -> Result<Option<(String, String, String)>> {
    let Some(root) = ops::repo_root(cwd)? else {
        return Ok(None);
    };
    let base = worktree.and_then(|wt| {
        if crate::branch_exists(cwd, &wt.branch) {
            Some(format!("refs/heads/{}", wt.branch))
        } else {
            wt.base.clone()
        }
    });
    let base = base.as_deref();
    let source = base
        .filter(|b| *b != "HEAD")
        .and_then(|b| symbolic_ref(cwd, b));
    let branch = if base.is_none() || base == Some("HEAD") {
        head_branch(cwd)
    } else {
        source.clone()
    };
    let remotes = remotes(cwd)?;
    let configured = branch
        .as_deref()
        .and_then(|b| branch_setting(cwd, b, "remote"));
    let remote = match configured.as_deref() {
        Some(".") => None,
        Some(name) => Some(name),
        None => source
            .as_deref()
            .and_then(|r| ref_remote(r, &remotes))
            .or_else(|| {
                remotes
                    .iter()
                    .find(|r| r.as_str() == "origin")
                    .map(String::as_str)
            })
            .or_else(|| (remotes.len() == 1).then(|| remotes[0].as_str())),
    };
    let Some(remote) = remote else {
        return Ok(None);
    };
    fetch_target(&root, remote).map(Some)
}

fn fetch_target(cwd: &str, remote: &str) -> Result<(String, String, String)> {
    let common = git(cwd, &["rev-parse", "--git-common-dir"])?;
    let common = crate::canonical(&Path::new(cwd).join(common.trim_end_matches(['\r', '\n'])));
    Ok((cwd.to_owned(), common, remote.to_owned()))
}

/// Fetch `remote` of the repository whose common dir is `common`, one fetch
/// at a time per remote. A caller that waited for a fetch already running
/// takes its result rather than fetching again.
async fn fetch_recent(cwd: &str, common: String, remote: &str, why: FetchReason) -> Result<()> {
    let gate = {
        let mut recent = RECENT_FETCHES.lock();
        recent.retain(|_, gate| {
            Arc::strong_count(gate) > 1
                || gate.try_lock().is_ok_and(|state| {
                    state
                        .last
                        .as_ref()
                        .is_some_and(|(at, _)| at.elapsed() < BACKGROUND_INTERVAL)
                })
        });
        recent
            .entry((common, remote.to_owned()))
            .or_default()
            .clone()
    };
    let asked = Instant::now();
    let mut state = gate.lock().await;
    if let Some((at, error)) = &state.last {
        let finished_meanwhile = *at >= asked;
        let skip = finished_meanwhile
            || match why {
                FetchReason::Fresh => error.is_some() && at.elapsed() < FAILED_COOLDOWN,
                FetchReason::Background => {
                    at.elapsed() < BACKGROUND_INTERVAL
                        || (error.is_some() && at.elapsed() < FAILED_COOLDOWN)
                }
                FetchReason::Now => false,
            };
        if skip {
            return match error {
                Some(e) if finished_meanwhile => bail!("{e}"),
                _ => Ok(()),
            };
        }
    }
    let result = fetch(cwd, remote).await;
    state.last = Some((
        Instant::now(),
        result.as_ref().err().map(|e| format!("{e:#}")),
    ));
    result
}

async fn fetch(cwd: &str, remote: &str) -> Result<()> {
    // Limit config refspecs to remote-tracking refs. Mirror or custom refspecs
    // targeting local branches or tags must never move those refs on startup.
    let dir = cwd.to_owned();
    let key = format!("remote.{remote}.fetch");
    let specs =
        tokio::task::spawn_blocking(move || git_allow(&dir, &["config", "--get-all", &key], &[1]))
            .await??;
    let specs: Vec<&str> = specs
        .lines()
        .filter(|s| {
            s.starts_with('^')
                || s.split_once(':')
                    .is_some_and(|(_, dst)| dst.starts_with("refs/remotes/"))
        })
        .collect();
    let mut command = tokio::process::Command::new("git");
    command
        .args([
            "-C",
            cwd,
            "-c",
            "credential.interactive=false",
            "-c",
            "fetch.pruneTags=false",
            "fetch",
            "--quiet",
            "--no-prune",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            "--",
            remote,
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if specs.iter().all(|s| s.starts_with('^')) {
        command.arg("HEAD");
    }
    command.args(specs);
    let (mut child, group) =
        aura_core::process::spawn_job(&mut command).context("start git fetch")?;
    let outcome = tokio::time::timeout(FETCH_TIMEOUT, child.wait()).await;
    drop(group);
    match outcome {
        Ok(status) => {
            if !status?.success() {
                bail!("Fetch from {remote} failed. Check the remote and your credentials.");
            }
        }
        Err(_) => {
            let _ = child.kill().await;
            bail!(
                "Fetch from {remote} timed out after {} seconds",
                FETCH_TIMEOUT.as_secs()
            );
        }
    }
    Ok(())
}

fn session_base(cwd: &str, worktree: Option<&aura_core::WorktreeInfo>) -> Option<String> {
    match worktree {
        Some(wt) => {
            if head_branch(cwd).as_deref()? != format!("refs/heads/{}", wt.branch) {
                return None;
            }
            match wt.base_ref.as_deref() {
                Some(base) if base.starts_with("refs/remotes/") => Some(base.to_owned()),
                // Older sessions did not persist the starting branch name.
                Some("HEAD") => {
                    crate::cleanup::default_base_ref(cwd).filter(|r| r.starts_with("refs/remotes/"))
                }
                Some(base) => upstream(cwd, base),
                None => None,
            }
        }
        None => upstream(cwd, &head_branch(cwd)?),
    }
}

pub fn status(cwd: &str, worktree: Option<&aura_core::WorktreeInfo>) -> Result<Option<BaseStatus>> {
    let Some(base) = session_base(cwd, worktree) else {
        return Ok(None);
    };
    if symbolic_ref(cwd, &base).is_none() {
        return Ok(None);
    }
    let (ahead, behind) = ahead_behind(cwd, &base)?;
    Ok(Some(BaseStatus {
        upstream: base.trim_start_matches("refs/remotes/").to_owned(),
        behind,
        ahead,
    }))
}

pub async fn fetch_session_base(
    cwd: &str,
    worktree: Option<&aura_core::WorktreeInfo>,
    why: FetchReason,
) -> Result<()> {
    let cwd = cwd.to_owned();
    let worktree = worktree.cloned();
    let (root, common, remote) = tokio::task::spawn_blocking(move || {
        let base = session_base(&cwd, worktree.as_ref())
            .context("This session has no remote-tracking base")?;
        let remotes = remotes(&cwd)?;
        let remote =
            ref_remote(&base, &remotes).context("The base remote is no longer configured")?;
        fetch_target(&cwd, remote)
    })
    .await??;
    fetch_recent(&root, common, &remote, why).await
}

/// Commits HEAD has that `base` lacks, and the other way round.
fn ahead_behind(cwd: &str, base: &str) -> Result<(u32, u32)> {
    let counts = git(
        cwd,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("HEAD...{base}"),
            "--",
        ],
    )?;
    let (ahead, behind) = counts
        .trim()
        .split_once('\t')
        .context("Unexpected git commit counts")?;
    Ok((ahead.trim().parse()?, behind.trim().parse()?))
}

pub fn fast_forward(cwd: &str, worktree: Option<&aura_core::WorktreeInfo>) -> Result<()> {
    let base = session_base(cwd, worktree).context("This session has no remote-tracking base")?;
    let (ahead, behind) = ahead_behind(cwd, &base)?;
    if behind == 0 {
        return Ok(());
    }
    if ahead != 0 {
        bail!(
            "Your branch and {} have diverged. Git cannot fast-forward this branch.",
            crate::cleanup::base_label(&base)
        );
    }
    if ops::worktree_operation_in_progress(cwd)? {
        bail!("Finish the Git operation in progress before updating.");
    }
    if !ops::worktree_changes(cwd)?.is_empty() {
        bail!("Commit or stash your changes, including untracked files, before updating.");
    }
    git(
        cwd,
        &[
            "merge",
            "--ff-only",
            "--no-autostash",
            "--no-overwrite-ignore",
            "--",
            &base,
        ],
    )?;
    Ok(())
}
