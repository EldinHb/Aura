use anyhow::{bail, Result};
use aura_core::Manager;
use aura_git::freshness::{self, BaseStatus};
use aura_git::worktree_cleanup::{
    self, WorktreeCleanupRow, WorktreeRemoval, WorktreeRemovalResult,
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

pub(crate) async fn list(manager: &Manager, cwd: String) -> Result<WorktreeCleanupListing> {
    let manager = manager.clone();
    tokio::task::spawn_blocking(move || {
        let report = worktree_cleanup::list(&cwd, &known_worktrees(&manager))?;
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
            worktree_cleanup::remove(&cwd, &request, &known_worktrees(&owner))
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

pub(crate) async fn update_base(manager: &Manager, id: &str) -> Result<Option<BaseStatus>> {
    let s = manager.get_session(id)?;
    if s.folderless {
        bail!("This session has no repository");
    }
    freshness::fetch_session_base(&s.cwd, s.worktree.as_ref()).await?;
    manager
        .with_session_worktree(id, |s| {
            freshness::fast_forward(&s.cwd, s.worktree.as_ref())?;
            freshness::status(&s.cwd, s.worktree.as_ref())
        })
        .await
}
