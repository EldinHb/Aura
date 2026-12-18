//! Running git on an agent's repository for the Airlock and collision checks.
//!
//! The repository is the agent's, so what its config can make git run is
//! turned off (fsmonitor, hooks, the `ext` transport, pagers, prompts), and
//! every call has a deadline after which the process is killed.

use anyhow::{anyhow, bail, Result};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

/// The usual deadline of one git call.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// The Airlock's own variables in an agent's environment: never passed on to
/// what Aura runs itself, so a confirmed push is real.
pub const AGENT_ENV: &[&str] = &[
    "GIT_CONFIG_COUNT",
    "AURA_AIRLOCK",
    "AURA_AIRLOCK_GIT_CONFIG_BASE",
    "AURA_SESSION_ID",
];

/// Settings that make git run a command of the repository's choosing.
pub const HARDENING: &[&str] = &[
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "protocol.ext.allow=never",
    "-c",
    "core.pager=cat",
    "-c",
    "credential.interactive=never",
];

/// What a git call printed and how it ended.
#[derive(Debug, Clone)]
pub struct Out {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// Run `git <args>` in `dir`, hardened, within `timeout`.
pub async fn run(dir: &Path, args: &[&str], timeout: Duration) -> Result<Out> {
    let mut cmd = tokio::process::Command::new(git_binary());
    cmd.args(HARDENING)
        .arg("--no-optional-locks")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for v in AGENT_ENV {
        cmd.env_remove(v);
    }
    crate::process::hide_window_tokio(&mut cmd);
    let child = crate::process::spawn_tokio(&mut cmd).map_err(|e| anyhow!("git: {e}"))?;
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| {
            anyhow!(
                "git {} timed out after {}s",
                args.first().unwrap_or(&""),
                timeout.as_secs()
            )
        })??;
    Ok(Out {
        code: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// `git <args>` that must succeed; its trimmed output.
pub async fn text(dir: &Path, args: &[&str]) -> Result<String> {
    let out = run(dir, args, TIMEOUT).await?;
    if !out.ok() {
        bail!(
            "git {}: {}",
            args.join(" "),
            out.stderr.lines().next().unwrap_or("failed")
        );
    }
    Ok(out.stdout.trim().to_string())
}

/// `git <args>`'s trimmed output, or None when it fails.
pub async fn opt(dir: &Path, args: &[&str]) -> Option<String> {
    text(dir, args).await.ok().filter(|s| !s.is_empty())
}

/// The git the daemon uses: the one on its PATH.
pub fn git_binary() -> String {
    crate::which::find_binary("git", "AURA_GIT_BIN", &[]).unwrap_or_else(|| "git".into())
}
