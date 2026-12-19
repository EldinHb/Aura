//! One `claude -p` child process per structured session.

use crate::parser::{OutboundControl, Parser};
use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use aura_core::*;
use base64::Engine;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};

// Claude Code stores its login UUID in global config. Only deserialize
// that field. API-key sessions use the daemon default, never a secret as id.
async fn login_id() -> Option<uuid::Uuid> {
    #[derive(serde::Deserialize)]
    struct Config {
        #[serde(rename = "oauthAccount")]
        login: Login,
    }
    #[derive(serde::Deserialize)]
    struct Login {
        #[serde(rename = "accountUuid")]
        id: uuid::Uuid,
    }
    if std::env::var_os("ANTHROPIC_API_KEY").is_some()
        || std::env::var_os("CLAUDE_CODE_OAUTH_TOKEN").is_some()
    {
        return None;
    }
    let dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(std::path::PathBuf::from)
        .or_else(dirs::home_dir)?;
    let config = tokio::fs::read(dir.join(".claude.json")).await.ok()?;
    Some(serde_json::from_slice::<Config>(&config).ok()?.login.id)
}

pub struct ClaudeDriver {
    #[allow(dead_code)]
    session_id: String,
    sink: EventSink,
    parser: Arc<Mutex<Parser>>,
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    /// Ask the wait task to kill the child.
    kill_tx: tokio::sync::mpsc::UnboundedSender<()>,
    /// Resolves with the exit code once the child is gone.
    exit_rx: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<Option<i32>>>>,
    /// Set once Aura asks the process to stop: its exit is then no failure,
    /// even when it is killed after the grace period.
    stopping: Arc<AtomicBool>,
}

/// Why the process ended, when that was a failure: a non-zero or missing exit
/// code that nobody asked for. Uses the stderr tail when there is one.
fn exit_message(code: Option<i32>, stopping: bool, stderr_tail: &str) -> Option<String> {
    if stopping || code == Some(0) {
        None
    } else if stderr_tail.trim().is_empty() {
        Some(format!("claude exited with code {code:?}"))
    } else {
        Some(stderr_tail.to_string())
    }
}

/// Flags that hand Claude Code the session's MCP servers, with their tools
/// allowed so they never wait for an approval. `=` keeps the variadic options
/// from swallowing the flags after them.
pub(crate) fn mcp_args(session: &Session) -> Vec<String> {
    if session.mcp_servers.is_empty() {
        return vec![];
    }
    let servers: serde_json::Map<String, Value> = session
        .mcp_servers
        .iter()
        .map(|m| {
            (
                m.name.clone(),
                json!({ "type": "stdio", "command": m.command, "args": m.args }),
            )
        })
        .collect();
    let allowed: Vec<String> = session
        .mcp_servers
        .iter()
        .map(|m| format!("mcp__{}", m.name))
        .collect();
    vec![
        format!("--mcp-config={}", json!({ "mcpServers": servers })),
        format!("--allowedTools={}", allowed.join(",")),
    ]
}

impl ClaudeDriver {
    pub async fn spawn(
        binary: &str,
        session: &Session,
        fork: bool,
        sink: EventSink,
        commands: Arc<Mutex<Vec<SlashCommand>>>,
    ) -> Result<Self> {
        let _ = &commands;
        let mut cmd = Command::new(binary);
        cmd.args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--replay-user-messages",
            "--forward-subagent-text",
            "--permission-prompt-tool",
            "stdio",
        ]);
        if let Some(id) = &session.native_id {
            cmd.args(["--resume", id]);
            if fork {
                cmd.arg("--fork-session");
            }
        }
        if let Some(m) = &session.model {
            cmd.args(["--model", m]);
        }
        if let Some(p) = &session.permission_mode {
            cmd.args(["--permission-mode", p]);
        }
        if let Some(e) = &session.effort {
            cmd.args(["--effort", e]);
        }
        // Not kept with the conversation, so it is passed again on every resume.
        if let Some(i) = &session.instructions {
            cmd.args(["--append-system-prompt", i]);
        }
        cmd.args(mcp_args(session));
        // Aura's Airlock: a hook that stages gated commands and GitHub MCP
        // writes, in every permission mode (see aura_core::airlock).
        if let Some(airlock) = &session.airlock {
            cmd.args(["--settings", &airlock.claude_settings()]);
        }
        cmd.current_dir(&session.cwd);
        cmd.env("AURA_SESSION_ID", &session.id);
        cmd.env("AURA_SESSION", "1");
        if let Some(airlock) = &session.airlock {
            cmd.envs(airlock.env.iter().map(|(k, v)| (k, v)));
            for v in &airlock.remove {
                cmd.env_remove(v);
            }
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd.kill_on_drop(true);
        let mut child =
            aura_core::process::spawn_tokio(&mut cmd).with_context(|| format!("spawn {binary}"))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| anyhow!("no stderr"))?;

        let mut parser = Parser::new(&session.id);
        parser.login_id = login_id().await;
        // What a turn spent is measured from here, and a local command before
        // the first turn keeps these numbers.
        parser.usage = Some(session.usage.clone());
        let parser = Arc::new(Mutex::new(parser));
        let (kill_tx, mut kill_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (exit_tx, exit_rx) = tokio::sync::oneshot::channel::<Option<i32>>();
        let driver = Self {
            session_id: session.id.clone(),
            sink: sink.clone(),
            parser: parser.clone(),
            stdin: tokio::sync::Mutex::new(Some(stdin)),
            kill_tx,
            exit_rx: tokio::sync::Mutex::new(Some(exit_rx)),
            stopping: Arc::new(AtomicBool::new(false)),
        };

        // stderr -> debug log, keep a tail for error reporting.
        let stderr_tail: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(vec![]));
        {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!(target: "claude.stderr", "{line}");
                    let mut t = tail.lock();
                    t.push(line);
                    if t.len() > 20 {
                        t.remove(0);
                    }
                }
            });
        }

        // stdout -> parser -> sink
        {
            let parser = parser.clone();
            let sink = sink.clone();
            let commands = commands.clone();
            let sid = session.id.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                loop {
                    match lines.next_line().await {
                        Ok(Some(line)) => {
                            let line = line.trim();
                            if line.is_empty() {
                                continue;
                            }
                            let v: Value = match serde_json::from_str(line) {
                                Ok(v) => v,
                                Err(e) => {
                                    tracing::debug!("claude: non-json stdout line ({e}): {line}");
                                    continue;
                                }
                            };
                            let events = {
                                let mut p = parser.lock();
                                let evs = p.handle_line(&v);
                                if !p.commands.is_empty() {
                                    *commands.lock() = p.commands.clone();
                                }
                                evs
                            };
                            for ev in events {
                                let _ = sink.send(ev);
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            tracing::debug!("claude: stdout read error for {sid}: {e}");
                            break;
                        }
                    }
                }
            });
        }

        // Wait for exit in the background; report it.
        {
            let parser = parser.clone();
            let sink = sink.clone();
            let sid = session.id.clone();
            let tail = stderr_tail.clone();
            let stopping = driver.stopping.clone();
            tokio::spawn(async move {
                let code = tokio::select! {
                    status = child.wait() => status.ok().and_then(|s| s.code()),
                    _ = kill_rx.recv() => {
                        let _ = child.start_kill();
                        child.wait().await.ok().and_then(|s| s.code())
                    }
                };
                // Give the stdout task a moment to flush the last lines.
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                let message = exit_message(
                    code,
                    stopping.load(Ordering::SeqCst),
                    &tail.lock().join("\n"),
                );
                let mut evs = parser.lock().drain_after_exit(message.as_deref());
                evs.push(Event::ProcessExited {
                    session_id: sid.clone(),
                    exit_code: code,
                    message,
                });
                for ev in evs {
                    let _ = sink.send(ev);
                }
                let _ = exit_tx.send(code);
            });
        }
        Ok(driver)
    }

    async fn write_json(&self, v: &Value) -> Result<()> {
        let mut guard = self.stdin.lock().await;
        let stdin = guard
            .as_mut()
            .ok_or_else(|| anyhow!("claude process is not running"))?;
        let mut line = serde_json::to_string(v)?;
        line.push('\n');
        stdin.write_all(line.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn control_request(&self, request: Value, kind: OutboundControl) -> Result<()> {
        let id = format!("aura-{}", uuid::Uuid::new_v4());
        self.parser.lock().note_outbound(&id, kind);
        self.write_json(&json!({"type": "control_request", "request_id": id, "request": request}))
            .await
    }

    async fn send_text(&self, text: &str) -> Result<()> {
        self.send(Input {
            text: text.to_string(),
            ..Default::default()
        })
        .await
    }
}

#[async_trait]
impl Driver for ClaudeDriver {
    async fn send(&self, input: Input) -> Result<()> {
        let mut content: Vec<Value> = vec![];
        for img in &input.images {
            let (data, media) = match (&img.data, &img.path) {
                (Some(d), _) => (
                    d.clone(),
                    img.media_type.clone().unwrap_or_else(|| "image/png".into()),
                ),
                (None, Some(p)) => {
                    let bytes = tokio::fs::read(p)
                        .await
                        .with_context(|| format!("read image {p}"))?;
                    let media = img
                        .media_type
                        .clone()
                        .unwrap_or_else(|| guess_media_type(p));
                    (
                        base64::engine::general_purpose::STANDARD.encode(bytes),
                        media,
                    )
                }
                (None, None) => continue,
            };
            content.push(json!({"type": "image", "source": {"type": "base64", "media_type": media, "data": data}}));
        }
        if !input.text.is_empty() || content.is_empty() {
            content.push(json!({"type": "text", "text": input.text}));
        }
        let events = self.parser.lock().start_turn(&input.text);
        for ev in events {
            let _ = self.sink.send(ev);
        }
        self.write_json(&json!({"type": "user", "message": {"role": "user", "content": content}}))
            .await
    }

    async fn interrupt(&self) -> Result<()> {
        self.control_request(json!({"subtype": "interrupt"}), OutboundControl::Interrupt)
            .await
    }

    async fn respond_approval(&self, approval_id: &str, decision: ApprovalDecision) -> Result<()> {
        let payload = self
            .parser
            .lock()
            .approval_response(approval_id, &decision)
            .ok_or_else(|| anyhow!("unknown approval {approval_id}"))?;
        self.write_json(&payload).await
    }

    async fn respond_input(&self, response: UserInputResponse) -> Result<()> {
        let payload = self
            .parser
            .lock()
            .input_response(&response)
            .ok_or_else(|| anyhow!("unknown input request {}", response.request_id))?;
        self.write_json(&payload).await
    }

    async fn set(&self, setting: Setting) -> Result<()> {
        match setting {
            Setting::PermissionMode(mode) => {
                self.control_request(
                    json!({"subtype": "set_permission_mode", "mode": mode}),
                    OutboundControl::SetPermissionMode(mode.clone()),
                )
                .await
            }
            Setting::Model(m) => self.send_text(&format!("/model {m}")).await,
            Setting::Effort(e) => self.send_text(&format!("/effort {e}")).await,
            Setting::SandboxMode(_) => bail!("Claude Code has no sandbox mode setting"),
        }
    }

    async fn action(&self, name: &str, params: Value) -> Result<Value> {
        match name {
            "compact" => {
                let instr = params
                    .get("instructions")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.send_text(format!("/compact {instr}").trim_end())
                    .await?;
                Ok(json!({"ok": true}))
            }
            "slash" => {
                let cmd = params
                    .get("command")
                    .and_then(Value::as_str)
                    .ok_or_else(|| anyhow!("missing command"))?;
                self.send_text(cmd).await?;
                Ok(json!({"ok": true}))
            }
            other => bail!("action `{other}` not supported by Claude provider"),
        }
    }

    async fn stop(&self) -> Result<()> {
        self.stopping.store(true, Ordering::SeqCst);
        // Closing stdin makes claude finish the current turn and exit.
        {
            let mut guard = self.stdin.lock().await;
            if let Some(mut stdin) = guard.take() {
                let _ = stdin.shutdown().await;
            }
        }
        let rx = self.exit_rx.lock().await.take();
        if let Some(rx) = rx {
            if tokio::time::timeout(std::time::Duration::from_secs(5), rx)
                .await
                .is_err()
            {
                let _ = self.kill_tx.send(());
            }
        }
        Ok(())
    }
}

fn guess_media_type(path: &str) -> String {
    match std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        _ => "image/png",
    }
    .to_string()
}

impl Drop for ClaudeDriver {
    fn drop(&mut self) {
        // Ensure the child does not outlive the driver if `stop` was never called.
        self.stopping.store(true, Ordering::SeqCst);
        let _ = self.kill_tx.send(());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sessions whose agent finished, and whose driver the manager then drops
    /// (it does on `ProcessExited`), leave none of their pipes open.
    #[cfg(unix)]
    #[tokio::test]
    async fn finished_agents_leave_no_pipes_open() {
        // Counted in a process of its own: other tests open files meanwhile.
        if !aura_core::test_support::in_own_process(concat!(
            module_path!(),
            "::finished_agents_leave_no_pipes_open"
        )) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("claude");
        // Says something on both pipes, then ends like a crashed or finished agent.
        aura_core::test_support::write_script(&bin, "#!/bin/sh\necho '{}'\necho bye >&2\nexit 0\n");
        let bin = bin.to_string_lossy().into_owned();
        let session = Session::new(&CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: dir.path().to_string_lossy().into_owned(),
            ..Default::default()
        });
        let fds = || std::fs::read_dir("/dev/fd").unwrap().count();
        let run = || async {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let driver = ClaudeDriver::spawn(&bin, &session, false, tx.into(), Default::default())
                .await
                .unwrap();
            while let Some(ev) = rx.recv().await {
                if matches!(ev, Event::ProcessExited { .. }) {
                    break;
                }
            }
            drop(driver);
        };
        run().await;
        let before = fds();
        for _ in 0..25 {
            run().await;
        }
        // The stdout and stderr readers end with the pipes; give them a moment.
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let after = fds();
        assert!(
            after <= before + 2,
            "{before} descriptors open before, {after} after 25 agents"
        );
    }

    #[test]
    fn an_exit_aura_asked_for_is_no_failure_even_when_killed() {
        // Killed after the grace period of a stop: no exit code (a signal).
        assert_eq!(exit_message(None, true, "Killed"), None);
        assert_eq!(exit_message(Some(1), true, ""), None);
        assert_eq!(exit_message(Some(0), false, "noise"), None);
        assert_eq!(
            exit_message(None, false, ""),
            Some("claude exited with code None".into())
        );
        assert_eq!(
            exit_message(Some(1), false, "API error"),
            Some("API error".into())
        );
    }

    #[test]
    fn mcp_servers_are_passed_with_their_tools_allowed() {
        let mut s = Session::new(&CreateSessionOpts {
            provider: ProviderKind::Claude,
            cwd: "/tmp".into(),
            ..Default::default()
        });
        assert!(mcp_args(&s).is_empty());
        s.mcp_servers = vec![McpServer {
            name: "aura".into(),
            command: "/bin/aura".into(),
            args: vec!["mcp".into(), "--orchestrator".into(), "x".into()],
        }];
        let args = mcp_args(&s);
        let config: Value =
            serde_json::from_str(args[0].strip_prefix("--mcp-config=").unwrap()).unwrap();
        assert_eq!(
            config,
            json!({ "mcpServers": { "aura": { "type": "stdio", "command": "/bin/aura", "args": ["mcp", "--orchestrator", "x"] } } })
        );
        assert_eq!(args[1], "--allowedTools=mcp__aura");
    }
}
