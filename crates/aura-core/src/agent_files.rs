//! The global instruction files the agent CLIs read themselves, in every
//! session, also outside Aura: `~/.claude/CLAUDE.md`, Codex's `AGENTS.md`
//! and so on. Only the fixed files listed here can be read or written.
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use ts_rs::TS;

/// One agent's global instruction file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentFile {
    /// Which of the fixed files it is, such as `claude` or `codex-override`.
    pub id: String,
    /// The installed agents that read it.
    pub agents: Vec<String>,
    pub path: String,
    pub exists: bool,
    /// Its text; empty when it does not exist.
    pub content: String,
    /// What else to know about it, such as who else reads it.
    pub note: Option<String>,
}

/// The outcome of saving a file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentFileSaved {
    /// False when the file changed on disk since it was loaded, and nothing
    /// was written.
    pub saved: bool,
    /// The file as it now is on disk.
    pub file: AgentFile,
}

/// Where the agents look, from the environment.
#[derive(Debug, Clone)]
pub struct Env {
    pub home: PathBuf,
    /// `$CODEX_HOME` when absolute, else `~/.codex`.
    pub codex_home: PathBuf,
    /// `$XDG_CONFIG_HOME` when absolute, else `~/.config`.
    pub config: PathBuf,
}

impl Env {
    pub fn from_process() -> Option<Self> {
        let home = dirs::home_dir()?;
        // A relative one would depend on the daemon's working directory.
        let var = |k: &str| {
            std::env::var_os(k)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
        };
        Some(Self {
            codex_home: var("CODEX_HOME").unwrap_or_else(|| home.join(".codex")),
            config: var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")),
            home,
        })
    }
}

struct Known {
    id: &'static str,
    /// Agent keys (`claude`, `codex`, `acp:<id>`) that read it.
    agents: &'static [&'static str],
    path: PathBuf,
    /// Listed only while it exists.
    optional: bool,
    note: Option<&'static str>,
}

/// Checked against the CLIs: Codex reads `AGENTS.override.md` in its home
/// instead of `AGENTS.md` while it exists; Antigravity (`agy`) reads Gemini
/// CLI's `~/.gemini/GEMINI.md`, `~/.gemini/AGENTS.md` and their
/// `~/.gemini/config/` counterparts; OpenCode reads `AGENTS.md` in its
/// config directory.
fn known(env: &Env) -> Vec<Known> {
    let gemini = env.home.join(".gemini");
    let k = |id, agents, path, optional, note| Known {
        id,
        agents,
        path,
        optional,
        note,
    };
    vec![
        k(
            "claude",
            &["claude"],
            env.home.join(".claude/CLAUDE.md"),
            false,
            None,
        ),
        k(
            "codex",
            &["codex"],
            env.codex_home.join("AGENTS.md"),
            false,
            None,
        ),
        k(
            "codex-override",
            &["codex"],
            env.codex_home.join("AGENTS.override.md"),
            true,
            Some("Codex reads this file instead of AGENTS.md while it exists."),
        ),
        k(
            "gemini",
            &["acp:gemini", "acp:antigravity"],
            gemini.join("GEMINI.md"),
            false,
            Some("Gemini CLI and Antigravity both read this file."),
        ),
        k(
            "antigravity-agents",
            &["acp:antigravity"],
            gemini.join("AGENTS.md"),
            true,
            Some("Antigravity reads this file besides GEMINI.md."),
        ),
        k(
            "antigravity-config-gemini",
            &["acp:antigravity"],
            gemini.join("config/GEMINI.md"),
            true,
            Some("Antigravity reads this file besides ~/.gemini/GEMINI.md."),
        ),
        k(
            "antigravity-config-agents",
            &["acp:antigravity"],
            gemini.join("config/AGENTS.md"),
            true,
            Some("Antigravity reads this file besides ~/.gemini/GEMINI.md."),
        ),
        k(
            "opencode",
            &["acp:opencode"],
            env.config.join("opencode/AGENTS.md"),
            false,
            Some("With its Claude Code compatibility on, OpenCode also reads ~/.claude/CLAUDE.md."),
        ),
    ]
}

fn read(path: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("read {}", path.display())),
    }
}

fn view(k: &Known, installed: &[(String, String)], content: Option<String>) -> AgentFile {
    let agents: Vec<String> = installed
        .iter()
        .filter(|(key, _)| k.agents.contains(&key.as_str()))
        .map(|(_, name)| name.clone())
        .collect();
    AgentFile {
        id: k.id.into(),
        agents,
        path: k.path.to_string_lossy().into_owned(),
        exists: content.is_some(),
        content: content.unwrap_or_default(),
        note: k.note.map(Into::into),
    }
}

/// The files of the `installed` agents, as (agent key, name), in order.
pub fn list(env: &Env, installed: &[(String, String)]) -> Result<Vec<AgentFile>> {
    let mut out = vec![];
    for k in known(env) {
        if !k
            .agents
            .iter()
            .any(|a| installed.iter().any(|(key, _)| key == a))
        {
            continue;
        }
        // Checked as for a save: never a FIFO, nor another user's file.
        let content = match resolve(&k.path).and_then(|p| read(&p)) {
            Ok(c) => c,
            Err(e) => {
                out.push(AgentFile {
                    content: String::new(),
                    exists: true,
                    note: Some(format!("Cannot be shown or saved: {e:#}")),
                    ..view(&k, installed, None)
                });
                continue;
            }
        };
        if k.optional && content.is_none() {
            continue;
        }
        out.push(view(&k, installed, content));
    }
    Ok(out)
}

/// Save file `id` with `content`, creating it and its directory if missing.
/// Unless `force`, nothing is written when the file on disk is no longer
/// `expected` (`None`: it did not exist). Symlinks are followed, as dotfiles
/// setups use them, to a regular file of the user's own or to none yet;
/// the file is written atomically, one save at a time.
pub fn write(
    env: &Env,
    installed: &[(String, String)],
    id: &str,
    content: &str,
    expected: Option<&str>,
    force: bool,
) -> Result<AgentFileSaved> {
    let Some(k) = known(env).into_iter().find(|k| k.id == id) else {
        bail!("unknown agent instruction file `{id}`");
    };
    // One save at a time, whatever the file: two ids may lead to one target.
    static SAVING: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
    let _saving = SAVING.lock();
    let target = resolve(&k.path)?;
    let current = read(&target)?;
    if !force && current.as_deref() != expected {
        return Ok(AgentFileSaved {
            saved: false,
            file: view(&k, installed, current),
        });
    }
    let dir = target.parent().context("the file has no directory")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    if !std::fs::metadata(dir).is_ok_and(|m| m.is_dir()) {
        bail!("{} is not a directory", dir.display());
    }
    replace(&target, content.as_bytes()).with_context(|| format!("save {}", target.display()))?;
    Ok(AgentFileSaved {
        saved: true,
        file: view(&k, installed, Some(content.to_string())),
    })
}

/// Where `path` leads through its symlinks, when that is a regular file owned
/// by this user, or nothing yet.
fn resolve(path: &Path) -> Result<PathBuf> {
    let mut p = path.to_path_buf();
    for _ in 0..40 {
        let m = match std::fs::symlink_metadata(&p) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(p),
            Err(e) => return Err(e).with_context(|| format!("read {}", p.display())),
        };
        if m.file_type().is_symlink() {
            let to = std::fs::read_link(&p).with_context(|| format!("follow {}", p.display()))?;
            p = match p.parent() {
                Some(dir) if to.is_relative() => dir.join(to),
                _ => to,
            };
            continue;
        }
        if !m.is_file() {
            bail!("{} is not a regular file", p.display());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // SAFETY: geteuid cannot fail and touches no memory.
            if m.uid() != unsafe { libc::geteuid() } {
                bail!("{} belongs to another user", p.display());
            }
        }
        return Ok(p);
    }
    bail!("{} has too many links", path.display())
}

/// Write `path` whole or not at all: into a new file beside it, readable by
/// this user only until it has `path`'s permissions, then renamed over it.
fn replace(path: &Path, content: &[u8]) -> std::io::Result<()> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".{name}.aura-{}-{n}.tmp", std::process::id()));
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
    let mut f = open.open(&tmp)?;
    let result = (|| {
        match std::fs::metadata(path) {
            Ok(m) => f.set_permissions(m.permissions())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        f.write_all(content)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_the_installed_agents_files_and_saves_only_known_ones_safely() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env {
            home: dir.path().into(),
            codex_home: dir.path().join(".codex"),
            config: dir.path().join(".config"),
        };
        let installed: Vec<(String, String)> = [
            ("claude", "Claude Code"),
            ("acp:gemini", "Gemini CLI"),
            ("acp:antigravity", "Antigravity"),
        ]
        .map(|(k, n)| (k.to_string(), n.to_string()))
        .into();
        let files = list(&env, &installed).unwrap();
        assert_eq!(
            files.iter().map(|f| f.id.as_str()).collect::<Vec<_>>(),
            ["claude", "gemini"],
            "Codex and OpenCode are not installed; optional files do not exist"
        );
        assert_eq!(
            files[1].note.as_deref(),
            Some("Gemini CLI and Antigravity both read this file.")
        );

        // Created with its directory; a stale save writes nothing.
        let saved = write(&env, &installed, "claude", "Be brief.", None, false).unwrap();
        assert!(saved.saved && saved.file.exists);
        let path = dir.path().join(".claude/CLAUDE.md");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "Be brief.");
        let stale = write(&env, &installed, "claude", "Mine.", Some("Old."), false).unwrap();
        assert!(!stale.saved);
        assert_eq!(stale.file.content, "Be brief.");
        assert!(
            write(&env, &installed, "claude", "Mine.", Some("Old."), true)
                .unwrap()
                .saved
        );
        assert!(write(&env, &installed, "../../etc/passwd", "x", None, true).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_directory_or_a_non_regular_file_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let env = Env {
            home: dir.path().into(),
            codex_home: dir.path().join(".codex"),
            config: dir.path().join(".config"),
        };
        let claude = dir.path().join(".claude");
        std::fs::create_dir_all(&claude).unwrap();
        let file = claude.join("CLAUDE.md");
        for target in [dir.path().join("elsewhere"), PathBuf::from("/dev/null")] {
            std::fs::create_dir_all(dir.path().join("elsewhere")).unwrap();
            let _ = std::fs::remove_file(&file);
            std::os::unix::fs::symlink(&target, &file).unwrap();
            let err = write(&env, &[], "claude", "x", None, true).unwrap_err();
            assert!(err.to_string().contains("not a regular file"), "{err:#}");
        }
        // A link to a file not made yet is followed: the file is made there.
        let _ = std::fs::remove_file(&file);
        let real = dir.path().join("dotfiles/CLAUDE.md");
        std::os::unix::fs::symlink(&real, &file).unwrap();
        assert!(write(&env, &[], "claude", "x", None, false).unwrap().saved);
        assert_eq!(std::fs::read_to_string(real).unwrap(), "x");
    }
}
