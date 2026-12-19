//! The agent's side of Aura's Airlock (docs/design/airlock.md):
//!
//! - `aura airlock exec -- <argv>`: the `git` / `gh` shims on an agent's PATH.
//!   Not gated: run the real binary. Gated: stage it and fail with the message.
//! - `aura airlock hook`: Claude Code's PreToolUse hook.
//! - `git-remote-aura-airlock <remote> <url>`: the git remote helper every
//!   push of an agent goes through (the `pushInsteadOf` redirect in its env).
//!
//! None of them starts the daemon. When it cannot be reached (a sandbox),
//! the shim and helper print an `AURA-AIRLOCK-STAGE` line that Aura stages
//! from when the command's output arrives; the hook refuses.

use anyhow::{anyhow, Context, Result};
use aura_core::airlock::{
    self as al, parse, AirlockSource, AirlockStageRequest, AirlockStageResult, AirlockStageStatus,
    AirlockStageTool,
};
use clap::Subcommand;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

#[derive(Subcommand, Debug, Clone)]
pub enum AirlockCmd {
    /// Run a git or gh command an agent ran, staging it when it is gated
    Exec {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        argv: Vec<String>,
    },
    /// Claude Code's PreToolUse hook: reads the tool call on stdin
    Hook,
}

/// Run an Airlock command; its exit code.
pub async fn run(data_dir: &Path, cmd: AirlockCmd) -> Result<i32> {
    match cmd {
        AirlockCmd::Exec { argv } => exec(data_dir, argv).await,
        AirlockCmd::Hook => hook(data_dir).await,
    }
}

fn session() -> Option<String> {
    std::env::var("AURA_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty())
}

fn cwd() -> String {
    std::env::current_dir()
        .map(|d| d.display().to_string())
        .unwrap_or_default()
}

/// Ask the daemon to stage `req`. Err: it could not be reached.
async fn stage(
    data_dir: &Path,
    req: &AirlockStageRequest,
) -> Result<Result<AirlockStageResult, String>> {
    let client = aura_rpc::client::RpcClient::connect_from_dir(data_dir).await?;
    match client
        .call("airlock.stage", serde_json::to_value(req)?)
        .await
    {
        Ok(v) => Ok(Ok(serde_json::from_value(v)?)),
        // The daemon answered with a refusal: say it, run nothing.
        Err(e) => Ok(Err(format!("{e:#}"))),
    }
}

// --------------------------------------------------------------------- shim

async fn exec(data_dir: &Path, argv: Vec<String>) -> Result<i32> {
    let (prog, args) = argv.split_first().context("nothing to run")?;
    let os_args = args.iter().map(OsString::from).collect();
    exec_os(data_dir, &parse::program(prog), os_args).await
}

/// Whether this process is a Windows exe shim: `aura.exe` linked or copied
/// as `git.exe` / `gh.exe` into the shim folder. Its name says which.
pub fn shim_name() -> Option<&'static str> {
    let arg0 = std::env::args_os().next()?;
    match parse::program(&arg0.to_string_lossy())
        .to_ascii_lowercase()
        .as_str()
    {
        "git" => Some("git"),
        "gh" => Some("gh"),
        _ => None,
    }
}

/// The exe shim: its arguments exactly as the OS gave them (cmd never sees
/// them, so `^ % &` arrive untouched). A git command without `push` goes
/// straight to the real git, without asking Aura.
pub async fn shim(name: &str) -> Result<i32> {
    let data_dir = aura_rpc::default_data_dir();
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if name == "git" && !args.iter().any(|a| a == "push") {
        return exec_real(&data_dir, name, &args);
    }
    exec_os(&data_dir, name, args).await
}

/// Stage `name args` when it is gated; else run the real binary with the
/// arguments untouched.
async fn exec_os(data_dir: &Path, name: &str, args: Vec<OsString>) -> Result<i32> {
    let argv: Vec<String> = std::iter::once(name.to_string())
        .chain(args.iter().map(|a| a.to_string_lossy().into_owned()))
        .collect();
    if parse::gated(&argv).is_none() {
        return exec_real(data_dir, name, &args);
    }
    // A gated command with no session to stage it for runs nowhere.
    let Some(sid) = session() else {
        eprintln!("Aura's airlock: no session for this command (AURA_SESSION_ID is not set), so it was not run");
        return Ok(1);
    };
    let req = AirlockStageRequest {
        session_id: sid,
        cwd: cwd(),
        argv: argv.clone(),
        source: AirlockSource::Shim,
        tool: None,
    };
    match stage(data_dir, &req).await {
        Ok(Ok(r)) => match r.status {
            AirlockStageStatus::NotGated => exec_real(data_dir, name, &args),
            AirlockStageStatus::Staged => {
                eprintln!("{}", r.message.unwrap_or_default());
                Ok(al::STAGED_EXIT)
            }
            AirlockStageStatus::Ran => {
                eprintln!("{}", r.message.unwrap_or_default());
                Ok(if r.ok == Some(true) { 0 } else { 1 })
            }
        },
        Ok(Err(refusal)) => {
            eprintln!("Aura's airlock did not run this: {refusal}");
            Ok(1)
        }
        Err(_) => {
            eprintln!("{}", al::marker_line(&req));
            eprintln!(
                "Aura staged this for the user's approval (from this output; Aura is not reachable from here). \
                 Do not retry it or work around it. Aura runs it when the user confirms and sends you the result."
            );
            Ok(al::STAGED_EXIT)
        }
    }
}

/// The shim directory, which the real binary is looked up past.
fn shim_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("airlock").join("bin")
}

/// The next `name` on PATH that is not a shim: past the shim folder, and
/// never this very executable (an exe shim found through another path).
fn real_binary(data_dir: &Path, name: &str) -> Option<PathBuf> {
    let shims = std::fs::canonicalize(shim_dir(data_dir)).ok();
    let me = std::env::current_exe()
        .ok()
        .and_then(|e| std::fs::canonicalize(e).ok());
    let path = std::env::var_os("PATH")?;
    let exts: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    for dir in std::env::split_paths(&path) {
        let canon = std::fs::canonicalize(&dir).ok();
        if canon.is_some() && canon == shims {
            continue;
        }
        for ext in exts {
            let p = dir.join(format!("{name}{ext}"));
            if p.is_file() && std::fs::canonicalize(&p).ok() != me {
                return Some(p);
            }
        }
    }
    None
}

/// Run the real `name` with `args` as they came: `exec` on Unix; a child
/// whose exit code is passed on elsewhere.
fn exec_real(data_dir: &Path, name: &str, args: &[OsString]) -> Result<i32> {
    let binary = real_binary(data_dir, name).ok_or_else(|| anyhow!("{name}: not found on PATH"))?;
    let mut cmd = std::process::Command::new(binary);
    cmd.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(anyhow!("exec {name}: {}", cmd.exec()))
    }
    #[cfg(not(unix))]
    {
        Ok(cmd.status()?.code().unwrap_or(1))
    }
}

// --------------------------------------------------------------------- hook

async fn hook(data_dir: &Path) -> Result<i32> {
    let mut input = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut input)?;
    let call: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
    let Some(sid) = session() else { return Ok(0) };
    let reqs = hook_requests(&call, &sid, &cwd());
    let mut reasons = vec![];
    for req in &reqs {
        match stage(data_dir, req).await {
            Ok(Ok(r)) if r.status == AirlockStageStatus::NotGated => {}
            Ok(Ok(r)) => reasons.push(r.message.unwrap_or_default()),
            Ok(Err(refusal)) => reasons.push(format!("Aura's airlock did not allow this: {refusal}. Do not run it.")),
            Err(e) => reasons.push(format!(
                "Aura's airlock could not reach Aura to stage this ({e:#}). Do not run it; tell the user."
            )),
        }
    }
    if !reasons.is_empty() {
        let out = json!({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reasons.join("\n"),
        }});
        println!("{out}");
    }
    Ok(0)
}

/// The stage requests in a Claude tool call: every gated command in a Bash
/// command line, or a GitHub MCP write.
fn hook_requests(call: &Value, sid: &str, fallback_cwd: &str) -> Vec<AirlockStageRequest> {
    let cwd = call["cwd"].as_str().unwrap_or(fallback_cwd).to_string();
    let tool = call["tool_name"].as_str().unwrap_or("");
    let req = |argv, tool| AirlockStageRequest {
        session_id: sid.to_string(),
        cwd: cwd.clone(),
        argv,
        source: AirlockSource::ClaudeHook,
        tool,
    };
    if tool == "Bash" {
        let command = call["tool_input"]["command"].as_str().unwrap_or("");
        return parse::split_shell(command)
            .into_iter()
            .filter(|argv| parse::gated(argv).is_some())
            .map(|argv| req(argv, None))
            .collect();
    }
    match parse::claude_mcp_tool(tool) {
        Some((server, name)) if parse::gated_mcp(&server, &name) => vec![req(
            vec![],
            Some(AirlockStageTool {
                server,
                name,
                arguments: call["tool_input"].clone(),
            }),
        )],
        _ => vec![],
    }
}

// ------------------------------------------------------------ remote helper

/// Whether this process was started as the git remote helper.
pub fn is_remote_helper() -> bool {
    std::env::args_os()
        .next()
        .map(|a| parse::program(&a.to_string_lossy()))
        .is_some_and(|p| p == "git-remote-aura-airlock")
}

/// `git-remote-aura-airlock <remote> [<url>]`, speaking git's remote-helper
/// protocol on stdin/stdout: it takes the refs git pushes and stages them.
pub async fn remote_helper() -> Result<i32> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let remote = args.first().cloned().unwrap_or_default();
    let url = args.get(1).cloned().unwrap_or_else(|| remote.clone());
    let data_dir = aura_rpc::default_data_dir();
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    let mut pushes: Vec<String> = vec![];
    let mut force = false;
    // `--force-with-lease`, as git hands it over: per ref, with its expectation.
    let mut leases: Vec<String> = vec![];
    let mut dry_run = false;
    for line in stdin.lock().lines() {
        let line = line?;
        let line = line.trim_end();
        if line == "capabilities" {
            writeln!(out, "push\noption\n")?;
        } else if let Some(opt) = line.strip_prefix("option ") {
            if opt == "force true" {
                force = true;
            }
            if let Some(cas) = opt.strip_prefix("cas ") {
                leases.push(cas.trim_matches('"').to_string());
            }
            if opt == "dry-run true" {
                dry_run = true;
            }
            writeln!(out, "ok")?;
        } else if line == "list" || line == "list for-push" {
            // Every ref reads as new: what the remote has is resolved when staging.
            writeln!(out)?;
        } else if let Some(spec) = line.strip_prefix("push ") {
            pushes.push(spec.to_string());
        } else if line.is_empty() {
            if pushes.is_empty() {
                break;
            }
            let results = push(&data_dir, &remote, &url, &pushes, force, &leases, dry_run).await;
            for (dst, result) in results {
                match result {
                    Ok(()) => writeln!(out, "ok {dst}")?,
                    Err(why) => writeln!(out, "error {dst} {why}")?,
                }
            }
            writeln!(out)?;
            out.flush()?;
            pushes.clear();
        } else {
            // Anything else (fetch, import) this helper does not do.
            writeln!(out)?;
        }
        out.flush()?;
    }
    Ok(0)
}

/// Each pushed ref's destination and how it went.
async fn push(
    data_dir: &Path,
    remote: &str,
    url: &str,
    specs: &[String],
    force: bool,
    leases: &[String],
    dry_run: bool,
) -> Vec<(String, Result<(), String>)> {
    let specs: Vec<String> = specs
        .iter()
        .map(|s| {
            if force && !s.starts_with('+') && !s.starts_with(':') {
                format!("+{s}")
            } else {
                s.clone()
            }
        })
        .collect();
    let dsts: Vec<String> = specs
        .iter()
        .map(|s| s.rsplit(':').next().unwrap_or(s).to_string())
        .collect();
    let all = |r: Result<(), String>| {
        dsts.iter()
            .map(|d| (d.clone(), r.clone()))
            .collect::<Vec<_>>()
    };
    if dry_run {
        return all(Ok(()));
    }
    // A named remote stays named, so the push keeps its upstream tracking.
    let target = if remote.is_empty() || remote.contains('/') || remote.contains(':') {
        url
    } else {
        remote
    };
    let mut argv = vec!["git".to_string(), "push".to_string()];
    argv.extend(leases.iter().map(|l| format!("--force-with-lease={l}")));
    argv.push(target.to_string());
    argv.extend(specs.iter().cloned());
    let Some(sid) = session() else {
        eprintln!("Aura's airlock: no session for this push (AURA_SESSION_ID is not set), so it was not run");
        return all(Err("refused by Aura's airlock".into()));
    };
    let req = AirlockStageRequest {
        session_id: sid,
        cwd: cwd(),
        argv,
        source: AirlockSource::RemoteHelper,
        tool: None,
    };
    match stage(data_dir, &req).await {
        Ok(Ok(r)) => match r.status {
            AirlockStageStatus::NotGated => all(real_push(data_dir, url, &specs)),
            AirlockStageStatus::Staged => {
                eprintln!("{}", r.message.unwrap_or_default());
                all(Err(
                    "staged by Aura's airlock for the user's approval".into()
                ))
            }
            AirlockStageStatus::Ran => {
                eprintln!("{}", r.message.unwrap_or_default());
                all(if r.ok == Some(true) {
                    Ok(())
                } else {
                    Err("failed when Aura ran it".into())
                })
            }
        },
        Ok(Err(refusal)) => {
            eprintln!("Aura's airlock did not push this: {refusal}");
            all(Err("refused by Aura's airlock".into()))
        }
        Err(_) => {
            eprintln!("{}", al::marker_line(&req));
            eprintln!(
                "Aura staged this push for the user's approval (from this output; Aura is not reachable from here). \
                 Do not retry it or work around it."
            );
            all(Err(
                "staged by Aura's airlock for the user's approval".into()
            ))
        }
    }
}

/// The push itself, when the Airlock lets it through: to the real URL, with
/// the redirect taken out of git's env. Its output goes to stderr, never to
/// the protocol on stdout.
fn real_push(data_dir: &Path, url: &str, specs: &[String]) -> Result<(), String> {
    let base = std::env::var("AURA_AIRLOCK_GIT_CONFIG_BASE").unwrap_or_else(|_| "0".into());
    // Past the shims: the `git` shim would stage this again.
    let git = real_binary(data_dir, "git").unwrap_or_else(|| "git".into());
    let mut cmd = std::process::Command::new(git);
    cmd.arg("push").arg(url).args(specs);
    cmd.env("GIT_CONFIG_COUNT", &base);
    if base == "0" {
        cmd.env_remove("GIT_CONFIG_COUNT");
    }
    let status = cmd
        .stdout(std::process::Stdio::from(std::io::stderr()))
        .status()
        .map_err(|e| format!("git push: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("push failed".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_claude_hook_stages_gated_bash_and_github_mcp_writes() {
        let bash = json!({"tool_name": "Bash", "cwd": "/w",
            "tool_input": {"command": "cargo test && git push -f origin x; gh pr create --fill"}});
        let reqs = hook_requests(&bash, "s1", "/elsewhere");
        let argvs: Vec<&[String]> = reqs.iter().map(|r| r.argv.as_slice()).collect();
        assert_eq!(
            argvs,
            [
                &["git", "push", "-f", "origin", "x"][..],
                &["gh", "pr", "create", "--fill"][..]
            ]
        );
        assert!(reqs.iter().all(|r| r.cwd == "/w"
            && r.session_id == "s1"
            && r.source == AirlockSource::ClaudeHook));

        let mcp = json!({"tool_name": "mcp__github__merge_pull_request", "tool_input": {"pullNumber": 3}});
        let reqs = hook_requests(&mcp, "s1", "/w");
        let tool = reqs[0].tool.as_ref().unwrap();
        assert_eq!(
            (tool.server.as_str(), tool.name.as_str()),
            ("github", "merge_pull_request")
        );
        assert_eq!(tool.arguments["pullNumber"], 3);

        for quiet in [
            json!({"tool_name": "Bash", "tool_input": {"command": "git status && gh pr view"}}),
            json!({"tool_name": "mcp__github__get_issue", "tool_input": {}}),
            json!({"tool_name": "Read", "tool_input": {"file_path": "x"}}),
        ] {
            assert!(hook_requests(&quiet, "s1", "/w").is_empty(), "{quiet}");
        }
    }
}
