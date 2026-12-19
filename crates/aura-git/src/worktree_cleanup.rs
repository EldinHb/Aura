//! Inventory and removal of Aura's registered local worktrees.

use crate::{
    cleanup::{base_label, default_base_ref, default_branch_name},
    freshness::remotes,
    git, ops,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::Path;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct WorktreeCleanupRow {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub merged: Option<bool>,
    /// Merged without its commits reaching the base, proven for the exact
    /// HEAD: its pull request merged at this very head commit (as pr-status
    /// reported it), or every commit of it is patch-equivalent to one in the
    /// base (`git cherry`). `merged` is then true; shown as "merged (squash)".
    #[ts(as = "Option<bool>", optional)]
    pub squash_merged: bool,
    pub can_delete_branch: bool,
    pub changed: Option<u32>,
    pub untracked: Option<u32>,
    pub ignored: Option<u32>,
    pub unpushed: Option<u32>,
    pub last_commit: Option<String>,
    pub blocker: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorktreeCleanupReport {
    pub root: String,
    pub base: Option<String>,
    pub worktrees: Vec<WorktreeCleanupRow>,
}

#[derive(Debug, Deserialize, TS)]
#[ts(export)]
pub struct WorktreeRemoval {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub discard_changes: bool,
    pub delete_branch: bool,
    pub changed: Option<u32>,
    pub untracked: Option<u32>,
    pub ignored: Option<u32>,
}

#[derive(Debug, PartialEq, Serialize, TS)]
#[ts(export)]
pub struct WorktreeRemovalResult {
    pub branch_deleted: bool,
    // The worktree was removed, but Git declined to delete its branch.
    pub branch_error: Option<String>,
}

struct RegisteredWorktrees {
    root: String,
    aura: Vec<(ops::Worktree, bool)>,
    all: Vec<(ops::Worktree, bool)>,
}

fn registered(cwd: &str, known: &[String]) -> Result<RegisteredWorktrees> {
    let cwd = ops::repo_root(cwd)?.context("Not a git repository")?;
    let records = ops::worktree_records(&cwd)?;
    let root = records
        .first()
        .context("No main worktree found")?
        .0
        .path
        .clone();
    let trees = records
        .iter()
        .skip(1)
        .filter(|(tree, _)| {
            let path = Path::new(&tree.path);
            // Under an Aura worktree directory of any worktree of the repo,
            // at any depth: a worktree made inside another Aura worktree
            // (`outer/inner` or `outer/.aura-worktrees/inner`) is listed
            // too, so it can be removed before the one that contains it.
            known.iter().any(|known| Path::new(known) == path)
                || path.ancestors().skip(1).any(|dir| {
                    dir.file_name()
                        .is_some_and(|name| name == super::WORKTREES_DIR)
                        && dir.parent().is_some_and(|root| {
                            records.iter().any(|(t, _)| Path::new(&t.path) == root)
                        })
                })
        })
        .cloned()
        .collect();
    Ok(RegisteredWorktrees {
        root,
        aura: trees,
        all: records,
    })
}

/// A worktree whose session's pull request merged, verified as that
/// session's own: the worktree's path, the PR's repository (`owner/name`),
/// its head commit when it merged and the branch it merged into.
#[derive(Debug, Clone, PartialEq)]
pub struct MergedPr {
    pub path: String,
    pub repo: String,
    pub head_sha: String,
    pub base_ref: Option<String>,
}

/// The GitHub repository (`owner/name`) of the remote the base ref is on:
/// a merge counts only when it was into that repository (not a fork's).
fn base_repo(root: &str, base: Option<&str>, remotes: &[String]) -> Option<String> {
    let remote = crate::freshness::ref_remote(base?, remotes)?;
    let url = git(root, &["remote", "get-url", "--", remote]).ok()?;
    ops::parse_github_remote(url.trim())
}

/// Whether `head` (the worktree at `path`) is proven merged although its
/// commits are not in the base: a verified merge of a PR whose head was
/// exactly this commit, into the target branch. Nothing else is proof: an
/// upstream that is gone, patch-equivalent commits (blind to merge
/// commits), or a PR at another head or into another branch may leave work
/// that exists nowhere else.
/// What a merge must have gone into: the default branch and the GitHub
/// repository of the remote it is on.
#[derive(Clone, Copy)]
struct Target<'a> {
    branch: Option<&'a str>,
    repo: Option<&'a str>,
}

fn squash_proven(target: Target, path: &str, head: &str, merged_prs: &[MergedPr]) -> bool {
    let (Some(target), Some(repo)) = (target.branch, target.repo) else {
        return false;
    };
    merged_prs.iter().any(|m| {
        m.path == path
            && !m.head_sha.is_empty()
            && m.head_sha == head
            && m.base_ref.as_deref() == Some(target)
            && m.repo.eq_ignore_ascii_case(repo)
    })
}

fn is_merged(root: &str, base: &str, head: &str) -> Result<bool> {
    Ok(git(
        root,
        &["rev-list", "--max-count=1", head, "--not", base, "--"],
    )?
    .trim()
    .is_empty())
}

fn row(
    root: &str,
    base: Option<&str>,
    target: Target,
    tree: ops::Worktree,
    locked: bool,
    registered: &[(ops::Worktree, bool)],
    merged_prs: &[MergedPr],
) -> Result<WorktreeCleanupRow> {
    let head = tree.head.filter(|h| h.bytes().any(|c| c != b'0'));
    let mut merged = base
        .zip(head.as_deref())
        .map(|(base, head)| is_merged(root, base, head))
        .transpose()?;
    // Squash merges leave the branch's commits out of the base (bug 1).
    let squash_merged = merged != Some(true)
        && head
            .as_deref()
            .is_some_and(|h| squash_proven(target, &tree.path, h, merged_prs));
    if squash_merged {
        merged = Some(true);
    }
    let can_delete_branch = merged == Some(true)
        && tree
            .branch
            .as_deref()
            .zip(target.branch)
            .is_some_and(|(branch, default)| branch != default);
    let unpushed = head
        .as_deref()
        .map(|head| -> Result<u32> {
            Ok(git(
                root,
                &["rev-list", "--count", head, "--not", "--remotes", "--"],
            )?
            .trim()
            .parse()?)
        })
        .transpose()?;
    let last_commit = head
        .as_deref()
        .map(|head| {
            git(root, &["show", "-s", "--format=%cI", head, "--"]).map(|s| s.trim().to_owned())
        })
        .transpose()?;
    let path = Path::new(&tree.path);
    let nested = registered.iter().map(|(tree, _)| tree).find(|other| {
        let other_path = Path::new(&other.path);
        other_path != path && other_path.starts_with(path)
    });
    let mut blocker = if let Some(nested) = nested {
        let name = nested.branch.as_deref().unwrap_or(&nested.path);
        Some(format!("Contains the worktree `{name}`. Remove it first."))
    } else if locked {
        Some("This worktree is locked".into())
    } else if merged == Some(false) {
        Some("Merge this worktree into the default branch before removing it".into())
    } else if merged.is_none() {
        Some("Git could not verify that this worktree is merged".into())
    } else {
        None
    };
    let (changed, untracked, ignored) = if Path::new(&tree.path).is_dir() {
        let state = (|| -> Result<_> {
            let in_progress = ops::worktree_operation_in_progress(&tree.path)?;
            let changes = ops::worktree_changes(&tree.path)?;
            let ignored = git(
                &tree.path,
                &[
                    "ls-files",
                    "-o",
                    "-i",
                    "--exclude-standard",
                    "--directory",
                    "-z",
                ],
            )?;
            let ignored = ignored.split_terminator('\0').count() as u32;
            Ok((in_progress, changes, ignored))
        })();
        match state {
            Ok((in_progress, files, ignored)) => {
                if in_progress {
                    blocker.get_or_insert_with(|| {
                        "Finish the Git operation in progress before removing this worktree".into()
                    });
                }
                let untracked = files.iter().filter(|file| file.staged == '?').count() as u32;
                (
                    Some(files.len() as u32 - untracked),
                    Some(untracked),
                    Some(ignored),
                )
            }
            Err(err) => {
                blocker.get_or_insert_with(|| format!("Cannot read worktree changes: {err:#}"));
                (None, None, None)
            }
        }
    } else {
        (None, None, None)
    };
    Ok(WorktreeCleanupRow {
        path: tree.path,
        branch: tree.branch,
        head,
        merged,
        squash_merged,
        can_delete_branch,
        changed,
        untracked,
        ignored,
        unpushed,
        last_commit,
        blocker,
    })
}

pub fn list(cwd: &str, known: &[String], merged_prs: &[MergedPr]) -> Result<WorktreeCleanupReport> {
    let RegisteredWorktrees { root, aura, all } = registered(cwd, known)?;
    let base = default_base_ref(&root);
    let remotes = remotes(&root)?;
    let default_branch = base
        .as_deref()
        .and_then(|b| default_branch_name(b, &remotes));
    let repo = base_repo(&root, base.as_deref(), &remotes);
    let worktrees = aura
        .into_iter()
        .map(|(tree, locked)| {
            row(
                &root,
                base.as_deref(),
                Target {
                    branch: default_branch,
                    repo: repo.as_deref(),
                },
                tree,
                locked,
                &all,
                merged_prs,
            )
        })
        .collect::<Result<_>>()?;
    Ok(WorktreeCleanupReport {
        root,
        base: base.as_deref().map(base_label).map(str::to_owned),
        worktrees,
    })
}

/// The caller holds Aura's session lifecycle guard for this path.
pub fn remove(
    cwd: &str,
    request: &WorktreeRemoval,
    known: &[String],
    merged_prs: &[MergedPr],
) -> Result<WorktreeRemovalResult> {
    let RegisteredWorktrees { root, aura, all } = registered(cwd, known)?;
    let (tree, locked) = aura
        .into_iter()
        .find(|(t, _)| t.path == request.path)
        .context("This path is no longer a registered Aura worktree in the repository")?;
    let base = default_base_ref(&root);
    let remotes = remotes(&root)?;
    let default_branch = base
        .as_deref()
        .and_then(|b| default_branch_name(b, &remotes));
    let repo = base_repo(&root, base.as_deref(), &remotes);
    let current = row(
        &root,
        base.as_deref(),
        Target {
            branch: default_branch,
            repo: repo.as_deref(),
        },
        tree,
        locked,
        &all,
        merged_prs,
    )?;
    if current.head != request.head || current.branch != request.branch {
        bail!("The worktree's branch or commit changed. Refresh the list before removing it.");
    }
    if let Some(blocker) = &current.blocker {
        bail!("{blocker}");
    }
    let branch_to_delete = if request.delete_branch {
        let branch = current
            .branch
            .as_deref()
            .context("This worktree has no local branch to delete")?;
        let base = base
            .as_deref()
            .context("The repository has no known default branch")?;
        if !current.can_delete_branch {
            bail!("Only fully merged branches other than the default branch can be deleted");
        }
        Some((base, branch))
    } else {
        None
    };
    if current.ignored != request.ignored {
        bail!("The worktree's ignored file or directory count changed. Review the refreshed list before removing it.");
    }
    let dirty = current.changed.unwrap_or(0) > 0 || current.untracked.unwrap_or(0) > 0;
    if request.discard_changes
        && (current.changed != request.changed || current.untracked != request.untracked)
    {
        bail!("The worktree's changed or untracked file count changed. Review the refreshed list before removing it.");
    }
    if dirty && !request.discard_changes {
        bail!("This worktree has changes. Commit or stash them, or confirm that they can be discarded.");
    }
    let mut args = vec!["worktree", "remove"];
    if dirty && request.discard_changes {
        args.push("--force");
    }
    args.extend(["--", &request.path]);
    git(&root, &args)?;

    let branch_result = branch_to_delete.map(|(base, branch)| -> Result<()> {
        let reference = format!("refs/heads/{branch}");
        let Some(head) = current.head.as_deref() else {
            bail!("The branch has no commit to check");
        };
        if current.squash_merged {
            // Proven for exactly `head`: deleted only if the branch is still
            // there, in one step git refuses when it moved meanwhile.
            let target = Target {
                branch: default_branch,
                repo: repo.as_deref(),
            };
            if !squash_proven(target, &request.path, head, merged_prs) {
                bail!("The branch changed during removal");
            }
            git(&root, &["update-ref", "-d", &reference, head])
                .map_err(|_| anyhow::anyhow!("The branch changed during removal"))?;
            return Ok(());
        }
        let tip = git(&root, &["rev-parse", "--verify", &reference])?;
        let tip = tip.trim();
        if tip != head || !is_merged(&root, base, tip)? {
            bail!("The branch changed during removal");
        }
        git(&root, &["branch", "-d", "--", branch])?;
        Ok(())
    });
    Ok(WorktreeRemovalResult {
        branch_deleted: matches!(branch_result, Some(Ok(()))),
        branch_error: branch_result
            .and_then(Result::err)
            .map(|err| format!("{err:#}")),
    })
}
