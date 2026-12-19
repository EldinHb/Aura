//! Collision warnings: active worktrees of the same repository that change
//! the same files (target-flow-addendum §5). Computed with git only; a
//! warning, never a decision.

use crate::types::SessionId;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// How badly two worktrees overlap in a file, worst last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CollisionSeverity {
    /// Both change the file, in different places.
    SameFile,
    /// Both change lines within 3 lines of each other.
    OverlappingHunks,
    /// `git merge-tree` reports a conflict for the file (committed changes).
    Conflict,
}

/// Lines of the base version a side changes, 1-based and inclusive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LineRange {
    pub start: u32,
    pub end: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CollisionFile {
    pub path: String,
    pub severity: CollisionSeverity,
    pub a_lines: Vec<LineRange>,
    pub b_lines: Vec<LineRange>,
}

/// Two sessions whose worktrees change the same files.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Collision {
    /// The main repository root both worktrees belong to.
    pub repo_root: String,
    pub a: SessionId,
    pub b: SessionId,
    pub files: Vec<CollisionFile>,
    pub worst: CollisionSeverity,
    /// A git call timed out; the files are from the last good computation.
    pub stale: bool,
    pub computed_at: DateTime<Utc>,
}

/// Setting: compute collisions at all. Default true.
pub const ENABLED_KEY: &str = "collision.enabled";
/// Worktrees compared per repository; past it, the most recently active.
pub const MAX_WORKTREES: usize = 20;

/// Check a collision setting before it is stored. Other keys pass.
pub fn validate_setting(key: &str, value: &str) -> anyhow::Result<()> {
    if key == ENABLED_KEY && !matches!(value, "true" | "false") {
        anyhow::bail!("expected true or false for {key}");
    }
    Ok(())
}
