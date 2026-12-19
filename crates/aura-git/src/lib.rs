//! Git integration by shelling out to the `git` binary: worktree lifecycle
//! (implements `aura_core::WorktreeBackend`) and read/write operations used by
//! the diff viewer and quick-commit commands.

use anyhow::{anyhow, bail, Context, Result};
use aura_core::{WorktreeBackend, WorktreeInfo, WorktreeOpts};
use std::path::{Path, PathBuf};
use std::process::Command;

pub mod cleanup;
pub mod freshness;
pub mod ops;
pub mod safe;
pub mod worktree_cleanup;

const WORKTREES_DIR: &str = ".aura-worktrees";

/// Run `git -C <cwd> <args>`; Ok(stdout) on success, Err with stderr otherwise.
pub(crate) fn git(cwd: &str, args: &[&str]) -> Result<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    let out = aura_core::process::output(&mut cmd)
        .with_context(|| format!("failed to run git {}", args.join(" ")))?;
    if !out.status.success() {
        bail!(
            "git {} failed ({}): {}",
            args.join(" "),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Like [`git`] but tolerates a non-zero exit code listed in `ok_codes`.
pub(crate) fn git_allow(cwd: &str, args: &[&str], ok_codes: &[i32]) -> Result<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    let out = aura_core::process::output(&mut cmd)
        .with_context(|| format!("failed to run git {}", args.join(" ")))?;
    let code = out.status.code().unwrap_or(-1);
    if !out.status.success() && !ok_codes.contains(&code) {
        bail!(
            "git {} failed ({}): {}",
            args.join(" "),
            out.status,
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

fn canonical(p: &Path) -> String {
    std::fs::canonicalize(p)
        .unwrap_or_else(|_| p.to_path_buf())
        .to_string_lossy()
        .to_string()
}

fn branch_exists(root: &str, branch: &str) -> bool {
    git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok()
}

/// Make sure `.aura-worktrees/` is ignored via `<common git dir>/info/exclude`.
fn ensure_excluded(root: &str) -> Result<()> {
    let common = git(root, &["rev-parse", "--git-common-dir"])?
        .trim()
        .to_string();
    let common_dir = {
        let p = PathBuf::from(&common);
        if p.is_absolute() {
            p
        } else {
            PathBuf::from(root).join(p)
        }
    };
    let info = common_dir.join("info");
    std::fs::create_dir_all(&info).with_context(|| format!("create {}", info.display()))?;
    let exclude = info.join("exclude");
    let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    let line = format!("{WORKTREES_DIR}/");
    if existing
        .lines()
        .any(|l| l.trim() == line || l.trim() == WORKTREES_DIR)
    {
        return Ok(());
    }
    let mut content = existing;
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str(&line);
    content.push('\n');
    std::fs::write(&exclude, content).with_context(|| format!("write {}", exclude.display()))?;
    Ok(())
}

pub struct Git;

#[async_trait::async_trait]
impl WorktreeBackend for Git {
    fn head(&self, cwd: &str) -> Option<String> {
        git(cwd, &["rev-parse", "--verify", "-q", "HEAD"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn branch(&self, cwd: &str) -> Option<String> {
        ops::current_branch(cwd).ok().filter(|b| b != "HEAD")
    }

    fn changes_since(&self, cwd: &str, base: &str) -> Option<(Vec<aura_core::FileStat>, bool)> {
        // Through `safe`: the repository is the agent's, so nothing its
        // config names (filters, diff drivers, fsmonitor) runs, and the read
        // is bounded in files, sizes and time.
        let stat = safe::diff_stat(Path::new(cwd), Some(base), &safe::Limits::default()).ok()?;
        Some((
            stat.files
                .into_iter()
                .map(|d| aura_core::FileStat {
                    path: d.path,
                    added: d.added,
                    deleted: d.deleted,
                })
                .collect(),
            stat.truncated,
        ))
    }

    fn diff_since(&self, cwd: &str, base: &str) -> Option<String> {
        let opts = ops::DiffOpts {
            path: None,
            staged: false,
            base: Some(base.to_string()),
        };
        safe::diff(Path::new(cwd), &opts, &safe::Limits::default())
            .ok()
            .map(|d| d.text)
    }

    fn dirty(&self, cwd: &str) -> Option<bool> {
        safe::status(Path::new(cwd), &safe::Limits::default())
            .ok()
            .map(|s| !s.files.is_empty())
    }

    fn ahead_of_upstream(&self, cwd: &str) -> Option<u32> {
        git(cwd, &["rev-list", "--count", "@{upstream}..HEAD"])
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    fn behind_base(
        &self,
        cwd: &str,
        worktree: Option<&aura_core::WorktreeInfo>,
    ) -> Option<(u32, String)> {
        freshness::status(cwd, worktree)
            .ok()
            .flatten()
            .map(|b| (b.behind, b.upstream))
    }

    fn github_repo(&self, cwd: &str) -> Option<String> {
        ops::github_repo(cwd).ok().flatten()
    }

    fn commits_between(&self, cwd: &str, from: &str, to: &str) -> Option<u32> {
        git(cwd, &["rev-list", "--count", &format!("{from}..{to}")])
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    fn dirty_files(&self, dir: &str) -> Option<Vec<String>> {
        let status = safe::status(Path::new(dir), &safe::Limits::default()).ok()?;
        (!status.truncated).then(|| status.files.into_iter().map(|f| f.path).collect())
    }

    async fn refresh(&self, cwd: &str, worktree: Option<&WorktreeOpts>) -> Result<()> {
        freshness::refresh(cwd, worktree).await
    }

    fn create(&self, cwd: &str, opts: &WorktreeOpts) -> Result<WorktreeInfo> {
        let root =
            ops::repo_root(cwd)?.ok_or_else(|| anyhow!("{cwd} is not inside a git repository"))?;
        let repo_root = ops::main_repo_root(&root)?.unwrap_or_else(|| root.clone());
        git(
            &root,
            &["check-ref-format", &format!("refs/heads/{}", opts.branch)],
        )?;
        let existing = branch_exists(&root, &opts.branch);
        let path = match &opts.path {
            Some(p) => Path::new(&root).join(p),
            None => PathBuf::from(&root)
                .join(WORKTREES_DIR)
                .join(opts.branch.replace('/', "-")),
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let path_str = path.to_string_lossy().to_string();
        ensure_excluded(&root)?;
        let base_ref = if existing {
            git(&root, &["worktree", "add", "--", &path_str, &opts.branch])?;
            freshness::upstream(&root, &format!("refs/heads/{}", opts.branch))
        } else {
            let (base, base_ref) = freshness::creation_base(&root, opts.base.as_deref())?;
            let mut args = vec!["worktree", "add"];
            // A feature branch created from a fetched base should have its own
            // upstream when it is published. Explicit bases retain Git's setup.
            if opts.base.is_none() {
                args.push("--no-track");
            }
            args.extend([
                "-b",
                &opts.branch,
                "--",
                &path_str,
                opts.base.as_deref().unwrap_or(&base),
            ]);
            git(&root, &args)?;
            Some(base_ref)
        };
        Ok(WorktreeInfo {
            repo_root,
            path: canonical(&path),
            branch: opts.branch.clone(),
            base_ref,
        })
    }

    fn remove(&self, info: &WorktreeInfo) -> Result<()> {
        match git(&info.repo_root, &["worktree", "remove", "--", &info.path]) {
            Ok(_) => Ok(()),
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("is not a working tree") || msg.contains("No such file") {
                    Ok(())
                } else {
                    Err(e)
                }
            }
        }
    }

    fn repo_root(&self, cwd: &str) -> Option<String> {
        ops::main_repo_root(cwd).unwrap_or_else(|e| {
            tracing::debug!("repo root of {cwd}: {e}");
            None
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().to_string();
        git(&cwd, &["init", "-q", "-b", "main"]).unwrap();
        git(&cwd, &["config", "user.email", "t@example.com"]).unwrap();
        git(&cwd, &["config", "user.name", "Test"]).unwrap();
        git(&cwd, &["commit", "-q", "--allow-empty", "-m", "init"]).unwrap();
        dir
    }

    #[test]
    fn create_new_branch_worktree_then_remove() {
        let dir = repo();
        let cwd = dir.path().to_string_lossy().to_string();
        let info = Git
            .create(
                &cwd,
                &WorktreeOpts {
                    branch: "feat/x".into(),
                    base: None,
                    path: None,
                },
            )
            .unwrap();
        assert!(
            info.path.ends_with(".aura-worktrees/feat-x"),
            "{}",
            info.path
        );
        assert!(Path::new(&info.path).join(".git").exists());
        assert_eq!(ops::current_branch(&info.path).unwrap(), "feat/x");
        assert!(ops::worktrees(&cwd)
            .unwrap()
            .iter()
            .any(|w| w.branch.as_deref() == Some("feat/x")));
        Git.remove(&info).unwrap();
        assert!(!Path::new(&info.path).exists());
        // removing again is a no-op
        Git.remove(&info).unwrap();
    }

    #[test]
    fn create_worktree_on_existing_branch() {
        let dir = repo();
        let cwd = dir.path().to_string_lossy().to_string();
        git(&cwd, &["branch", "existing"]).unwrap();
        let info = Git
            .create(
                &cwd,
                &WorktreeOpts {
                    branch: "existing".into(),
                    base: None,
                    path: None,
                },
            )
            .unwrap();
        assert_eq!(ops::current_branch(&info.path).unwrap(), "existing");
        let branches = ops::branches(&cwd).unwrap();
        assert_eq!(branches.iter().filter(|b| *b == "existing").count(), 1);
    }

    #[test]
    fn only_a_verified_squash_merge_lets_cleanup_delete_unmerged_commits() {
        let dir = repo();
        let cwd = dir.path().to_str().unwrap();
        // An origin, so main is the known base.
        let origin = tempfile::tempdir().unwrap();
        let origin_path = origin.path().to_str().unwrap();
        git(origin_path, &["init", "-q", "--bare"]).unwrap();
        git(cwd, &["remote", "add", "origin", origin_path]).unwrap();
        git(cwd, &["push", "-q", "origin", "main"]).unwrap();
        git(cwd, &["fetch", "-q", "origin"]).unwrap();
        let tree = |branch: &str| {
            let t = Git
                .create(
                    cwd,
                    &WorktreeOpts {
                        branch: branch.into(),
                        base: None,
                        path: None,
                    },
                )
                .unwrap();
            std::fs::write(Path::new(&t.path).join(branch.replace('/', "-")), "work\n").unwrap();
            git(&t.path, &["add", "-A"]).unwrap();
            git(&t.path, &["commit", "-q", "-m", "work"]).unwrap();
            let head = git(&t.path, &["rev-parse", "HEAD"])
                .unwrap()
                .trim()
                .to_string();
            (t, head)
        };
        let row = |path: &str, merged: &[worktree_cleanup::MergedPr]| {
            worktree_cleanup::list(cwd, &[], merged)
                .unwrap()
                .worktrees
                .into_iter()
                .find(|r| r.path == path)
                .unwrap()
        };
        let merged = |path: &str, head: &str, base: &str| worktree_cleanup::MergedPr {
            path: path.into(),
            repo: "acme/api".into(),
            head_sha: head.into(),
            base_ref: Some(base.into()),
        };
        let (a, head) = tree("feat/a");
        // Its commit copied into main (patch-equivalent) proves nothing: no
        // fallback on `git cherry`, which is blind to merge commits.
        git(cwd, &["commit", "-q", "--allow-empty", "-m", "elsewhere"]).unwrap();
        git(cwd, &["cherry-pick", &head]).unwrap();
        git(cwd, &["push", "-q", "origin", "main"]).unwrap();
        git(cwd, &["fetch", "-q", "origin"]).unwrap();
        // The base's remote is acme/api on GitHub (no fetch after this).
        git(
            cwd,
            &["remote", "set-url", "origin", "git@github.com:acme/api.git"],
        )
        .unwrap();
        let r = row(&a.path, &[]);
        assert_eq!(
            (r.squash_merged, r.merged, r.can_delete_branch),
            (false, Some(false), false)
        );
        // Nor a verified merge into another branch, or at another head.
        assert!(!row(&a.path, &[merged(&a.path, &head, "develop")]).squash_merged);
        assert!(!row(&a.path, &[merged(&a.path, &"0".repeat(40), "main")]).squash_merged);
        // Nor a merge in a fork: the same branch names, another repository.
        let fork = worktree_cleanup::MergedPr {
            repo: "someone/api".into(),
            ..merged(&a.path, &head, "main")
        };
        assert!(!row(&a.path, &[fork]).squash_merged);
        // Merged at exactly this head into main: removed, the branch deleted.
        let proof = [merged(&a.path, &head, "main")];
        let r = row(&a.path, &proof);
        assert_eq!(
            (r.squash_merged, r.merged, r.blocker.as_deref()),
            (true, Some(true), None)
        );
        let request =
            |r: &worktree_cleanup::WorktreeCleanupRow| worktree_cleanup::WorktreeRemoval {
                path: r.path.clone(),
                branch: r.branch.clone(),
                head: r.head.clone(),
                discard_changes: false,
                delete_branch: r.can_delete_branch,
                changed: r.changed,
                untracked: r.untracked,
                ignored: r.ignored,
            };
        // The branch moved on after the list was read: refused, nothing deleted.
        let listed = request(&r);
        std::fs::write(Path::new(&a.path).join("more"), "more\n").unwrap();
        git(&a.path, &["add", "-A"]).unwrap();
        git(&a.path, &["commit", "-q", "-m", "more"]).unwrap();
        assert!(worktree_cleanup::remove(cwd, &listed, &[], &proof).is_err());
        assert!(branch_exists(cwd, "feat/a"));
        git(&a.path, &["reset", "-q", "--hard", &head]).unwrap();
        let done =
            worktree_cleanup::remove(cwd, &request(&row(&a.path, &proof)), &[], &proof).unwrap();
        assert!(done.branch_deleted, "{:?}", done.branch_error);
        assert!(!branch_exists(cwd, "feat/a"));
    }

    #[test]
    fn cleanup_protects_nested_worktrees_even_when_discarding_changes() {
        let dir = repo();
        let cwd = dir.path().to_str().unwrap();
        let parent = Git
            .create(
                cwd,
                &WorktreeOpts {
                    branch: "parent".into(),
                    base: None,
                    path: None,
                },
            )
            .unwrap();
        let before = worktree_cleanup::list(cwd, &[], &[])
            .unwrap()
            .worktrees
            .remove(0);
        assert!(before.blocker.is_none());

        // A tree registered inside an Aura worktree is listed too, so it can
        // be removed first; the one containing it is protected meanwhile.
        let nested = Path::new(&parent.path).join("manual");
        git(
            cwd,
            &["worktree", "add", "-qb", "nested", nested.to_str().unwrap()],
        )
        .unwrap();
        std::fs::write(nested.join("draft"), "uncommitted work").unwrap();
        let after = worktree_cleanup::list(cwd, &[], &[]).unwrap();
        let blocker = "Contains the worktree `nested`. Remove it first.";
        assert_eq!(after.worktrees.len(), 2);
        let (parent, inner): (Vec<_>, Vec<_>) = after
            .worktrees
            .into_iter()
            .partition(|t| t.branch.as_deref() == Some("parent"));
        assert_eq!(inner[0].branch.as_deref(), Some("nested"));
        let parent = parent.into_iter().next().unwrap();
        assert_eq!(parent.blocker.as_deref(), Some(blocker));

        let request = worktree_cleanup::WorktreeRemoval {
            path: parent.path,
            branch: parent.branch,
            head: parent.head,
            discard_changes: true,
            delete_branch: false,
            changed: parent.changed,
            untracked: parent.untracked,
            ignored: parent.ignored,
        };
        assert_eq!(
            worktree_cleanup::remove(cwd, &request, &[], &[])
                .unwrap_err()
                .to_string(),
            blocker
        );
        assert_eq!(
            std::fs::read_to_string(nested.join("draft")).unwrap(),
            "uncommitted work"
        );
    }

    #[test]
    fn exclude_updated_once() {
        let dir = repo();
        let cwd = dir.path().to_string_lossy().to_string();
        Git.create(
            &cwd,
            &WorktreeOpts {
                branch: "a".into(),
                base: None,
                path: None,
            },
        )
        .unwrap();
        Git.create(
            &cwd,
            &WorktreeOpts {
                branch: "b".into(),
                base: None,
                path: None,
            },
        )
        .unwrap();
        let exclude = std::fs::read_to_string(dir.path().join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.matches(".aura-worktrees/").count(), 1, "{exclude}");
        // not a repo
        let other = tempfile::tempdir().unwrap();
        assert!(Git
            .create(
                &other.path().to_string_lossy(),
                &WorktreeOpts {
                    branch: "z".into(),
                    base: None,
                    path: None
                }
            )
            .is_err());
    }

    #[test]
    fn status_diff_commit_log() {
        let dir = repo();
        let cwd = dir.path().to_string_lossy().to_string();
        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git(&cwd, &["add", "a.txt"]).unwrap();
        git(&cwd, &["commit", "-q", "-m", "add a"]).unwrap();
        std::fs::write(dir.path().join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.path().join("new.txt"), "fresh\n").unwrap();

        let st = ops::status(&cwd).unwrap();
        let a = st.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!((a.staged, a.unstaged), (' ', 'M'));
        let n = st.iter().find(|f| f.path == "new.txt").unwrap();
        assert_eq!((n.staged, n.unstaged), ('?', '?'));

        let d = ops::diff(&cwd, &ops::DiffOpts::default()).unwrap();
        assert!(d.contains("+two"), "{d}");
        assert!(d.contains("+fresh"), "{d}");
        assert!(d.contains("new.txt"), "{d}");

        let only = ops::diff(
            &cwd,
            &ops::DiffOpts {
                path: Some("a.txt".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(only.contains("+two") && !only.contains("fresh"), "{only}");

        let stat = ops::diff_stat(&cwd, None).unwrap();
        let s = stat.iter().find(|s| s.path == "a.txt").unwrap();
        assert_eq!((s.added, s.deleted), (1, 0));

        let sha = ops::commit(&cwd, "second", true).unwrap();
        assert_eq!(sha.len(), 40);
        let log = ops::log(&cwd, 5).unwrap();
        assert_eq!(log[0].sha, sha);
        assert_eq!(log[0].subject, "second");
        assert_eq!(log[0].author, "Test");
        assert!(ops::status(&cwd).unwrap().is_empty());

        let base_diff = ops::diff(
            &cwd,
            &ops::DiffOpts {
                base: Some("HEAD~1".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(base_diff.contains("+fresh"));
        let staged = ops::diff(
            &cwd,
            &ops::DiffOpts {
                staged: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(staged.is_empty());
    }

    #[test]
    fn branches_and_root() {
        let dir = repo();
        let cwd = dir.path().to_string_lossy().to_string();
        git(&cwd, &["branch", "other"]).unwrap();
        let mut b = ops::branches(&cwd).unwrap();
        b.sort();
        assert_eq!(b, vec!["main".to_string(), "other".to_string()]);
        assert_eq!(
            ops::repo_root(&cwd).unwrap().unwrap(),
            canonical(dir.path())
        );
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        assert_eq!(
            ops::main_repo_root(&dir.path().join("sub").to_string_lossy())
                .unwrap()
                .unwrap(),
            canonical(dir.path())
        );
        let wt = Git
            .create(
                &cwd,
                &WorktreeOpts {
                    branch: "wt".into(),
                    base: None,
                    path: None,
                },
            )
            .unwrap();
        assert_eq!(
            ops::main_repo_root(&wt.path).unwrap().unwrap(),
            canonical(dir.path()),
            "a linked worktree belongs to its main repository"
        );
        assert_eq!(Git.repo_root(&wt.path), Some(canonical(dir.path())));
        let none = tempfile::tempdir().unwrap();
        assert_eq!(
            ops::repo_root(&none.path().to_string_lossy()).unwrap(),
            None
        );
        assert_eq!(Git.repo_root(&none.path().to_string_lossy()), None);
        // diff with no HEAD (fresh repo) falls back
        let fresh = tempfile::tempdir().unwrap();
        let fcwd = fresh.path().to_string_lossy().to_string();
        git(&fcwd, &["init", "-q"]).unwrap();
        std::fs::write(fresh.path().join("x.txt"), "x\n").unwrap();
        let d = ops::diff(&fcwd, &ops::DiffOpts::default()).unwrap();
        assert!(d.contains("+x"), "{d}");
    }
}
