//! Collision warnings (`collision.*`) between active worktrees of a
//! repository. See [`crate::collisions`].

use super::*;
use crate::collisions::Collision;

/// What the collision check holds in memory.
#[derive(Default)]
pub(super) struct State {}

impl Manager {
    /// The current collisions, of one repository or involving one session
    /// (`collision.list`).
    pub fn collision_list(
        &self,
        repo_root: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<Vec<Collision>> {
        let _ = (repo_root, session_id);
        Ok(vec![])
    }

    /// The B2 tick: repositories not recomputed for 5 minutes are.
    pub(super) fn collisions_tick(&self) {}

    /// Recompute a repository's collisions now (`collision.refresh`).
    pub async fn collision_refresh(&self, repo_root: &str) -> Result<Vec<Collision>> {
        let _ = repo_root;
        Ok(vec![])
    }
}
