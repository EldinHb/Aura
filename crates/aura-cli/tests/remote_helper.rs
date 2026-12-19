//! `git-remote-aura-airlock` under real git: every push of an agent goes
//! through it. Here no daemon can be reached (as in Codex's sandbox), so the
//! push fails and the helper prints the stage request for Aura to pick up.

use std::path::Path;
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> std::process::Output {
    Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap()
}

#[cfg(unix)]
#[test]
fn a_push_through_the_redirect_is_held_and_reported_for_staging() {
    use aura_core::airlock::{self as al, AirlockSource};
    let tmp = tempfile::tempdir().unwrap();
    let (remote, work, bin, data) = (
        tmp.path().join("remote.git"),
        tmp.path().join("work"),
        tmp.path().join("bin"),
        tmp.path().join("data"),
    );
    for d in [&work, &bin, &data] {
        std::fs::create_dir_all(d).unwrap();
    }
    assert!(git(
        tmp.path(),
        &["init", "-q", "--bare", remote.to_str().unwrap()]
    )
    .status
    .success());
    for args in [
        &["init", "-q", "-b", "main"][..],
        &[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "init",
        ],
        &["remote", "add", "origin", remote.to_str().unwrap()],
    ] {
        assert!(git(&work, args).status.success());
    }
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_aura"), bin.join(al::REMOTE_HELPER)).unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let mut env: Vec<(String, String)> = vec![
        ("PATH".into(), path),
        ("AURA_DATA_DIR".into(), data.display().to_string()),
        ("AURA_SESSION_ID".into(), "s1".into()),
    ];
    // The redirect Aura puts in an agent's env, here for the local remote.
    let r = remote.display().to_string();
    env.extend([
        ("GIT_CONFIG_COUNT".into(), "1".into()),
        (
            "GIT_CONFIG_KEY_0".into(),
            format!("url.aura-airlock::{r}.pushInsteadOf"),
        ),
        ("GIT_CONFIG_VALUE_0".into(), r.clone()),
    ]);
    // Even through an absolute path to git.
    let git_bin = String::from_utf8(
        Command::new("sh")
            .args(["-c", "command -v git"])
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let out = Command::new(git_bin.trim())
        .args(["push", "--force", "origin", "main"])
        .current_dir(&work)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .envs(env)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success(), "{stderr}");
    assert!(stderr.contains("staged by Aura's airlock"), "{stderr}");
    // Nothing reached the remote.
    assert!(git(&remote, &["for-each-ref"]).stdout.is_empty());
    let reqs = al::markers_in(&stderr);
    assert_eq!(reqs.len(), 1, "{stderr}");
    assert_eq!(reqs[0].session_id, "s1");
    assert_eq!(reqs[0].source, AirlockSource::RemoteHelper);
    assert_eq!(
        reqs[0].argv,
        ["git", "push", "origin", "+refs/heads/main:refs/heads/main"]
    );
}

/// `aura` under the name `git` (as the Windows exe shims are): a non-push goes
/// to the real git with its arguments untouched; a push is held for staging.
#[cfg(unix)]
#[test]
fn aura_named_git_forwards_untouched_and_holds_a_push() {
    let tmp = tempfile::tempdir().unwrap();
    let (bin, data, work) = (
        tmp.path().join("bin"),
        tmp.path().join("data"),
        tmp.path().join("work"),
    );
    for d in [&bin, &data, &work] {
        std::fs::create_dir_all(d).unwrap();
    }
    assert!(git(&work, &["init", "-q", "-b", "main"]).status.success());
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_aura"), bin.join("git")).unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let run = |args: &[&str]| {
        Command::new(bin.join("git"))
            .args(args)
            .current_dir(&work)
            .env("PATH", &path)
            .env("AURA_DATA_DIR", &data)
            .env("AURA_SESSION_ID", "s1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap()
    };
    let out = run(&["-c", "x.y=a^b%c&d \"e\"", "config", "x.y"]);
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "a^b%c&d \"e\"");
    let out = run(&["push", "origin", "main"]);
    assert_eq!(out.status.code(), Some(aura_core::airlock::STAGED_EXIT));
    assert!(String::from_utf8_lossy(&out.stderr).contains(aura_core::airlock::MARKER));
}
