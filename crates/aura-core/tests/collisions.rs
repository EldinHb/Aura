//! Collision detection between two worktrees of one repository, with git.

use aura_core::collisions::{self as co, CollisionSeverity, LineRange};
use std::path::Path;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(["-c", "user.email=t@t", "-c", "user.name=t"])
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

fn lines(n: usize, change: &[(usize, &str)]) -> String {
    (1..=n)
        .map(|i| {
            change
                .iter()
                .find(|(l, _)| *l == i)
                .map(|(_, t)| t.to_string())
                .unwrap_or(format!("line {i}"))
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

#[tokio::test]
async fn same_file_overlapping_hunks_and_conflicts_are_told_apart() {
    let tmp = tempfile::tempdir().unwrap();
    let main = tmp.path().join("main");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    for f in ["far.txt", "near.txt", "clash.txt", "alone.txt"] {
        std::fs::write(main.join(f), lines(40, &[])).unwrap();
    }
    git(&main, &["add", "."]);
    git(&main, &["commit", "-qm", "base"]);
    let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
    git(
        &main,
        &["worktree", "add", "-q", "-b", "a", a.to_str().unwrap()],
    );
    git(
        &main,
        &["worktree", "add", "-q", "-b", "b", b.to_str().unwrap()],
    );

    // Committed: far apart, near each other, and the same line.
    std::fs::write(a.join("far.txt"), lines(40, &[(2, "A")])).unwrap();
    std::fs::write(b.join("far.txt"), lines(40, &[(30, "B")])).unwrap();
    std::fs::write(a.join("near.txt"), lines(40, &[(10, "A")])).unwrap();
    std::fs::write(b.join("near.txt"), lines(40, &[(12, "B")])).unwrap();
    std::fs::write(a.join("clash.txt"), lines(40, &[(5, "A")])).unwrap();
    std::fs::write(b.join("clash.txt"), lines(40, &[(5, "B")])).unwrap();
    std::fs::write(a.join("alone.txt"), lines(40, &[(1, "A")])).unwrap();
    git(&a, &["commit", "-qam", "a"]);
    git(&b, &["commit", "-qam", "b"]);
    // Uncommitted on both sides, same line: overlapping, never a conflict
    // (merge-tree only sees commits).
    std::fs::write(main.join("dirty.txt"), "x\n").unwrap();
    git(&main, &["add", "dirty.txt"]);
    git(&main, &["commit", "-qm", "dirty file"]);
    git(&a, &["merge", "-q", "main"]);
    git(&b, &["merge", "-q", "main"]);
    std::fs::write(a.join("dirty.txt"), "a\n").unwrap();
    std::fs::write(b.join("dirty.txt"), "b\n").unwrap();

    let base = co::default_base(&a).await.unwrap();
    // What the restricted reader reports in the app.
    let dirty = |d: &Path| {
        let out = Command::new("git")
            .args(["status", "--porcelain", "--untracked-files=all"])
            .current_dir(d)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| l[3..].to_string())
            .collect()
    };
    let (sa, sb) = (
        co::side(&a, &base, dirty(&a)).await.unwrap(),
        co::side(&b, &base, dirty(&b)).await.unwrap(),
    );
    let files = co::compare(&a, &sa, &b, &sb).await.unwrap();
    let sev = |p: &str| files.iter().find(|f| f.path == p).map(|f| f.severity);
    assert_eq!(sev("far.txt"), Some(CollisionSeverity::SameFile));
    assert_eq!(sev("near.txt"), Some(CollisionSeverity::OverlappingHunks));
    assert_eq!(sev("clash.txt"), Some(CollisionSeverity::Conflict));
    assert_eq!(sev("dirty.txt"), Some(CollisionSeverity::OverlappingHunks));
    assert_eq!(sev("alone.txt"), None, "only one side changes it");
    let clash = files.iter().find(|f| f.path == "clash.txt").unwrap();
    assert_eq!(clash.a_lines, [LineRange { start: 5, end: 5 }]);
    assert_eq!(clash.b_lines, [LineRange { start: 5, end: 5 }]);
}
