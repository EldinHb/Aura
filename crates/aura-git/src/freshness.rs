//! Refresh remote-tracking refs and compare a session to its starting branch.

use crate::{git, git_allow, ops};
use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::{process::Stdio, time::Duration};
use ts_rs::TS;

const FETCH_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct BaseStatus {
    pub upstream: String,
    pub behind: u32,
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

fn upstream(cwd: &str, branch: &str) -> Option<String> {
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
    let start = if explicit.is_none() {
        tracking.as_deref().unwrap_or(base)
    } else {
        base
    };
    let commit = git(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{start}^{{commit}}"),
        ],
    )?;
    let commit = commit.trim().to_owned();
    let monitor = tracking.or(source).unwrap_or_else(|| commit.clone());
    Ok((commit, monitor))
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

pub(crate) async fn refresh(cwd: &str, base: Option<&str>) -> Result<()> {
    if ops::repo_root(cwd)?.is_none() {
        return Ok(());
    }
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
    if let Some(remote) = remote {
        fetch(cwd, remote).await?;
    }
    Ok(())
}

async fn fetch(cwd: &str, remote: &str) -> Result<()> {
    // Limit config refspecs to remote-tracking refs. Mirror or custom refspecs
    // targeting local branches or tags must never move those refs on startup.
    let specs = git_allow(
        cwd,
        &["config", "--get-all", &format!("remote.{remote}.fetch")],
        &[1],
    )?;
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
                Some(base) => upstream(cwd, base),
                // Sessions predating base tracking used HEAD by default. Its
                // original name is unavailable, so use the repo's default.
                None => {
                    crate::cleanup::default_base_ref(cwd).filter(|r| r.starts_with("refs/remotes/"))
                }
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
    let behind = git(
        cwd,
        &["rev-list", "--count", &format!("HEAD..{base}"), "--"],
    )?
    .trim()
    .parse()?;
    Ok(Some(BaseStatus {
        upstream: base.trim_start_matches("refs/remotes/").to_owned(),
        behind,
    }))
}

pub async fn fetch_session_base(
    cwd: &str,
    worktree: Option<&aura_core::WorktreeInfo>,
) -> Result<()> {
    let base = session_base(cwd, worktree).context("This session has no remote-tracking base")?;
    let remotes = remotes(cwd)?;
    let remote = ref_remote(&base, &remotes).context("The base remote is no longer configured")?;
    fetch(cwd, remote).await
}

pub fn fast_forward(cwd: &str, worktree: Option<&aura_core::WorktreeInfo>) -> Result<()> {
    let base = session_base(cwd, worktree).context("This session has no remote-tracking base")?;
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
    if behind == "0" {
        return Ok(());
    }
    if ahead != "0" {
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
