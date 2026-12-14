//! Which ACP agents exist: a built-in list of agents that speak ACP natively,
//! plus user-defined ones from `<data dir>/acp-agents.json`.
//!
//! ```json
//! { "agents": [
//!   { "id": "claude-acp", "name": "Claude (ACP bridge)", "command": ["claude-agent-acp"] },
//!   { "id": "gemini", "command": ["/opt/gemini/bin/gemini", "--acp"], "env": { "GEMINI_API_KEY": "..." } }
//! ] }
//! ```
//!
//! A custom entry with the id of a built-in replaces it, so a built-in's
//! command can be changed without renaming it.

use aura_core::AgentInfo;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub const CONFIG_FILE: &str = "acp-agents.json";

/// Launch commands as published in the ACP agent registry
/// (github.com/agentclientprotocol/registry). Only agents that speak ACP
/// natively are listed; bridges for other CLIs go in `acp-agents.json`.
const BUILTIN: &[(&str, &str, &[&str])] = &[
    ("gemini", "Gemini CLI", &["gemini", "--acp"]),
    ("antigravity", "Antigravity", &["agy", "acp"]),
    ("copilot", "GitHub Copilot", &["copilot", "--acp"]),
    ("opencode", "OpenCode", &["opencode", "acp"]),
    ("goose", "goose", &["goose", "acp"]),
    ("cursor", "Cursor", &["cursor-agent", "acp"]),
    ("qwen", "Qwen Code", &["qwen", "--acp"]),
    ("kimi", "Kimi CLI", &["kimi", "acp"]),
    ("vibe", "Mistral Vibe", &["vibe-acp"]),
    ("cline", "Cline", &["cline", "--acp"]),
    ("auggie", "Auggie", &["auggie", "--acp"]),
];

#[derive(Debug, Clone, PartialEq)]
pub struct AgentSpec {
    pub id: String,
    pub display_name: String,
    pub command: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// The command to sign in with, when configured. Empty: derived from the
    /// program for the built-ins, generic guidance otherwise.
    pub login: Vec<String>,
    pub source: &'static str,
}

/// An agent plus where its binary was found (None: not installed).
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedAgent {
    pub spec: AgentSpec,
    pub binary: Option<String>,
}

impl ResolvedAgent {
    pub fn info(&self) -> AgentInfo {
        AgentInfo {
            id: self.spec.id.clone(),
            display_name: self.spec.display_name.clone(),
            command: self.spec.command.clone(),
            available: self.binary.is_some(),
            binary: self.binary.clone(),
            source: self.spec.source.to_string(),
        }
    }
}

#[derive(Deserialize)]
struct ConfigFile {
    #[serde(default)]
    agents: Vec<ConfigAgent>,
}

#[derive(Deserialize)]
struct ConfigAgent {
    id: String,
    name: Option<String>,
    command: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    /// Shown to the user when the agent says it needs a sign-in.
    #[serde(default)]
    login: Vec<String>,
}

pub fn builtin() -> Vec<AgentSpec> {
    BUILTIN
        .iter()
        .map(|(id, name, cmd)| AgentSpec {
            id: id.to_string(),
            display_name: name.to_string(),
            command: cmd.iter().map(|s| s.to_string()).collect(),
            env: BTreeMap::new(),
            login: vec![],
            source: "builtin",
        })
        .collect()
}

/// Parse `acp-agents.json`. Entries without an id or command are rejected so
/// a typo is reported instead of silently producing an agent that cannot start.
pub fn parse_config(text: &str) -> Result<Vec<AgentSpec>, String> {
    let file: ConfigFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let mut out = vec![];
    for (i, a) in file.agents.into_iter().enumerate() {
        let id = a.id.trim().to_string();
        if id.is_empty() {
            return Err(format!("agents[{i}]: `id` is empty"));
        }
        if a.command
            .first()
            .map(|c| c.trim().is_empty())
            .unwrap_or(true)
        {
            return Err(format!(
                "agents[{i}] ({id}): `command` must start with the program to run"
            ));
        }
        if !a.login.is_empty() && a.login[0].trim().is_empty() {
            return Err(format!(
                "agents[{i}] ({id}): `login` must start with the program to run"
            ));
        }
        out.push(AgentSpec {
            display_name: a.name.unwrap_or_else(|| id.clone()),
            id,
            command: a.command,
            env: a.env,
            login: a.login,
            source: "custom",
        });
    }
    Ok(out)
}

/// Built-ins with custom entries applied: same id replaces, new ids append.
pub fn merge(builtin: Vec<AgentSpec>, custom: Vec<AgentSpec>) -> Vec<AgentSpec> {
    let mut out = builtin;
    for c in custom {
        match out.iter_mut().find(|a| a.id == c.id) {
            Some(slot) => *slot = c,
            None => out.push(c),
        }
    }
    out
}

/// Load every agent and locate its binary. A broken config file is logged and
/// skipped so it cannot take the built-ins down with it.
pub fn load(config: Option<&Path>) -> Vec<ResolvedAgent> {
    let custom = match config {
        Some(path) => match std::fs::read_to_string(path) {
            Ok(text) => parse_config(&text).unwrap_or_else(|e| {
                tracing::warn!("ignoring {}: {e}", path.display());
                vec![]
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => {
                tracing::warn!("cannot read {}: {e}", path.display());
                vec![]
            }
        },
        None => vec![],
    };
    merge(builtin(), custom)
        .into_iter()
        .map(|spec| ResolvedAgent {
            binary: resolve(&spec.command[0]),
            spec,
        })
        .collect()
}

/// How each built-in agent signs in, by the (lower-case, extension-less) name
/// of its program: the program to run instead of it (None: the same one) and
/// the arguments. An empty argument list means the agent signs in on its first
/// interactive start, so the bare launcher is the answer.
const LOGIN: &[(&str, Option<&str>, &[&str])] = &[
    ("agy", None, &["login"]),
    ("opencode", None, &["auth", "login"]),
    ("copilot", None, &["login"]),
    ("goose", None, &["configure"]),
    ("cursor-agent", None, &["login"]),
    ("kimi", None, &["login"]),
    // `vibe-acp` is the ACP server; the CLI that sets up its API key is `vibe`.
    ("vibe-acp", Some("vibe"), &["--setup"]),
    ("cline", None, &["auth"]),
    ("auggie", None, &["login"]),
    ("gemini", None, &[]),
    ("qwen", None, &[]),
];

/// The command that signs in to the agent started by `command`, from [`LOGIN`],
/// keeping the program exactly as configured (a path stays a path). When the
/// sign-in program differs from the configured one (`vibe-acp` → `vibe`), the
/// sibling in the same directory is used if `sibling_exists`, else whatever
/// `lookup` finds for the name, else there is no command to show.
fn builtin_login(
    command: &[String],
    sibling_exists: &dyn Fn(&str) -> bool,
    lookup: &dyn Fn(&str) -> Option<String>,
) -> Option<Vec<String>> {
    let program = command.first()?;
    let at = program.rfind(['/', '\\']).map_or(0, |i| i + 1);
    let (dir, file) = program.split_at(at);
    let lower = file.to_lowercase();
    let (name, ext) = [".exe", ".cmd"]
        .iter()
        .find_map(|e| {
            lower
                .strip_suffix(e)
                .map(|n| (n, &file[file.len() - e.len()..]))
        })
        .unwrap_or((lower.as_str(), ""));
    let (_, program_override, args) = LOGIN.iter().find(|(n, _, _)| *n == name)?;
    let launcher = match program_override {
        Some(other) => {
            let sibling = format!("{dir}{other}{ext}");
            if !dir.is_empty() && sibling_exists(&sibling) {
                sibling
            } else {
                lookup(other)?
            }
        }
        None => program.clone(),
    };
    Some(
        std::iter::once(launcher)
            .chain(args.iter().map(|a| a.to_string()))
            .collect(),
    )
}

/// The shell a command line is written for.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Shell {
    Posix,
    PowerShell,
}

impl Shell {
    fn host() -> Self {
        if cfg!(windows) {
            Shell::PowerShell
        } else {
            Shell::Posix
        }
    }
}

/// `argv` as one command line to paste into `shell`. Arguments made only of
/// safe characters stay as they are; anything else (including an empty
/// argument) is single-quoted, which neither shell expands. POSIX writes an
/// embedded `'` as `'\''`, PowerShell doubles it, and PowerShell needs the
/// call operator `&` in front of a quoted program.
fn shell_join(argv: &[String], shell: Shell) -> String {
    let safe = |c: char| {
        c.is_ascii_alphanumeric()
            || match shell {
                Shell::Posix => "_@%+=:,./-".contains(c),
                // `,` `@` `%` mean something to PowerShell, and `\` is a path separator.
                Shell::PowerShell => "_-./\\:".contains(c),
            }
    };
    let quote = |a: &str| match shell {
        Shell::Posix => format!("'{}'", a.replace('\'', "'\\''")),
        Shell::PowerShell => format!("'{}'", a.replace('\'', "''")),
    };
    let parts: Vec<String> = argv
        .iter()
        .map(|a| {
            if !a.is_empty() && a.chars().all(safe) {
                a.clone()
            } else {
                quote(a)
            }
        })
        .collect();
    match (shell, parts.first()) {
        (Shell::PowerShell, Some(program)) if program.starts_with('\'') => {
            format!("& {}", parts.join(" "))
        }
        _ => parts.join(" "),
    }
}

fn hint_for(
    shell: Shell,
    command: &[String],
    login: &[String],
    sibling_exists: &dyn Fn(&str) -> bool,
    lookup: &dyn Fn(&str) -> Option<String>,
) -> String {
    let argv = if login.is_empty() {
        builtin_login(command, sibling_exists, lookup)
    } else {
        Some(login.to_vec())
    };
    match argv {
        Some(argv) => format!(
            "Run `{}` in a terminal once to sign in, then start the session again.",
            shell_join(&argv, shell)
        ),
        None => "Sign in to the agent with its own app or CLI, then start the session again. \
                 (Add a `login` command to its entry in acp-agents.json to show it here.)"
            .to_string(),
    }
}

/// What to tell a user whose agent needs a sign-in: the configured `login`
/// command, else the built-in one for this program (chosen by executable
/// name), else generic guidance (a custom agent or a wrapper such as `npx`
/// has no command Aura can guess). Written for the host's shell.
pub fn sign_in_hint(command: &[String], login: &[String]) -> String {
    hint_for(
        Shell::host(),
        command,
        login,
        &|p| Path::new(p).is_file(),
        &resolve,
    )
}

/// Where `program` lives. A path is used as is; a bare name is searched for
/// like the other providers' CLIs (PATH plus the usual install directories).
pub fn resolve(program: &str) -> Option<String> {
    let path = PathBuf::from(program);
    if path.components().count() > 1 {
        return path.is_file().then(|| program.to_string());
    }
    // npm installs Windows shims as `.cmd`; native installers use `.exe`.
    let names: Vec<String> = if cfg!(windows) && path.extension().is_none() {
        vec![
            format!("{program}.exe"),
            format!("{program}.cmd"),
            program.to_string(),
        ]
    } else {
        vec![program.to_string()]
    };
    names
        .iter()
        .find_map(|n| aura_core::which::find_binary(n, "", &[]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_entries_replace_builtins_by_id_and_append_new_ones() {
        let custom = parse_config(
            r#"{ "agents": [
                { "id": "gemini", "command": ["/opt/gemini", "--acp"] },
                { "id": "claude-acp", "name": "Claude (ACP)", "command": ["claude-agent-acp"], "env": { "A": "1" } }
            ] }"#,
        )
        .unwrap();
        let merged = merge(builtin(), custom);
        let gemini = merged.iter().find(|a| a.id == "gemini").unwrap();
        assert_eq!(gemini.command, vec!["/opt/gemini", "--acp"]);
        assert_eq!(gemini.source, "custom");
        assert_eq!(gemini.display_name, "gemini", "name defaults to the id");
        let claude = merged.last().unwrap();
        assert_eq!(
            (claude.id.as_str(), claude.display_name.as_str()),
            ("claude-acp", "Claude (ACP)")
        );
        assert_eq!(claude.env["A"], "1");
        assert_eq!(merged.len(), builtin().len() + 1);
    }

    #[test]
    fn rejects_entries_that_cannot_start() {
        assert!(
            parse_config(r#"{ "agents": [ { "id": "x", "command": [] } ] }"#)
                .unwrap_err()
                .contains("command")
        );
        assert!(
            parse_config(r#"{ "agents": [ { "id": " ", "command": ["x"] } ] }"#)
                .unwrap_err()
                .contains("id")
        );
        assert!(parse_config("not json").is_err());
        assert_eq!(parse_config("{}").unwrap(), vec![]);
    }

    #[test]
    fn broken_config_keeps_builtins() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CONFIG_FILE);
        std::fs::write(&path, "{ oops").unwrap();
        assert_eq!(load(Some(&path)).len(), builtin().len());
        assert_eq!(
            load(Some(&dir.path().join("missing.json"))).len(),
            builtin().len()
        );
    }

    #[test]
    fn antigravity_is_builtin_and_started_as_agy_acp() {
        let a = builtin()
            .into_iter()
            .find(|a| a.id == "antigravity")
            .unwrap();
        assert_eq!(a.display_name, "Antigravity");
        assert_eq!(a.command, vec!["agy", "acp"]);
        assert_eq!(a.source, "builtin");
    }

    fn v(c: &[&str]) -> Vec<String> {
        c.iter().map(|s| s.to_string()).collect()
    }

    /// The hint on a POSIX shell, with no file system and no PATH.
    fn hint(command: &[&str], login: &[&str]) -> String {
        hint_for(Shell::Posix, &v(command), &v(login), &|_| false, &|_| None)
    }

    fn run_line(h: &str) -> &str {
        h.split('`')
            .nth(1)
            .unwrap_or_else(|| panic!("no command in {h:?}"))
    }

    #[test]
    fn built_in_agents_get_their_own_sign_in_command() {
        for (id, expected) in [
            ("antigravity", "agy login"),
            ("opencode", "opencode auth login"),
            ("copilot", "copilot login"),
            ("goose", "goose configure"),
            ("cursor", "cursor-agent login"),
            ("kimi", "kimi login"),
            ("vibe", "vibe --setup"),
            ("cline", "cline auth"),
            ("auggie", "auggie login"),
            ("gemini", "gemini"),
            ("qwen", "qwen"),
        ] {
            let spec = builtin().into_iter().find(|a| a.id == id).unwrap();
            let h = hint_for(
                Shell::Posix,
                &spec.command,
                &spec.login,
                &|_| false,
                &|name| Some(name.to_string()),
            );
            assert_eq!(run_line(&h), expected, "{id}");
        }
    }

    #[test]
    fn the_configured_program_path_is_kept_and_matched_without_case() {
        assert_eq!(
            run_line(&hint(&["/Users/me/.local/bin/agy", "acp"], &[])),
            "/Users/me/.local/bin/agy login"
        );
        assert_eq!(
            run_line(&hint(&["C:\\Tools\\AGY.EXE", "acp"], &[])),
            "'C:\\Tools\\AGY.EXE' login",
            "the POSIX renderer quotes the backslashes it does not know"
        );
        let ps = hint_for(
            Shell::PowerShell,
            &v(&["C:\\Tools\\AGY.EXE", "acp"]),
            &[],
            &|_| false,
            &|_| None,
        );
        assert_eq!(run_line(&ps), "C:\\Tools\\AGY.EXE login");
        let ps = hint_for(
            Shell::PowerShell,
            &v(&["C:\\Program Files\\agy.exe", "acp"]),
            &[],
            &|_| false,
            &|_| None,
        );
        assert_eq!(run_line(&ps), "& 'C:\\Program Files\\agy.exe' login");
    }

    #[test]
    fn both_renderers_quote_what_their_shell_would_misread() {
        let argv = v(&[
            "/opt/my dir/agent",
            "",
            "$HOME",
            "it's",
            "a\"b",
            "plain-1.2",
        ]);
        assert_eq!(
            shell_join(&argv, Shell::Posix),
            r#"'/opt/my dir/agent' '' '$HOME' 'it'\''s' 'a"b' plain-1.2"#
        );
        assert_eq!(
            shell_join(&argv, Shell::PowerShell),
            r#"& '/opt/my dir/agent' '' '$HOME' 'it''s' 'a"b' plain-1.2"#
        );
        // A program that needs no quoting gets no call operator.
        assert_eq!(
            shell_join(&v(&["agy", "login"]), Shell::PowerShell),
            "agy login"
        );
        assert_eq!(shell_join(&v(&["a", "b,c"]), Shell::PowerShell), "a 'b,c'");
        assert_eq!(shell_join(&v(&["a", "b,c"]), Shell::Posix), "a b,c");
        assert_eq!(shell_join(&[], Shell::Posix), "");
    }

    #[test]
    fn vibe_signs_in_through_a_vibe_that_exists() {
        let cmd = v(&["/opt/aura/bin/vibe-acp"]);
        let hint = |exists: bool, found: Option<&str>| {
            hint_for(Shell::Posix, &cmd, &[], &|_| exists, &|n| {
                assert_eq!(n, "vibe");
                found.map(str::to_string)
            })
        };
        // The sibling in the same folder wins.
        assert_eq!(
            run_line(&hint(true, Some("/usr/bin/vibe"))),
            "/opt/aura/bin/vibe --setup"
        );
        // A standalone `vibe-acp`: whichever `vibe` the usual lookup finds.
        assert_eq!(
            run_line(&hint(false, Some("/usr/local/bin/vibe"))),
            "/usr/local/bin/vibe --setup"
        );
        // Neither: no guessed command.
        assert!(hint(false, None).contains("Sign in to the agent"));
        // A bare `vibe-acp` has no folder to look beside.
        let bare = hint_for(Shell::Posix, &v(&["vibe-acp"]), &[], &|_| true, &|_| {
            Some("/x/vibe".into())
        });
        assert_eq!(run_line(&bare), "/x/vibe --setup");
    }

    #[test]
    fn a_custom_entry_with_a_recognised_executable_inherits_its_hint() {
        let h = hint(&["/opt/tools/opencode", "serve-acp"], &[]);
        assert_eq!(run_line(&h), "/opt/tools/opencode auth login");
    }

    #[test]
    fn custom_agents_use_their_login_command_or_get_generic_guidance() {
        let h = hint(
            &["/opt/my-agent/bin/agent", "--acp"],
            &["/opt/my-agent/bin/agent", "auth", "my tenant"],
        );
        assert_eq!(run_line(&h), "/opt/my-agent/bin/agent auth 'my tenant'");
        for generic in [
            hint(&["/opt/my-agent/bin/agent", "--acp"], &[]),
            hint(&["npx", "-y", "@agentclientprotocol/claude-agent-acp"], &[]),
            hint(&[], &[]),
        ] {
            assert!(
                !generic.contains('`') || generic.contains("`login`"),
                "{generic}"
            );
            assert!(generic.contains("Sign in to the agent"), "{generic}");
            assert!(generic.contains("acp-agents.json"), "{generic}");
        }
    }

    #[test]
    fn login_is_read_from_the_config_and_must_name_a_program() {
        let a = parse_config(
            r#"{ "agents": [ { "id": "x", "command": ["npx", "x"], "login": ["x", "login"] } ] }"#,
        )
        .unwrap();
        assert_eq!(a[0].login, vec!["x", "login"]);
        assert!(
            parse_config(r#"{ "agents": [ { "id": "x", "command": ["x"] } ] }"#).unwrap()[0]
                .login
                .is_empty()
        );
        assert!(parse_config(
            r#"{ "agents": [ { "id": "x", "command": ["x"], "login": [" "] } ] }"#
        )
        .unwrap_err()
        .contains("login"));
    }

    #[test]
    fn explicit_paths_are_not_searched() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("agent");
        std::fs::write(&bin, "").unwrap();
        let s = bin.to_string_lossy().to_string();
        assert_eq!(resolve(&s), Some(s.clone()));
        assert_eq!(resolve(&dir.path().join("nope").to_string_lossy()), None);
    }
}
