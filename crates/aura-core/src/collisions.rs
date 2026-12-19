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
//
// Commits are compared in a shadow repository (see `airlock::git::Shadow`):
// no filter, merge driver, textconv or hook of the agent's repository runs.
// Uncommitted files come from the caller (Aura's restricted git reader) and
// are compared here, in-process.

use crate::airlock::git::{self, Shadow};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Lines within this distance of each other count as overlapping.
pub const NEAR_LINES: u32 = 3;
/// Files compared per pair.
const MAX_FILES: usize = 200;
/// The largest working-tree file read for line ranges.
const MAX_READ: u64 = 1024 * 1024;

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

/// What the worktree at `dir` changed against `base`; `dirty` are its
/// uncommitted files, as Aura's restricted reader found them.
pub async fn side(dir: &Path, base: &str, dirty: BTreeSet<String>) -> anyhow::Result<Side> {
    let head = git::text(dir, &["rev-parse", "--verify", "HEAD"]).await?;
    let base = git::text(
        dir,
        &["rev-parse", "--verify", "--quiet", "--end-of-options", base],
    )
    .await?;
    let shadow = Shadow::of(dir).await?;
    let fork = shadow.text(&["merge-base", &head, &base]).await?;
    let names = shadow
        .text(&[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            &fork,
            &head,
        ])
        .await?;
    let mut changed: BTreeSet<String> = names.lines().map(String::from).collect();
    changed.extend(dirty.iter().cloned());
    let dirty_hash = {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        for path in &dirty {
            h.update(path.as_bytes());
            if let Ok(m) = std::fs::symlink_metadata(dir.join(path)) {
                h.update(m.len().to_le_bytes());
                if let Ok(t) = m.modified() {
                    h.update(format!("{t:?}").as_bytes());
                }
            }
        }
        h.finalize()
            .iter()
            .take(8)
            .map(|b| format!("{b:02x}"))
            .collect()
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
    let both: Vec<String> = a
        .changed
        .intersection(&b.changed)
        .take(MAX_FILES)
        .cloned()
        .collect();
    if both.is_empty() {
        return Ok(vec![]);
    }
    let shadow = Shadow::of(a_dir).await?;
    // Committed changes: what a merge of the two heads would conflict on.
    // A git without `merge-tree --write-tree` (before 2.38) falls back to
    // the line test alone.
    let merge = shadow
        .run(&[
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            &a.head,
            &b.head,
        ])
        .await?;
    let conflicts = match merge.code {
        Some(1) => merge_tree_conflicts(&merge.stdout),
        _ => BTreeSet::new(),
    };
    // Line ranges in the coordinates of the two heads' common ancestor.
    let common = shadow.text(&["merge-base", &a.head, &b.head]).await?;
    let a_lines = lines_of(&shadow, &common, a_dir, a, &both).await?;
    let b_lines = lines_of(&shadow, &common, b_dir, b, &both).await?;
    Ok(both
        .into_iter()
        .map(|path| {
            let a_lines = a_lines.get(&path).cloned().unwrap_or_default();
            let b_lines = b_lines.get(&path).cloned().unwrap_or_default();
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

/// Each file's changed base lines on one side: committed files from the
/// shadow's `diff -U0`, uncommitted ones read and diffed here.
async fn lines_of(
    shadow: &Shadow,
    common: &str,
    dir: &Path,
    side: &Side,
    files: &[String],
) -> anyhow::Result<BTreeMap<String, Vec<LineRange>>> {
    let committed: Vec<&str> = files
        .iter()
        .filter(|f| !side.dirty.contains(*f))
        .map(String::as_str)
        .collect();
    let mut out = BTreeMap::new();
    if !committed.is_empty() {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "-U0",
            common,
            &side.head,
            "--",
        ];
        args.extend(committed);
        out = parse_hunks(&shadow.text(&args).await?);
    }
    for path in files.iter().filter(|f| side.dirty.contains(*f)) {
        let base = shadow
            .run(&["cat-file", "blob", &format!("{common}:{path}")])
            .await
            .ok()
            .filter(|o| o.ok())
            .map(|o| o.stdout)
            .unwrap_or_default();
        let ranges = match read_worktree_file(dir, path) {
            Some(now) => changed_lines(&base, &now),
            // Not readable as a file here (a link, too large, gone): the
            // whole file counts as changed.
            None => vec![LineRange {
                start: 1,
                end: base.lines().count().max(1) as u32,
            }],
        };
        out.insert(path.clone(), ranges);
    }
    Ok(out)
}

/// A working-tree file, read without following a link, inside `dir`, at
/// most [`MAX_READ`] bytes.
fn read_worktree_file(dir: &Path, path: &str) -> Option<String> {
    if path.split('/').any(|p| p == ".." || p.is_empty()) {
        return None;
    }
    let full = dir.join(path);
    let mut cur = dir.to_path_buf();
    for part in path.split('/') {
        cur.push(part);
        if std::fs::symlink_metadata(&cur)
            .ok()?
            .file_type()
            .is_symlink()
        {
            return None;
        }
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&full).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_READ {
        return None;
    }
    let mut text = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(file, MAX_READ), &mut text).ok()?;
    Some(text)
}

/// The lines of `old` that `new` changes, 1-based; a pure insertion marks
/// the line it follows.
pub fn changed_lines(old: &str, new: &str) -> Vec<LineRange> {
    use similar::{DiffOp, TextDiff};
    let diff = TextDiff::from_lines(old, new);
    let mut out: Vec<LineRange> = vec![];
    for op in diff.ops() {
        let range = match *op {
            DiffOp::Equal { .. } => continue,
            DiffOp::Delete {
                old_index, old_len, ..
            }
            | DiffOp::Replace {
                old_index, old_len, ..
            } => LineRange {
                start: old_index as u32 + 1,
                end: (old_index + old_len) as u32,
            },
            DiffOp::Insert { old_index, .. } => {
                let at = (old_index as u32).max(1);
                LineRange { start: at, end: at }
            }
        };
        match out.last_mut() {
            Some(last) if range.start <= last.end + 1 => last.end = last.end.max(range.end),
            _ => out.push(range),
        }
    }
    out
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
