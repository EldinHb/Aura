//! Running git and gh for the Airlock and the collision check, without
//! letting an agent's repository choose what runs.
//!
//! - **Trusted tools.** `git` and `gh` are absolute paths resolved once from
//!   the daemon's PATH ([`Tool`], [`tools`]); never what a command names.
//! - **Agent repositories are only read**, for refs and config values
//!   ([`repo`]): with no system or global config, hooks, fsmonitor, pagers
//!   and prompts off, a deadline and an output cap.
//! - **Everything else runs in a shadow** ([`Shadow`]): a bare repository Aura
//!   makes in a temporary folder whose object store borrows the agent's
//!   (`objects/info/alternates`), with empty config. Logs, diffs, merges,
//!   `ls-remote` and confirmed pushes run there, so no filter, driver,
//!   `sshCommand`, credential helper, URL rewrite or push URL of the agent's
//!   repository applies. Credentials and SSH come from the user's own global
//!   and system config, read at daemon start ([`trusted_overrides`]), and
//!   only https and ssh transports are allowed.

use anyhow::{anyhow, bail, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::AsyncReadExt;

/// The usual deadline of one git call.
pub const TIMEOUT: Duration = Duration::from_secs(5);
/// Output kept from one call; more is an error.
pub const MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// The Airlock's own variables in an agent's environment: never passed on to
/// what Aura runs itself, so a confirmed push is real.
pub const AGENT_ENV: &[&str] = &[
    "GIT_CONFIG_COUNT",
    "AURA_AIRLOCK",
    "AURA_AIRLOCK_GIT_CONFIG_BASE",
    "AURA_SESSION_ID",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_EXEC_PATH",
    "GIT_ASKPASS",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_PROXY_COMMAND",
    "GIT_EXTERNAL_DIFF",
];

/// What turns off what a repository's config can make git run, and every
/// transport: reads in an agent's repository never reach a network.
pub const HARDENING: &[&str] = &[
    "-c",
    "core.fsmonitor=",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.pager=cat",
    "-c",
    "credential.interactive=never",
    "-c",
    "log.showSignature=false",
    "-c",
    "protocol.allow=never",
];
/// The transports a shadow may use for `ls-remote` and confirmed pushes.
const NETWORK: &[&str] = &[
    "-c",
    "protocol.https.allow=always",
    "-c",
    "protocol.ssh.allow=always",
];

/// The programs Aura runs for the Airlock: a closed set, resolved to trusted
/// absolute paths, never taken from a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tool {
    Git,
    Gh,
}

/// The trusted paths of [`Tool`]s and the user's own git settings.
#[derive(Debug, Clone, Default)]
pub struct Tools {
    pub git: Option<PathBuf>,
    pub gh: Option<PathBuf>,
    /// `-c key=value` pairs for credentials, SSH and HTTP from the user's
    /// global and system git config (never a repository's).
    pub overrides: Vec<(String, String)>,
    /// Local paths may be push destinations (tests only).
    pub allow_local_remotes: bool,
}

static TOOLS: OnceLock<parking_lot::RwLock<Tools>> = OnceLock::new();

fn cell() -> &'static parking_lot::RwLock<Tools> {
    TOOLS.get_or_init(|| parking_lot::RwLock::new(resolve_tools()))
}

/// Resolve the trusted tools now (at daemon start, after the PATH is the
/// user's login PATH).
pub fn init() {
    *cell().write() = resolve_tools();
}

/// The trusted tools.
pub fn tools() -> Tools {
    cell().read().clone()
}

/// Replace the trusted tools; for tests.
#[doc(hidden)]
pub fn set_tools(tools: Tools) {
    *cell().write() = tools;
}

fn resolve_tools() -> Tools {
    let find = |name: &str| {
        crate::which::find_binary(name, "", &[])
            .map(PathBuf::from)
            .and_then(|p| std::fs::canonicalize(p).ok())
            .filter(|p| p.is_absolute() && p.is_file())
    };
    let git = find("git");
    let overrides = git.as_deref().map(trusted_overrides).unwrap_or_default();
    Tools {
        git,
        gh: find("gh"),
        overrides,
        // For checks against a local bare repository only: set in the
        // daemon's own environment, which agents cannot change.
        allow_local_remotes: std::env::var("AURA_AIRLOCK_TEST_LOCAL_REMOTES").as_deref() == Ok("1"),
    }
}

/// Credential, SSH and HTTP settings from the user's global and system git
/// config, read from outside any repository.
pub fn trusted_overrides(git: &Path) -> Vec<(String, String)> {
    let mut out = vec![];
    for scope in ["--system", "--global"] {
        let res = std::process::Command::new(git)
            .args([
                "config",
                scope,
                "-z",
                "--get-regexp",
                r"^(credential\.|http\.|core\.sshcommand$)",
            ])
            .current_dir(std::env::temp_dir())
            .env_remove("GIT_DIR")
            .env_remove("GIT_CONFIG_GLOBAL")
            .env_remove("GIT_CONFIG_COUNT")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let Ok(o) = res else { continue };
        for entry in String::from_utf8_lossy(&o.stdout).split('\0') {
            if let Some((k, v)) = entry.split_once('\n') {
                out.push((k.to_string(), v.to_string()));
            }
        }
    }
    out
}

fn tool_path(tool: Tool) -> Result<PathBuf> {
    let t = tools();
    match tool {
        Tool::Git => t.git,
        Tool::Gh => t.gh,
    }
    .ok_or_else(|| anyhow!("{tool:?} was not found on the daemon's PATH").context("trusted tool"))
}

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

/// The empty global config every Aura git call reads instead of the user's.
fn empty_config() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from("NUL")
    } else {
        PathBuf::from("/dev/null")
    }
}

/// A command for a trusted tool, with the agent's and the user's git config
/// out of the way.
fn command(tool: Tool) -> Result<tokio::process::Command> {
    let mut cmd = tokio::process::Command::new(tool_path(tool)?);
    for v in AGENT_ENV {
        cmd.env_remove(v);
    }
    for (k, _) in std::env::vars() {
        if k.starts_with("GIT_CONFIG_KEY_") || k.starts_with("GIT_CONFIG_VALUE_") {
            cmd.env_remove(k);
        }
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", empty_config())
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        // A partial clone never fetches what it lacks behind Aura's back.
        .env("GIT_NO_LAZY_FETCH", "1")
        // The host and repository are always named on the command line;
        // nothing in the environment may point gh elsewhere.
        .env_remove("GH_HOST")
        .env_remove("GH_REPO")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::process::hide_window_tokio(&mut cmd);
    Ok(cmd)
}

/// Run `cmd` within `timeout`, keeping at most [`MAX_OUTPUT`] of each stream.
async fn finish(mut cmd: tokio::process::Command, timeout: Duration, what: &str) -> Result<Out> {
    let mut child = crate::process::spawn_tokio(&mut cmd).map_err(|e| anyhow!("{what}: {e}"))?;
    let mut stdout = child.stdout.take().context("stdout")?;
    let mut stderr = child.stderr.take().context("stderr")?;
    let work = async {
        let (mut o, mut e) = (vec![], vec![]);
        let cap = MAX_OUTPUT as u64 + 1;
        let mut so = (&mut stdout).take(cap);
        let mut se = (&mut stderr).take(cap);
        let (a, b) = tokio::join!(so.read_to_end(&mut o), se.read_to_end(&mut e));
        a?;
        b?;
        if o.len() > MAX_OUTPUT || e.len() > MAX_OUTPUT {
            bail!("{what}: more than {MAX_OUTPUT} bytes of output");
        }
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>(Out {
            code: status.code(),
            stdout: String::from_utf8_lossy(&o).into_owned(),
            stderr: String::from_utf8_lossy(&e).into_owned(),
        })
    };
    tokio::time::timeout(timeout, work)
        .await
        .map_err(|_| anyhow!("{what} timed out after {}s", timeout.as_secs()))?
}

/// Read from an agent's repository at `dir`: refs, config values, object
/// ids. Nothing that diffs, logs, merges or talks to a remote.
pub async fn repo(dir: &Path, args: &[&str]) -> Result<Out> {
    let mut cmd = command(Tool::Git)?;
    cmd.args(HARDENING)
        .arg("--no-optional-locks")
        .args(args)
        .current_dir(dir);
    finish(
        cmd,
        TIMEOUT,
        &format!("git {}", args.first().unwrap_or(&"")),
    )
    .await
}

/// [`repo`] that must succeed; its trimmed output.
pub async fn text(dir: &Path, args: &[&str]) -> Result<String> {
    let out = repo(dir, args).await?;
    if !out.ok() {
        bail!(
            "git {}: {}",
            args.join(" "),
            out.stderr.lines().next().unwrap_or("failed")
        );
    }
    Ok(out.stdout.trim().to_string())
}

/// [`repo`]'s trimmed output, or None when it fails.
pub async fn opt(dir: &Path, args: &[&str]) -> Option<String> {
    text(dir, args).await.ok().filter(|s| !s.is_empty())
}

/// A bare repository of Aura's that reads an agent repository's objects and
/// none of its config. Removed when dropped.
pub struct Shadow {
    dir: PathBuf,
}

impl Shadow {
    /// The shadow of the repository `dir` is in.
    pub async fn of(dir: &Path) -> Result<Shadow> {
        let common = text(
            dir,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .await?;
        let objects = std::fs::canonicalize(Path::new(&common).join("objects"))
            .with_context(|| format!("the object store of {}", dir.display()))?;
        Self::with_objects(&objects).await
    }

    /// A shadow with no objects of its own, for `ls-remote`.
    pub async fn empty() -> Result<Shadow> {
        Self::with_objects(Path::new("")).await
    }

    async fn with_objects(objects: &Path) -> Result<Shadow> {
        let dir = std::env::temp_dir().join(format!("aura-airlock-{}", crate::new_id()));
        // Aura's own: only the user may read it (it can hold an API input).
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;
        let shadow = Shadow { dir };
        let mut cmd = command(Tool::Git)?;
        cmd.args(["init", "-q", "--bare"])
            .arg(&shadow.dir)
            .current_dir(&shadow.dir);
        let out = finish(cmd, TIMEOUT, "git init").await?;
        if !out.ok() {
            bail!("git init: {}", out.stderr.trim());
        }
        if !objects.as_os_str().is_empty() {
            std::fs::write(
                shadow.dir.join("objects/info/alternates"),
                format!("{}\n", objects.display()),
            )?;
        }
        Ok(shadow)
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    fn cmd(&self, network: bool) -> Result<tokio::process::Command> {
        let mut cmd = command(Tool::Git)?;
        cmd.env("GIT_DIR", &self.dir)
            .current_dir(&self.dir)
            .args(HARDENING);
        if network {
            cmd.args(NETWORK);
            if tools().allow_local_remotes {
                cmd.args(["-c", "protocol.file.allow=always"]);
            }
            // The user's credentials and SSH, from their own config.
            cmd.args(["-c", "credential.helper=", "-c", "core.sshCommand=ssh"]);
            for (k, v) in tools().overrides {
                cmd.arg("-c").arg(format!("{k}={v}"));
            }
        }
        Ok(cmd)
    }

    /// `git <args>` here, offline.
    pub async fn run(&self, args: &[&str]) -> Result<Out> {
        let mut cmd = self.cmd(false)?;
        cmd.args(args);
        finish(
            cmd,
            TIMEOUT,
            &format!("git {}", args.first().unwrap_or(&"")),
        )
        .await
    }

    /// [`Shadow::run`] that must succeed; its trimmed output.
    pub async fn text(&self, args: &[&str]) -> Result<String> {
        let out = self.run(args).await?;
        if !out.ok() {
            bail!(
                "git {}: {}",
                args.join(" "),
                out.stderr.lines().next().unwrap_or("failed")
            );
        }
        Ok(out.stdout.trim().to_string())
    }

    /// `git <args>` here, talking to a remote (`ls-remote`, `push`).
    pub async fn network(&self, args: &[String], timeout: Duration) -> Result<Out> {
        let mut cmd = self.cmd(true)?;
        cmd.args(args);
        finish(
            cmd,
            timeout,
            &format!("git {}", args.first().map(String::as_str).unwrap_or("")),
        )
        .await
    }
}

impl Drop for Shadow {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Run the trusted `gh` with `args` in an empty folder of Aura's, with the
/// user's environment minus the agent's.
pub async fn gh(args: &[String], timeout: Duration) -> Result<Out> {
    let shadow = Shadow::empty().await?;
    let mut cmd = command(Tool::Gh)?;
    cmd.args(args).current_dir(shadow.path());
    finish(cmd, timeout, "gh").await
}

/// Whether `url` may be a push destination: https or ssh (a local path only
/// in tests), without a password in it.
pub fn check_url(url: &str) -> Result<()> {
    let lower = url.to_ascii_lowercase();
    let scp = !lower.contains("://")
        && url
            .split_once(':')
            .is_some_and(|(h, _)| h.contains('@') && !h.contains('/'));
    let ok = lower.starts_with("https://")
        || lower.starts_with("ssh://")
        || scp
        || (tools().allow_local_remotes && (url.starts_with('/') || lower.starts_with("file://")));
    if !ok {
        bail!("Aura's airlock pushes over https or ssh only, not to {url}");
    }
    if let Some(rest) = lower.strip_prefix("https://") {
        let auth = rest.split('/').next().unwrap_or("");
        if auth.contains('@') && auth.split('@').next().is_some_and(|u| u.contains(':')) {
            bail!("the remote URL holds a password; Aura's airlock does not push with credentials in a URL");
        }
    }
    Ok(())
}
