use anyhow::{bail, Result};
use aura_core::Manager;
use aura_git::freshness::{self, BaseStatus};
use aura_git::worktree_cleanup::{
    self, MergedPr, WorktreeCleanupRow, WorktreeRemoval, WorktreeRemovalResult,
};
use serde::Serialize;
use std::path::{Path, PathBuf};
use ts_rs::TS;

#[derive(Serialize, TS)]
#[ts(export)]
pub struct WorktreeCleanupListing {
    root: String,
    base: Option<String>,
    entries: Vec<WorktreeCleanupEntry>,
}

#[derive(Serialize, TS)]
#[ts(export)]
pub struct WorktreeCleanupEntry {
    tree: WorktreeCleanupRow,
    sessions: Vec<String>,
    live_session: bool,
}

fn known_worktrees(manager: &Manager) -> Vec<String> {
    manager
        .list_sessions()
        .into_iter()
        .filter_map(|s| s.worktree.map(|tree| tree.path))
        .collect()
}

/// Worktrees whose session has a merge verified as its own (see
/// `Manager::verified_merges`): the only evidence cleanup counts as a squash
/// merge, with the PR's head commit and the branch it merged into.
fn merged_prs(manager: &Manager) -> Vec<MergedPr> {
    manager
        .verified_merges()
        .into_iter()
        .filter_map(|(tree, m)| {
            Some(MergedPr {
                path: tree.path,
                repo: m.repo,
                head_sha: m.head_sha.filter(|h| !h.is_empty())?,
                base_ref: m.base_ref,
            })
        })
        .collect()
}

pub(crate) async fn list(manager: &Manager, cwd: String) -> Result<WorktreeCleanupListing> {
    let manager = manager.clone();
    tokio::task::spawn_blocking(move || {
        let report =
            worktree_cleanup::list(&cwd, &known_worktrees(&manager), &merged_prs(&manager))?;
        let entries = report
            .worktrees
            .into_iter()
            .map(|tree| {
                let owners = manager.worktree_sessions(Path::new(&tree.path));
                let live_session = owners.iter().any(|(_, live)| *live);
                let sessions = owners.into_iter().map(|(s, _)| s.title).collect();
                WorktreeCleanupEntry {
                    tree,
                    sessions,
                    live_session,
                }
            })
            .collect();
        Ok(WorktreeCleanupListing {
            root: report.root,
            base: report.base,
            entries,
        })
    })
    .await?
}

pub(crate) async fn remove(
    manager: &Manager,
    cwd: String,
    request: WorktreeRemoval,
) -> Result<WorktreeRemovalResult> {
    let manager = manager.clone();
    let owner = manager.clone();
    let path = PathBuf::from(&request.path);
    manager
        .with_unused_worktree(&path, move || {
            worktree_cleanup::remove(
                &cwd,
                &request,
                &known_worktrees(&owner),
                &merged_prs(&owner),
            )
        })
        .await
}

pub(crate) async fn base_status(manager: &Manager, id: &str) -> Result<Option<BaseStatus>> {
    let s = manager.get_session(id)?;
    if s.folderless {
        return Ok(None);
    }
    tokio::task::spawn_blocking(move || freshness::status(&s.cwd, s.worktree.as_ref())).await?
}

/// Refresh the remote-tracking ref session `id` is compared with, in the
/// background (`opened`: the Inspector just opened), and say how far behind
/// it is now.
pub(crate) async fn fetch_base(
    manager: &Manager,
    id: &str,
    opened: bool,
) -> Result<Option<BaseStatus>> {
    let s = manager.get_session(id)?;
    if s.folderless {
        return Ok(None);
    }
    let why = if opened {
        freshness::FetchReason::Fresh
    } else {
        freshness::FetchReason::Background
    };
    // Offline or no remote-tracking base: the status from the refs there are.
    if let Err(e) = freshness::fetch_session_base(&s.cwd, s.worktree.as_ref(), why).await {
        tracing::debug!("background fetch for session {id}: {e:#}");
    }
    base_status(manager, id).await
}

pub(crate) async fn update_base(manager: &Manager, id: &str) -> Result<Option<BaseStatus>> {
    let s = manager.get_session(id)?;
    if s.folderless {
        bail!("This session has no repository");
    }
    freshness::fetch_session_base(&s.cwd, s.worktree.as_ref(), freshness::FetchReason::Now).await?;
    manager
        .with_session_worktree(id, |s| {
            freshness::fast_forward(&s.cwd, s.worktree.as_ref())?;
            freshness::status(&s.cwd, s.worktree.as_ref())
        })
        .await
}
