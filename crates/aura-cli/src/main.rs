//! aura — command line client for the Aura daemon.

use anyhow::{anyhow, bail, Context, Result};
use aura_core::*;
use aura_rpc::client::RpcClient;
use clap::{Parser, Subcommand};
use serde_json::json;
use std::io::Write;

mod airlock;
mod extend;
mod mcp;

#[derive(Parser, Debug)]
#[command(
    name = "aura",
    version,
    about = "Aura: keyboard-first manager for AI coding CLI sessions"
)]
struct Cli {
    /// Data directory (default: ~/.aura or $AURA_DATA_DIR)
    #[arg(long, global = true)]
    data_dir: Option<std::path::PathBuf>,
    /// Output JSON instead of tables
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand, Debug)]
enum Cmd {
    /// List sessions
    Ls {
        #[arg(long)]
        all: bool,
    },
    /// Create a session
    New {
        /// claude | codex | acp | terminal
        #[arg(short, long, default_value = "terminal")]
        provider: String,
        /// ACP agent id (gemini, antigravity, opencode, goose, ... or one from acp-agents.json). Implies --provider acp
        #[arg(long)]
        agent: Option<String>,
        /// Working directory. Defaults to the current one; an orchestrator without it belongs to no folder
        #[arg(short, long)]
        cwd: Option<String>,
        #[arg(short, long)]
        title: Option<String>,
        #[arg(short, long)]
        group: Option<String>,
        /// First message for AI providers
        #[arg(long)]
        prompt: Option<String>,
        /// System prompt for this session, added after the global and per-agent ones
        #[arg(long)]
        system_prompt: Option<String>,
        /// Create a git worktree on this branch
        #[arg(long)]
        branch: Option<String>,
        /// Make the session an orchestrator that starts and directs other sessions
        #[arg(long)]
        orchestrator: bool,
        /// Make the session a feature owner: an orchestrator that owns one feature
        /// end to end with a team of specialists
        #[arg(long)]
        feature_owner: bool,
        /// The feature owner's goal; also its first message unless --prompt is given
        #[arg(long, requires = "feature_owner")]
        goal: Option<String>,
        /// Resume this native session id
        #[arg(long)]
        resume: Option<String>,
        /// Attach after creating (terminal sessions)
        #[arg(short, long)]
        attach: bool,
        /// Command for terminal sessions
        #[arg(last = true)]
        command: Vec<String>,
    },
    /// Attach to a terminal session (Ctrl+\ detaches)
    Attach { id: String },
    /// Send a message to a session
    Send { id: String, text: Vec<String> },
    /// Interrupt the running turn
    Interrupt { id: String },
    /// Stop the process behind a session (keeps it resumable)
    Kill { id: String },
    /// Delete a session and its history. An orchestrator takes the workers it started with it, and theirs
    Rm {
        id: String,
        /// Also remove this session's git worktree, uncommitted changes included. Its workers keep theirs
        #[arg(long)]
        worktree: bool,
    },
    /// Switch a session between structured and terminal mode
    Mode { id: String, mode: String },
    /// Print pending approvals and questions
    Pending,
    /// Approve or decline a pending approval: aura approve <session> <approval> [accept|session|decline]
    Approve {
        id: String,
        approval_id: String,
        #[arg(default_value = "accept")]
        decision: String,
    },
    /// Stream events as JSON lines
    Events,
    /// Show a session's history as JSON lines
    History { id: String },
    /// Manage the daemon
    Daemon {
        #[command(subcommand)]
        cmd: DaemonCmd,
    },
    /// List providers
    Providers,
    /// Aura's Airlock, for agents: the git/gh shims and Claude's hook
    #[command(hide = true)]
    Airlock {
        #[command(subcommand)]
        cmd: airlock::AirlockCmd,
    },
    /// Mods: list, approve, reload, read logs, or make a new one (`aura guide mods`)
    Mods {
        #[command(subcommand)]
        cmd: extend::ModsCmd,
    },
    /// Themes: list, check, use, or make a new one (`aura guide themes`)
    Themes {
        #[command(subcommand)]
        cmd: extend::ThemesCmd,
    },
    /// Remote access for paired devices (the Aura phone app): status, on, off, pair, devices, revoke
    Remote {
        #[command(subcommand)]
        cmd: RemoteCmd,
    },
    /// Print a guide for agents: `aura guide mods`, `aura guide themes`
    Guide {
        /// mods | themes (none: what there is)
        topic: Option<String>,
    },
    /// Serve a session's Aura tools over MCP on stdin/stdout (Aura starts this itself)
    Mcp {
        /// The orchestrator session the tools act for
        #[arg(long, required_unless_present_any = ["worker", "session"], conflicts_with_all = ["worker", "session"])]
        orchestrator: Option<String>,
        /// The orchestrator is a feature owner: serve the owner's tools too
        #[arg(long, requires = "orchestrator")]
        feature_owner: bool,
        /// The session token Aura made for this session's tools
        #[arg(long)]
        token: String,
        /// A worker on a feature owner's team: serve the team's tools instead
        #[arg(long, conflicts_with = "session")]
        worker: Option<String>,
        /// Any other session: serve only the tools mods offer
        #[arg(long)]
        session: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
enum RemoteCmd {
    /// Whether remote access is on, where it listens, and its certificate fingerprint
    Status,
    /// Turn remote access on (and optionally move it)
    On {
        /// IP address to listen on: 0.0.0.0 (all IPv4, default), :: (all), 127.0.0.1 (SSH tunnel only)
        #[arg(long)]
        bind: Option<String>,
        /// Port (default 7443)
        #[arg(long)]
        port: Option<u16>,
        /// Name devices see for this computer (default: its host name)
        #[arg(long)]
        name: Option<String>,
    },
    /// Turn remote access off; connected devices are disconnected
    Off,
    /// Make a one-time pairing code (5 minutes) and the aura:// link for a QR code
    Pair,
    /// List paired devices
    Devices,
    /// Unpair a device and disconnect it
    Revoke { device_id: String },
}

#[derive(Subcommand, Debug)]
enum DaemonCmd {
    Start,
    Stop,
    Status,
}

#[tokio::main]
async fn main() -> Result<()> {
    // `git-remote-aura-airlock` is this binary under another name.
    if airlock::is_remote_helper() {
        std::process::exit(airlock::remote_helper().await?);
    }
    // On Windows, `git.exe` / `gh.exe` in the Airlock's shim folder are this binary too.
    if let Some(name) = airlock::shim_name() {
        std::process::exit(airlock::shim(name).await?);
    }
    let cli = Cli::parse();
    // `aura daemon start` starts aurad from here, and `aura mcp` runs for as
    // long as its orchestrator; both pass the limit on (see aurad).
    aura_core::process::raise_open_file_limit();
    let data_dir = cli
        .data_dir
        .clone()
        .unwrap_or_else(aura_rpc::default_data_dir);
    // An app update replaces this binary and the daemon's: a running `aura`
    // locks its own on Windows, and could start the old daemon mid-install.
    if let Some(install) = aura_rpc::update_lock::install_in_progress(&data_dir) {
        bail!("{}", aura_rpc::update_lock::installing_message(&install));
    }
    if let Cmd::Daemon { cmd } = &cli.cmd {
        return daemon_cmd(&data_dir, cmd).await;
    }
    // Run by agents' shims and hooks: never starts the daemon.
    if let Cmd::Airlock { cmd } = &cli.cmd {
        std::process::exit(airlock::run(&data_dir, cmd.clone()).await?);
    }
    if let Cmd::Mcp {
        orchestrator,
        feature_owner,
        token,
        worker,
        session,
    } = cli.cmd
    {
        let role = match (orchestrator, worker, session) {
            (Some(id), _, _) => mcp::Role::Orchestrator { id, feature_owner },
            (None, Some(id), _) => mcp::Role::Worker { id },
            (None, None, Some(id)) => mcp::Role::Session { id },
            (None, None, None) => bail!("give --orchestrator, --worker or --session"),
        };
        return mcp::run(data_dir, role, token).await;
    }
    if let Some(done) = extend::offline(&data_dir, &cli.cmd) {
        return done;
    }
    if let Some(done) = extend::early(&data_dir, &cli.cmd, cli.json).await {
        return done;
    }
    let client = connect_or_start(&data_dir).await?;
    match cli.cmd {
        // Handled above, without a daemon.
        Cmd::Airlock { .. } => unreachable!(),
        Cmd::Ls { all } => {
            let mut sessions: Vec<Session> = client.call_as("session.list", json!({})).await?;
            if !all {
                sessions.retain(|s| !s.archived);
            }
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&sessions)?);
            } else {
                println!(
                    "{:<10} {:<9} {:<17} {:<11} {:<30} CWD",
                    "ID", "PROVIDER", "STATUS", "MODE", "TITLE"
                );
                for s in sessions {
                    println!(
                        "{:<10} {:<9} {:<17} {:<11} {:<30} {}",
                        &s.id[..8],
                        s.agent.as_deref().unwrap_or(s.provider.as_str()),
                        format!(
                            "{:?}{}",
                            s.status,
                            if s.pending_count > 0 {
                                format!("({})", s.pending_count)
                            } else {
                                String::new()
                            }
                        ),
                        format!("{:?}", s.mode),
                        truncate(&s.title, 30),
                        if s.folderless {
                            "(orchestrator, no folder)"
                        } else {
                            &s.cwd
                        }
                    );
                }
            }
        }
        Cmd::New {
            provider,
            agent,
            cwd,
            title,
            group,
            prompt,
            system_prompt,
            branch,
            orchestrator,
            feature_owner,
            goal,
            resume,
            attach,
            command,
        } => {
            let mut provider = ProviderKind::parse(&provider)
                .ok_or_else(|| anyhow!("unknown provider {provider}"))?;
            if agent.is_some() {
                if !matches!(provider, ProviderKind::Acp | ProviderKind::Terminal) {
                    anyhow::bail!(
                        "--agent selects an ACP agent; it cannot be combined with --provider {}",
                        provider.as_str()
                    );
                }
                provider = ProviderKind::Acp;
            }
            // An orchestrator without --cwd belongs to no folder.
            let cwd = match cwd {
                Some(c) => c,
                None if (orchestrator || feature_owner) && branch.is_none() => String::new(),
                None => std::env::current_dir()?.to_string_lossy().to_string(),
            };
            let opts = CreateSessionOpts {
                provider,
                agent,
                cwd,
                title,
                group,
                command: if command.is_empty() {
                    None
                } else {
                    Some(command)
                },
                initial_prompt: prompt.or_else(|| goal.clone()),
                system_prompt,
                resume_native_id: resume,
                worktree: branch.map(|b| WorktreeOpts {
                    branch: b,
                    base: None,
                    path: None,
                }),
                orchestrator,
                feature_owner,
                feature_goal: goal,
                ..Default::default()
            };
            let s: Session = client
                .call_as("session.create", serde_json::to_value(opts)?)
                .await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&s)?);
            } else {
                println!("{} {}", s.id, s.title);
            }
            if attach && s.mode == SessionMode::Terminal {
                attach_session(&client, &s.id).await?;
            }
        }
        Cmd::Attach { id } => {
            let id = resolve(&client, &id).await?;
            attach_session(&client, &id).await?;
        }
        Cmd::Send { id, text } => {
            let id = resolve(&client, &id).await?;
            client
                .call(
                    "session.send",
                    json!({ "id": id, "input": { "text": text.join(" ") } }),
                )
                .await?;
        }
        Cmd::Interrupt { id } => {
            let id = resolve(&client, &id).await?;
            client
                .call("session.interrupt", json!({ "id": id }))
                .await?;
        }
        Cmd::Kill { id } => {
            let id = resolve(&client, &id).await?;
            client.call("session.stop", json!({ "id": id })).await?;
        }
        Cmd::Rm { id, worktree } => {
            let id = resolve(&client, &id).await?;
            client
                .call(
                    "session.delete",
                    json!({ "id": id, "remove_worktree": worktree }),
                )
                .await?;
        }
        Cmd::Mode { id, mode } => {
            let id = resolve(&client, &id).await?;
            let s: Session = client
                .call_as("session.switch_mode", json!({ "id": id, "mode": mode }))
                .await?;
            println!("{} now in {:?} mode", &s.id[..8], s.mode);
        }
        Cmd::Pending => {
            let v = client.call("session.pending", json!({})).await?;
            println!("{}", serde_json::to_string_pretty(&v)?);
        }
        Cmd::Approve {
            id,
            approval_id,
            decision,
        } => {
            let id = resolve(&client, &id).await?;
            let option = match decision.as_str() {
                "accept" | "y" => ApprovalOption::Accept,
                "session" | "Y" => ApprovalOption::AcceptForSession,
                "decline" | "n" => ApprovalOption::Decline,
                "cancel" => ApprovalOption::Cancel,
                other => bail!("unknown decision {other}"),
            };
            client
                .call(
                    "session.respond_approval",
                    json!({ "id": id, "approval_id": approval_id, "decision": ApprovalDecision { option, updated_input: None, message: None } }),
                )
                .await?;
        }
        Cmd::Events => {
            let mut rx = client.events();
            loop {
                match rx.recv().await {
                    Ok(ev) => println!("{}", serde_json::to_string(&ev)?),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => break,
                }
            }
        }
        Cmd::History { id } => {
            let id = resolve(&client, &id).await?;
            let v = client.call("session.history", json!({ "id": id })).await?;
            for e in v.as_array().cloned().unwrap_or_default() {
                println!("{}", serde_json::to_string(&e)?);
            }
        }
        Cmd::Providers => {
            let v = client.call("provider.list", json!({})).await?;
            println!("{}", serde_json::to_string_pretty(&v)?);
        }
        Cmd::Remote { cmd } => remote(&client, cmd, cli.json).await?,
        cmd @ (Cmd::Mods { .. } | Cmd::Themes { .. }) => {
            extend::online(&client, cmd, cli.json).await?
        }
        Cmd::Daemon { .. } | Cmd::Mcp { .. } | Cmd::Guide { .. } => unreachable!(),
    }
    Ok(())
}

async fn remote(client: &RpcClient, cmd: RemoteCmd, as_json: bool) -> Result<()> {
    use aura_rpc::remote::{PairingInfo, RemoteDevice, RemoteStatus};
    let print_status = |s: &RemoteStatus| {
        let state = match (s.enabled, s.listening) {
            (false, _) => "off".to_string(),
            (true, true) => format!("on, listening on {}:{}", s.bind_address, s.port),
            (true, false) => format!(
                "on, but not listening: {}",
                s.error.as_deref().unwrap_or("unknown error")
            ),
        };
        println!("remote access: {state}");
        println!("server name:   {}", s.server_name);
        println!(
            "fingerprint:   {}",
            s.fingerprint
                .as_deref()
                .unwrap_or("(made when first turned on)")
        );
        if !s.addresses.is_empty() {
            println!("addresses:     {}", s.addresses.join(", "));
        }
    };
    match cmd {
        RemoteCmd::Status | RemoteCmd::On { .. } | RemoteCmd::Off => {
            let s: RemoteStatus = match cmd {
                RemoteCmd::Status => client.call_as("remote.status", json!({})).await?,
                RemoteCmd::On { bind, port, name } => {
                    let now: RemoteStatus = client.call_as("remote.status", json!({})).await?;
                    confirm_remote(&format!(
                        "Allow remote clients on {}:{}?",
                        bind.as_deref().unwrap_or(&now.bind_address),
                        port.unwrap_or(now.port)
                    ))?;
                    client
                        .call_as(
                            "remote.configure",
                            json!({ "enabled": true, "bindAddress": bind, "port": port, "serverName": name }),
                        )
                        .await?
                }
                _ => {
                    client
                        .call_as("remote.configure", json!({ "enabled": false }))
                        .await?
                }
            };
            if as_json {
                println!("{}", serde_json::to_string_pretty(&s)?);
            } else {
                print_status(&s);
            }
        }
        RemoteCmd::Pair => {
            confirm_remote("Let a new device pair with this computer?")?;
            let p: PairingInfo = client.call_as("remote.startPairing", json!({})).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&p)?);
            } else {
                println!("code:        {}", p.code);
                println!(
                    "expires:     {}",
                    p.expires_at
                        .with_timezone(&chrono::Local)
                        .format("%H:%M:%S")
                );
                println!("fingerprint: {}", p.fingerprint);
                println!("addresses:   {}", p.addresses.join(", "));
                println!("link:        {}", p.uri);
            }
        }
        RemoteCmd::Devices => {
            let devices: Vec<RemoteDevice> =
                client.call_as("remote.listDevices", json!({})).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&devices)?);
            } else if devices.is_empty() {
                println!("no paired devices");
            } else {
                for d in devices {
                    let seen = d
                        .last_seen_at
                        .map(|t| {
                            t.with_timezone(&chrono::Local)
                                .format("%Y-%m-%d %H:%M")
                                .to_string()
                        })
                        .unwrap_or_else(|| "never".into());
                    println!(
                        "{}  {:24}  last seen {} from {}",
                        d.device_id,
                        truncate(&d.name, 24),
                        seen,
                        d.last_address.as_deref().unwrap_or("?")
                    );
                }
            }
        }
        RemoteCmd::Revoke { device_id } => {
            client
                .call("remote.revokeDevice", json!({ "deviceId": device_id }))
                .await?;
            if !as_json {
                println!("revoked {device_id}");
            }
        }
    }
    Ok(())
}

/// Opening remote access is the user's alone: refused inside an Aura
/// session (an agent, or a terminal Aura started), and asked at a terminal.
fn confirm_remote(question: &str) -> Result<()> {
    use std::io::IsTerminal;
    if let Some(var) = inside_aura_session(|k| std::env::var_os(k)) {
        bail!(
            "this runs inside an Aura session ({var} is set): agents may not open remote access. Run it in your own terminal, or use Aura's settings"
        );
    }
    if !std::io::stdin().is_terminal() {
        bail!(
            "opening remote access needs a confirmation at a terminal: run it in your own terminal"
        );
    }
    eprint!("{question} [y/N] ");
    std::io::stderr().flush()?;
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer)?;
    if !matches!(answer.trim(), "y" | "Y" | "yes" | "Yes" | "YES") {
        bail!("not confirmed; nothing changed");
    }
    Ok(())
}

/// The variable that shows this process runs inside an Aura session, if any.
fn inside_aura_session(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> Option<&'static str> {
    ["AURA_SESSION_ID", "AURA_SESSION"]
        .into_iter()
        .find(|k| var(k).is_some_and(|v| !v.is_empty()))
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let t: String = s.chars().take(n - 1).collect();
        format!("{t}…")
    }
}

async fn resolve(client: &RpcClient, prefix: &str) -> Result<String> {
    let sessions: Vec<Session> = client.call_as("session.list", json!({})).await?;
    let matches: Vec<&Session> = sessions
        .iter()
        .filter(|s| s.id.starts_with(prefix) || s.title == prefix)
        .collect();
    match matches.len() {
        1 => Ok(matches[0].id.clone()),
        0 => bail!("no session matches {prefix}"),
        _ => bail!("ambiguous prefix {prefix}"),
    }
}

async fn daemon_cmd(data_dir: &std::path::Path, cmd: &DaemonCmd) -> Result<()> {
    match cmd {
        DaemonCmd::Start => {
            if RpcClient::connect_from_dir(data_dir).await.is_ok() {
                println!("daemon already running");
                return Ok(());
            }
            start_daemon(data_dir).await?;
            let info = aura_rpc::read_daemon_info(data_dir).unwrap();
            println!("aurad started (pid {}, port {})", info.pid, info.port);
        }
        DaemonCmd::Stop => match aura_rpc::stop_daemon(data_dir).await {
            aura_rpc::DaemonStop::NotRunning => println!("daemon not running"),
            // It answers before it has stopped its sessions; a `start` right
            // after must find the data directory free.
            aura_rpc::DaemonStop::Requested => {
                if wait_until_free(data_dir, STOP_WAIT).await {
                    println!("daemon stopped")
                } else {
                    println!(
                        "stop requested; aurad is still stopping after {}s",
                        STOP_WAIT.as_secs()
                    )
                }
            }
            // Running but not answering (out of open files, say): signalled.
            aura_rpc::DaemonStop::Signalled { pid } => {
                println!("aurad (pid {pid}) did not answer; stopped it")
            }
            aura_rpc::DaemonStop::Unstoppable { pid } => {
                anyhow::bail!("aurad (pid {pid}) does not answer and could not be stopped")
            }
            aura_rpc::DaemonStop::Unidentified { pid } => {
                anyhow::bail!("{}", aura_rpc::unidentified_message(pid))
            }
        },
        DaemonCmd::Status => match RpcClient::connect_from_dir(data_dir).await {
            Ok(c) => {
                if let Some(why) = c.mismatch() {
                    eprintln!("warning: {why}");
                }
                let v = c.call("daemon.info", json!({})).await?;
                println!("{}", serde_json::to_string_pretty(&v)?);
            }
            Err(e) => println!("daemon not running: {e}"),
        },
    }
    Ok(())
}

/// How long `daemon stop` waits for the daemon to let go of the data
/// directory, and starting one waits for a stopping one to.
const STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Wait up to `limit` for no daemon to hold `data_dir`; whether none does.
async fn wait_until_free(data_dir: &std::path::Path, limit: std::time::Duration) -> bool {
    let until = std::time::Instant::now() + limit;
    loop {
        if aura_rpc::data_dir_free(data_dir) {
            return true;
        }
        if std::time::Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

/// Start aurad and wait until it answers. A daemon still stopping holds
/// the data directory, and a new one would refuse to start: wait for it.
async fn start_daemon(data_dir: &std::path::Path) -> Result<()> {
    if !wait_until_free(data_dir, STOP_WAIT).await {
        bail!(
            "another aurad still holds {} after {}s",
            data_dir.display(),
            STOP_WAIT.as_secs()
        );
    }
    let child = spawn_daemon(data_dir)?;
    wait_for_daemon(data_dir, child).await
}

/// Find `aurad` next to this binary (or on PATH) and start it detached.
pub fn spawn_daemon(data_dir: &std::path::Path) -> Result<std::process::Child> {
    let exe = std::env::current_exe()?;
    let sibling = exe.with_file_name(if cfg!(windows) { "aurad.exe" } else { "aurad" });
    let bin = if sibling.exists() {
        sibling
    } else {
        std::path::PathBuf::from("aurad")
    };
    let mut cmd = std::process::Command::new(&bin);
    cmd.arg("--data-dir").arg(data_dir);
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // New session so the daemon survives the terminal / shell exiting.
        unsafe {
            cmd.pre_exec(|| {
                libc_setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Not DETACHED_PROCESS: a console-less daemon makes Windows open a new
        // console window for each console program it starts (git, gh, claude).
        // A hidden console that children inherit keeps them all invisible.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
    cmd.spawn()
        .with_context(|| format!("spawn {}", bin.display()))
}

#[cfg(unix)]
fn libc_setsid() {
    extern "C" {
        fn setsid() -> i32;
    }
    unsafe {
        setsid();
    }
}

async fn wait_for_daemon(data_dir: &std::path::Path, mut child: std::process::Child) -> Result<()> {
    for _ in 0..100 {
        if RpcClient::connect_from_dir(data_dir).await.is_ok() {
            return Ok(());
        }
        // It gave up (another daemon, an install under way): say so now.
        if let Some(status) = child.try_wait()? {
            bail!(
                "aurad exited at start ({status}); see {}",
                data_dir.join("aurad.log").display()
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    bail!("daemon did not come up within 10s")
}

/// Connect, starting the daemon when none runs. A daemon of another version is
/// used as it is, with a warning: replacing it would stop every session on it,
/// including the orchestrator `aura mcp` may be serving.
async fn connect_or_start(data_dir: &std::path::Path) -> Result<RpcClient> {
    let c = match RpcClient::connect_from_dir(data_dir).await {
        Ok(c) => c,
        Err(_) => {
            start_daemon(data_dir).await?;
            RpcClient::connect_from_dir(data_dir).await?
        }
    };
    if let Some(why) = c.mismatch() {
        eprintln!("warning: {why}");
    }
    Ok(c)
}

/// Raw-mode passthrough to a terminal session.
async fn attach_session(client: &RpcClient, id: &str) -> Result<()> {
    use crossterm::terminal;
    let s: Session = client.call_as("session.get", json!({ "id": id })).await?;
    if s.mode != SessionMode::Terminal {
        bail!(
            "session {} is in structured mode; use `aura mode {} terminal` first",
            &id[..8],
            &id[..8]
        );
    }
    let att = client.call("pty.attach", json!({ "id": id })).await?;
    let (cols, rows) = terminal::size().unwrap_or((120, 40));
    client
        .call(
            "pty.resize",
            json!({ "id": id, "cols": cols, "rows": rows }),
        )
        .await?;
    terminal::enable_raw_mode()?;
    let mut stdout = std::io::stdout();
    if let Some(sb) = att["scrollback"].as_str() {
        use base64::Engine;
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(sb) {
            let _ = stdout.write_all(&bytes);
            let _ = stdout.flush();
        }
    }
    let mut out_rx = client.pty_output();
    let mut ev_rx = client.events();
    let (stdin_tx, mut stdin_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    std::thread::spawn(move || {
        use std::io::Read;
        let mut stdin = std::io::stdin();
        let mut buf = [0u8; 1024];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if stdin_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut resize = tokio::time::interval(std::time::Duration::from_millis(500));
    let mut last_size = (cols, rows);
    let result: Result<()> = async {
        loop {
            tokio::select! {
                Some(data) = stdin_rx.recv() => {
                    if data.contains(&0x1c) { // Ctrl+\ detaches
                        break;
                    }
                    client.pty_input(id, &data).await?;
                }
                Ok((sid, data)) = out_rx.recv() => {
                    if sid == id {
                        stdout.write_all(&data)?;
                        stdout.flush()?;
                    }
                }
                Ok(ev) = ev_rx.recv() => {
                    if let Event::ProcessExited { session_id, exit_code, .. } = ev {
                        if session_id == id {
                            let _ = write!(stdout, "\r\n[session exited with code {:?}]\r\n", exit_code);
                            break;
                        }
                    }
                }
                _ = resize.tick() => {
                    if let Ok(sz) = terminal::size() {
                        if sz != last_size {
                            last_size = sz;
                            client.call("pty.resize", json!({ "id": id, "cols": sz.0, "rows": sz.1 })).await?;
                        }
                    }
                }
            }
        }
        Ok(())
    }
    .await;
    let _ = terminal::disable_raw_mode();
    let _ = client.call("pty.detach", json!({ "id": id })).await;
    println!();
    result
}

#[cfg(test)]
mod remote_tests {
    use super::inside_aura_session;
    use std::ffi::OsString;

    #[test]
    fn a_session_is_known_by_its_variables() {
        let none = |_: &str| None;
        assert_eq!(inside_aura_session(none), None);
        let claude = |k: &str| (k == "AURA_SESSION_ID").then(|| OsString::from("abc"));
        assert_eq!(inside_aura_session(claude), Some("AURA_SESSION_ID"));
        let codex = |k: &str| (k == "AURA_SESSION").then(|| OsString::from("1"));
        assert_eq!(inside_aura_session(codex), Some("AURA_SESSION"));
        let empty = |_: &str| Some(OsString::new());
        assert_eq!(inside_aura_session(empty), None);
    }
}
