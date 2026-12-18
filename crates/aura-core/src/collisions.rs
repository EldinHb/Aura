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

// -------------------------------------------------------------- computing

use crate::airlock::git;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Lines within this distance of each other count as overlapping.
pub const NEAR_LINES: u32 = 3;

/// One worktree as the comparison sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct Side {
    pub head: String,
    /// Files changed since the merge base with the default branch,
    /// uncommitted and untracked ones included.
    pub changed: BTreeSet<String>,
    /// Files with uncommitted changes (they skip the merge-tree test).
    pub dirty: BTreeSet<String>,
    /// A hash of the uncommitted state, for the cache.
    pub dirty_hash: String,
}

/// The default branch to measure from: the remote's HEAD, else `main` or
/// `master`.
pub async fn default_base(dir: &Path) -> Option<String> {
    if let Some(head) = git::opt(
        dir,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .await
    {
        return Some(head);
    }
    for b in ["origin/main", "origin/master", "main", "master"] {
        if git::opt(dir, &["rev-parse", "--verify", "--quiet", b])
            .await
            .is_some()
        {
            return Some(b.into());
        }
    }
    None
}

/// What a worktree changed against `base`.
pub async fn side(dir: &Path, base: &str) -> anyhow::Result<Side> {
    let head = git::text(dir, &["rev-parse", "HEAD"]).await?;
    let fork = git::text(dir, &["merge-base", &head, base]).await?;
    let names = git::text(
        dir,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            &fork,
        ],
    )
    .await?;
    let status = git::text(
        dir,
        &[
            "status",
            "--porcelain=v1",
            "--no-renames",
            "--untracked-files=all",
        ],
    )
    .await?;
    let mut changed: BTreeSet<String> = names.lines().map(String::from).collect();
    let mut dirty = BTreeSet::new();
    for line in status.lines() {
        if let Some(path) = line.get(3..) {
            dirty.insert(path.to_string());
            changed.insert(path.to_string());
        }
    }
    let dirty_hash = {
        use sha2::{Digest, Sha256};
        let numstat = git::opt(dir, &["diff", "--no-ext-diff", "--numstat", "HEAD"])
            .await
            .unwrap_or_default();
        let d = Sha256::digest(format!("{status}\n{numstat}").as_bytes());
        d.iter().take(8).map(|b| format!("{b:02x}")).collect()
    };
    Ok(Side {
        head,
        changed,
        dirty,
        dirty_hash,
    })
}

/// The files two worktrees both change, and how badly they overlap.
/// `a_dir` and `b_dir` are worktrees of one repository.
pub async fn compare(
    a_dir: &Path,
    a: &Side,
    b_dir: &Path,
    b: &Side,
) -> anyhow::Result<Vec<CollisionFile>> {
    let both: Vec<String> = a.changed.intersection(&b.changed).cloned().collect();
    if both.is_empty() {
        return Ok(vec![]);
    }
    // Committed changes: what a merge of the two heads would conflict on.
    // A git without `merge-tree --write-tree` (before 2.38) falls back to
    // the line test alone.
    let merge = git::run(
        a_dir,
        &[
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            &a.head,
            &b.head,
        ],
        git::TIMEOUT,
    )
    .await?;
    let conflicts = match merge.code {
        Some(1) => merge_tree_conflicts(&merge.stdout),
        _ => BTreeSet::new(),
    };
    // Line ranges in the coordinates of the two heads' common ancestor.
    let common = git::text(a_dir, &["merge-base", &a.head, &b.head]).await?;
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "-U0",
        &common,
        "--",
    ];
    args.extend(both.iter().map(String::as_str));
    let a_hunks = parse_hunks(&git::text(a_dir, &args).await?);
    let b_hunks = parse_hunks(&git::text(b_dir, &args).await?);
    Ok(both
        .into_iter()
        .map(|path| {
            let a_lines = a_hunks.get(&path).cloned().unwrap_or_default();
            let b_lines = b_hunks.get(&path).cloned().unwrap_or_default();
            let committed = !a.dirty.contains(&path) && !b.dirty.contains(&path);
            let severity = if committed && conflicts.contains(&path) {
                CollisionSeverity::Conflict
            } else if near(&a_lines, &b_lines) {
                CollisionSeverity::OverlappingHunks
            } else {
                CollisionSeverity::SameFile
            };
            CollisionFile {
                path,
                severity,
                a_lines,
                b_lines,
            }
        })
        .collect())
}

/// The conflicted files of `git merge-tree --write-tree --name-only`: the
/// lines after the tree id, up to the first blank line.
pub fn merge_tree_conflicts(stdout: &str) -> BTreeSet<String> {
    stdout
        .lines()
        .skip(1)
        .take_while(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// The base lines each file's hunks touch, from `git diff -U0`. A pure
/// insertion touches the line it follows.
pub fn parse_hunks(diff: &str) -> BTreeMap<String, Vec<LineRange>> {
    let mut out: BTreeMap<String, Vec<LineRange>> = BTreeMap::new();
    let mut file: Option<String> = None;
    for line in diff.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            // `a/x b/x`: the b side, for added files too.
            file = rest.split_once(" b/").map(|(_, b)| b.to_string());
        } else if let Some(rest) = line.strip_prefix("@@ -") {
            let Some(old) = rest.split_whitespace().next() else {
                continue;
            };
            let (start, count) = match old.split_once(',') {
                Some((s, c)) => (s.parse::<u32>().unwrap_or(0), c.parse::<u32>().unwrap_or(1)),
                None => (old.parse::<u32>().unwrap_or(0), 1),
            };
            let range = if count == 0 {
                LineRange {
                    start: start.max(1),
                    end: start.max(1),
                }
            } else {
                LineRange {
                    start,
                    end: start + count - 1,
                }
            };
            if let Some(f) = &file {
                out.entry(f.clone()).or_default().push(range);
            }
        }
    }
    out
}

/// Whether any range of `a` is within [`NEAR_LINES`] of one of `b`.
pub fn near(a: &[LineRange], b: &[LineRange]) -> bool {
    a.iter().any(|x| {
        b.iter().any(|y| {
            x.start <= y.end.saturating_add(NEAR_LINES)
                && y.start <= x.end.saturating_add(NEAR_LINES)
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunks_and_merge_tree_output_are_read() {
        let diff =
            "diff --git a/src/x.rs b/src/x.rs\nindex 1..2 100644\n--- a/src/x.rs\n+++ b/src/x.rs\n\
                    @@ -40,5 +40,6 @@ fn a\n-x\n+y\n@@ -90,0 +91,2 @@\n+z\n";
        let h = parse_hunks(diff);
        assert_eq!(
            h["src/x.rs"],
            [
                LineRange { start: 40, end: 44 },
                LineRange { start: 90, end: 90 }
            ]
        );
        assert!(near(&h["src/x.rs"], &[LineRange { start: 46, end: 50 }]));
        assert!(!near(&h["src/x.rs"], &[LineRange { start: 50, end: 60 }]));
        let mt = "abc123\nsrc/x.rs\nREADME.md\n\nAuto-merging src/x.rs\n";
        assert_eq!(
            merge_tree_conflicts(mt).into_iter().collect::<Vec<_>>(),
            ["README.md", "src/x.rs"]
        );
    }
}
