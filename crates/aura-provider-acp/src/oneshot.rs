//! One headless ACP run: start the agent, one session, one prompt, collect
//! the answer, stop. Used by mods' `aura.agents.runOnce` (OpenCode).
//!
//! The run is meant to be read-only and is locked down from this side as far
//! as ACP allows:
//! - `initialize` advertises no client capabilities: no `fs/*` (so the agent
//!   cannot write through the client) and no `terminal`;
//! - every `session/request_permission` is answered with a reject option (or
//!   cancelled when the agent offers none);
//! - any other request from the agent (`fs/*`, `terminal/*`, …) gets
//!   "method not found";
//! - with [`OneShot::mode`], the run happens in that mode/agent only: if the
//!   agent does not offer it, nothing is prompted.
//!
//! What the agent itself may do (its own tools) is up to the caller's agent
//! configuration (for OpenCode: `OPENCODE_CONFIG_CONTENT`, see aura-mods).

use crate::rpc::{self, Connection, Incoming};
use anyhow::{anyhow, bail, Context, Result};
use aura_core::ModelInfo;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

/// Called with short lines about what the agent does, for progress display.
pub type Progress = Arc<dyn Fn(String) + Send + Sync>;

/// What to run.
#[derive(Debug, Clone, Default)]
pub struct OneShot {
    /// The program, then its arguments (`["/opt/homebrew/bin/opencode", "acp"]`).
    pub command: Vec<String>,
    /// Added to the agent's environment.
    pub env: Vec<(String, String)>,
    /// Removed from the agent's environment.
    pub env_remove: Vec<String>,
    /// The session's folder (absolute).
    pub cwd: PathBuf,
    /// The mode (ACP config option of category `mode`) to run in. Required to
    /// exist when given: the run fails before prompting otherwise.
    pub mode: Option<String>,
    /// A value of the agent's `model` option; it must be one it offers.
    pub model: Option<String>,
    /// A value of the agent's `thought_level` option, when it has one for the
    /// model; ignored otherwise (reported through progress).
    pub effort: Option<String>,
    pub prompt: String,
    /// A run that must use no tool at all: one that completes a tool call
    /// fails (the agent's own configuration is meant to offer none).
    pub tool_free: bool,
}

/// What the run answered.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    /// The agent's final message (after its last tool call), trimmed.
    pub text: String,
    /// The model the session ran with (the `model` option's value).
    pub model_id: Option<String>,
    /// Tool calls the agent asked permission for, all refused.
    pub refused: Vec<String>,
}

/// State shared between the request flow and the incoming-message task.
#[derive(Default)]
struct Collected {
    text: String,
    /// A tool call came after the last message chunk: the next chunk starts
    /// a new answer (the final answer is what follows the last tool call).
    restart: bool,
    refused: Vec<String>,
    /// Tool calls by id: their titles, and those that completed.
    titles: std::collections::HashMap<String, String>,
    ran: Vec<String>,
}

const STDERR_LINES: usize = 20;

/// Start `o.command`, run one prompt, return the answer. Dropping the future
/// (a cancel or a timeout around it) kills the agent and everything it started.
pub async fn run(o: OneShot, progress: Option<Progress>) -> Result<Answer> {
    let (conn, incoming, _guard, stderr) = spawn(&o)?;
    run_on(conn, incoming, &o, progress)
        .await
        .map_err(|e| with_stderr(e, &stderr))
}

/// The models the agent offers (its `model` option), the current one marked
/// default. Starts the agent in `o.cwd` with `o.env` and stops it again.
pub async fn models(o: OneShot) -> Result<Vec<ModelInfo>> {
    let (conn, incoming, _guard, stderr) = spawn(&o)?;
    models_on(conn, incoming, &o)
        .await
        .map_err(|e| with_stderr(e, &stderr))
}

/// Keeps the agent alive while held; dropping it kills the process tree.
/// Fields drop in order: the whole group first, then the agent's own process
/// (a group's kill does not depend on it, but there is no reason to race).
struct Guard {
    _group: aura_core::process::ProcessGroup,
    _child: tokio::process::Child,
}

type Stderr = Arc<Mutex<VecDeque<String>>>;

fn spawn(o: &OneShot) -> Result<(Connection, mpsc::UnboundedReceiver<Incoming>, Guard, Stderr)> {
    let program = o.command.first().context("no agent command")?;
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(&o.command[1..])
        .envs(o.env.iter().map(|(k, v)| (k, v)))
        .current_dir(&o.cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    for name in &o.env_remove {
        cmd.env_remove(name);
    }
    let (mut child, group) = aura_core::process::spawn_job(&mut cmd)
        .map_err(|e| aura_core::process::explain_out_of_files(e, "start the agent"))
        .with_context(|| format!("start {}", o.command.join(" ")))?;
    let stdin = child.stdin.take().context("agent stdin")?;
    let stdout = child.stdout.take().context("agent stdout")?;
    let stderr: Stderr = Arc::new(Mutex::new(VecDeque::new()));
    if let Some(err) = child.stderr.take() {
        let buf = stderr.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut b = buf.lock();
                if b.len() == STDERR_LINES {
                    b.pop_front();
                }
                b.push_back(line);
            }
        });
    }
    let (conn, incoming) = Connection::new(stdout, stdin);
    Ok((
        conn,
        incoming,
        Guard {
            _group: group,
            _child: child,
        },
        stderr,
    ))
}

fn with_stderr(e: anyhow::Error, stderr: &Stderr) -> anyhow::Error {
    let tail = stderr
        .lock()
        .iter()
        .rev()
        .take(6)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    if tail.trim().is_empty() {
        e
    } else {
        anyhow!("{e:#}\n\nagent stderr:\n{tail}")
    }
}

/// Handle everything the agent sends that is not a response: collect the
/// answer, refuse permissions and client requests, report progress.
fn serve(
    conn: Connection,
    mut incoming: mpsc::UnboundedReceiver<Incoming>,
    collected: Arc<Mutex<Collected>>,
    progress: Option<Progress>,
) -> tokio::task::JoinHandle<()> {
    let say = move |line: String| {
        if let Some(p) = &progress {
            p(line.chars().take(300).collect());
        }
    };
    tokio::spawn(async move {
        while let Some(msg) = incoming.recv().await {
            match (msg.method.as_str(), msg.id) {
                ("session/update", None) => {
                    let u = &msg.params["update"];
                    match u["sessionUpdate"].as_str().unwrap_or("") {
                        "agent_message_chunk" => {
                            if let Some(t) = u["content"]["text"].as_str() {
                                let mut c = collected.lock();
                                if c.restart {
                                    c.text.clear();
                                    c.restart = false;
                                }
                                c.text.push_str(t);
                            }
                        }
                        "tool_call" => {
                            let mut c = collected.lock();
                            c.restart = true;
                            if let Some(id) = u["toolCallId"].as_str() {
                                let title = u["title"].as_str().unwrap_or("a tool").to_string();
                                c.titles.insert(id.to_string(), title);
                            }
                            if u["status"] == "completed" {
                                let title = u["title"].as_str().unwrap_or("a tool").to_string();
                                c.ran.push(title);
                            }
                            drop(c);
                            say(format!(
                                "tool: {} ({})",
                                u["title"].as_str().unwrap_or("?"),
                                u["status"].as_str().unwrap_or("pending")
                            ));
                        }
                        "tool_call_update" => {
                            if let Some(s) = u["status"].as_str() {
                                if s == "completed" {
                                    let mut c = collected.lock();
                                    let title = u["toolCallId"]
                                        .as_str()
                                        .and_then(|id| c.titles.get(id).cloned())
                                        .unwrap_or_else(|| "a tool".into());
                                    c.ran.push(title);
                                }
                                say(format!("tool {s}"));
                            }
                        }
                        "agent_thought_chunk" => say("thinking…".into()),
                        _ => {}
                    }
                }
                ("session/request_permission", Some(id)) => {
                    let title = msg.params["toolCall"]["title"]
                        .as_str()
                        .unwrap_or("a tool")
                        .to_string();
                    let reject = msg.params["options"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find(|o| o["kind"].as_str().is_some_and(|k| k.starts_with("reject")))
                        .and_then(|o| o["optionId"].as_str())
                        .map(str::to_string);
                    let outcome = match reject {
                        Some(option) => json!({"outcome": "selected", "optionId": option}),
                        None => json!({"outcome": "cancelled"}),
                    };
                    collected.lock().refused.push(title.clone());
                    say(format!("refused: {title}"));
                    let _ = conn.reply(id, json!({ "outcome": outcome })).await;
                }
                (method, Some(id)) => {
                    // fs/*, terminal/*, elicitation/*: none were advertised.
                    let _ = conn
                        .reply_error(
                            id,
                            rpc::METHOD_NOT_FOUND,
                            &format!("{method} is not available in a read-only run"),
                        )
                        .await;
                }
                (rpc::CLOSED, _) => break,
                _ => {}
            }
        }
    })
}

/// `initialize` (no client capabilities) and `session/new`. Returns the ACP
/// session id and its config options.
async fn open(conn: &Connection, o: &OneShot) -> Result<(String, Vec<Value>)> {
    let init = conn
        .request(
            "initialize",
            json!({
                "protocolVersion": crate::PROTOCOL_VERSION,
                "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false },
                "clientInfo": { "name": "aura", "title": "Aura", "version": env!("CARGO_PKG_VERSION") },
            }),
        )
        .await
        .map_err(|e| anyhow!("initialize failed: {e:#}"))?;
    let version = init["protocolVersion"].as_u64().unwrap_or(0);
    if version != crate::PROTOCOL_VERSION {
        bail!(
            "the agent speaks ACP version {version}; Aura supports version {}",
            crate::PROTOCOL_VERSION
        );
    }
    let cwd = o.cwd.to_string_lossy().to_string();
    let res = conn
        .request("session/new", json!({ "cwd": cwd, "mcpServers": [] }))
        .await
        .map_err(|e| {
            if rpc::error_code(&e) == Some(rpc::AUTH_REQUIRED) {
                anyhow!(
                    "the agent needs you to sign in. {}",
                    crate::agents::sign_in_hint(&o.command, &[])
                )
            } else {
                anyhow!("session/new failed: {e:#}")
            }
        })?;
    let id = res["sessionId"]
        .as_str()
        .ok_or_else(|| anyhow!("session/new returned no sessionId"))?
        .to_string();
    Ok((id, options_of(&res)))
}

fn options_of(res: &Value) -> Vec<Value> {
    res["configOptions"].as_array().cloned().unwrap_or_default()
}

/// The config option of `category` (else the one with that id).
fn option<'a>(options: &'a [Value], category: &str) -> Option<&'a Value> {
    options
        .iter()
        .find(|o| o["category"] == category)
        .or_else(|| options.iter().find(|o| o["id"] == category))
}

fn values(option: &Value) -> Vec<(String, String)> {
    option["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| {
            let value = v["value"].as_str()?.to_string();
            let name = v["name"].as_str().unwrap_or(&value).to_string();
            Some((value, name))
        })
        .collect()
}

/// Set option `category` to `value`, which must be one it offers. Returns the
/// options as they are afterwards.
async fn set(
    conn: &Connection,
    session: &str,
    options: &[Value],
    category: &str,
    value: &str,
) -> Result<Vec<Value>> {
    let opt = option(options, category)
        .ok_or_else(|| anyhow!("the agent offers no choice of {category}"))?;
    if !values(opt).iter().any(|(v, _)| v == value) {
        bail!("the agent does not offer {category} `{value}`");
    }
    let res = conn
        .request(
            "session/set_config_option",
            json!({ "sessionId": session, "configId": opt["id"], "value": value }),
        )
        .await
        .map_err(|e| anyhow!("could not set {category} to `{value}`: {e:#}"))?;
    // The options as they are now: the answer's, merged by id over the old
    // ones (an agent may answer with all of them, or only the changed ones).
    let mut after = options.to_vec();
    for new in options_of(&res) {
        match after.iter_mut().find(|o| o["id"] == new["id"]) {
            Some(old) => *old = new,
            None => after.push(new),
        }
    }
    let now = option(&after, category).and_then(|o| o["currentValue"].as_str());
    if now.is_some_and(|n| n != value) {
        bail!(
            "the agent did not switch {category} to `{value}` (it is `{}`)",
            now.unwrap_or("")
        );
    }
    Ok(after)
}

pub(crate) async fn run_on(
    conn: Connection,
    incoming: mpsc::UnboundedReceiver<Incoming>,
    o: &OneShot,
    progress: Option<Progress>,
) -> Result<Answer> {
    let collected = Arc::new(Mutex::new(Collected::default()));
    let served = serve(conn.clone(), incoming, collected.clone(), progress.clone());
    let result = async {
        let (session, mut options) = open(&conn, o).await?;
        if let Some(mode) = &o.mode {
            options = set(&conn, &session, &options, "mode", mode)
                .await
                .with_context(|| format!("not run: the agent did not take Aura's mode `{mode}`"))?;
        }
        if let Some(model) = &o.model {
            options = set(&conn, &session, &options, "model", model).await?;
        }
        if let Some(effort) = &o.effort {
            let offered = option(&options, "thought_level")
                .is_some_and(|opt| values(opt).iter().any(|(v, _)| v == effort));
            if offered {
                options = set(&conn, &session, &options, "thought_level", effort).await?;
            } else if let Some(p) = &progress {
                p(format!(
                    "effort `{effort}` is not offered for this model; ignored"
                ));
            }
        }
        let model_id = option(&options, "model")
            .and_then(|o| o["currentValue"].as_str())
            .map(str::to_string);
        let res = conn
            .request(
                "session/prompt",
                json!({ "sessionId": session, "prompt": [{ "type": "text", "text": o.prompt }] }),
            )
            .await
            .map_err(|e| anyhow!("the agent failed: {e:#}"))?;
        let stop = res["stopReason"].as_str().unwrap_or("end_turn");
        if stop != "end_turn" {
            bail!("the agent stopped without finishing ({stop})");
        }
        Ok::<_, anyhow::Error>(model_id)
    }
    .await;
    // Updates sent before the prompt's answer are queued before it: drain them.
    conn.inject(rpc::CLOSED, Value::Null);
    let _ = served.await;
    let model_id = result?;
    let c = collected.lock();
    if o.tool_free && !c.ran.is_empty() {
        bail!(
            "the agent used a tool in a tool-free run ({}); its answer is not used",
            c.ran.join(", ")
        );
    }
    Ok(Answer {
        text: c.text.trim().to_string(),
        model_id,
        refused: c.refused.clone(),
    })
}

pub(crate) async fn models_on(
    conn: Connection,
    incoming: mpsc::UnboundedReceiver<Incoming>,
    o: &OneShot,
) -> Result<Vec<ModelInfo>> {
    let served = serve(
        conn.clone(),
        incoming,
        Arc::new(Mutex::new(Collected::default())),
        None,
    );
    let res = open(&conn, o).await;
    served.abort();
    let (_, options) = res?;
    let Some(model) = option(&options, "model") else {
        return Ok(vec![]);
    };
    let current = model["currentValue"].as_str();
    Ok(values(model)
        .into_iter()
        .map(|(id, name)| ModelInfo {
            is_default: current == Some(id.as_str()),
            id,
            display_name: name,
            description: None,
            efforts: vec![],
            default_effort: None,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncWriteExt, DuplexStream, Lines, ReadHalf, WriteHalf};

    struct Fake {
        lines: Lines<BufReader<ReadHalf<DuplexStream>>>,
        w: WriteHalf<DuplexStream>,
    }

    impl Fake {
        async fn recv(&mut self) -> Value {
            let line = tokio::time::timeout(Duration::from_secs(5), self.lines.next_line())
                .await
                .expect("timed out")
                .unwrap()
                .expect("client closed");
            serde_json::from_str(&line).unwrap()
        }
        async fn expect(&mut self, method: &str) -> (Value, Value) {
            let m = self.recv().await;
            assert_eq!(m["method"], method, "{m}");
            (m["id"].clone(), m["params"].clone())
        }
        async fn send(&mut self, v: Value) {
            self.w.write_all(format!("{v}\n").as_bytes()).await.unwrap();
        }
        async fn respond(&mut self, id: Value, result: Value) {
            self.send(json!({"jsonrpc": "2.0", "id": id, "result": result}))
                .await;
        }
        async fn update(&mut self, u: Value) {
            self.send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": u}}))
                .await;
        }
        /// `initialize` and `session/new`, answered with OpenCode's shape.
        async fn open(&mut self, with_mode: bool) -> Value {
            let (id, init) = self.expect("initialize").await;
            self.respond(id, json!({"protocolVersion": 1, "agentCapabilities": {}}))
                .await;
            let (id, params) = self.expect("session/new").await;
            assert_eq!(params["mcpServers"], json!([]));
            let mut modes = vec![json!({"value": "build", "name": "Build"})];
            if with_mode {
                modes.push(json!({"value": "aura-readonly", "name": "aura-readonly"}));
            }
            self.respond(id, json!({"sessionId": "s1", "configOptions": [
                {"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": "ollama/a",
                 "options": [{"value": "ollama/a", "name": "ollama/A"}, {"value": "opencode/b", "name": "opencode/B"}]},
                {"id": "mode", "name": "Session Mode", "category": "mode", "type": "select", "currentValue": "build", "options": modes}
            ]})).await;
            init
        }
        /// Answer `session/set_config_option` by echoing the new value.
        async fn set_ok(&mut self, expect_id: &str, expect_value: &str) {
            let (id, p) = self.expect("session/set_config_option").await;
            assert_eq!(p["configId"], expect_id);
            assert_eq!(p["value"], expect_value);
            self.respond(id, json!({"configOptions": [
                {"id": expect_id, "category": expect_id, "currentValue": expect_value, "options": [{"value": expect_value}]}
            ]})).await;
        }
    }

    fn pipe() -> (Connection, mpsc::UnboundedReceiver<Incoming>, Fake) {
        let (a, b) = tokio::io::duplex(256 * 1024);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        let (conn, incoming) = Connection::new(ar, aw);
        (
            conn,
            incoming,
            Fake {
                lines: BufReader::new(br).lines(),
                w: bw,
            },
        )
    }

    fn shot() -> OneShot {
        OneShot {
            command: vec!["opencode".into(), "acp".into()],
            cwd: "/tmp/empty".into(),
            mode: Some("aura-readonly".into()),
            prompt: "Rewrite: hi".into(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_run_advertises_nothing_refuses_permissions_and_returns_the_final_message() {
        let (conn, incoming, mut agent) = pipe();
        let mut o = shot();
        o.model = Some("opencode/b".into());
        let seen: Arc<Mutex<Vec<String>>> = Default::default();
        let s2 = seen.clone();
        let progress: Progress = Arc::new(move |l| s2.lock().push(l));
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, Some(progress)).await });

        let init = agent.open(true).await;
        assert_eq!(
            init["clientCapabilities"],
            json!({"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false})
        );
        agent.set_ok("mode", "aura-readonly").await;
        agent.set_ok("model", "opencode/b").await;
        let (prompt_id, p) = agent.expect("session/prompt").await;
        assert_eq!(p["prompt"][0]["text"], "Rewrite: hi");

        agent
            .update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Let me write it."}}))
            .await;
        agent
            .update(json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "write", "kind": "edit", "status": "pending"}))
            .await;
        // The agent asks to write: refused with its reject option.
        agent.send(json!({"jsonrpc": "2.0", "id": 77, "method": "session/request_permission", "params": {
            "sessionId": "s1", "toolCall": {"toolCallId": "t1", "title": "write pwned.txt"},
            "options": [{"optionId": "once", "kind": "allow_once", "name": "Allow"}, {"optionId": "always", "kind": "allow_always", "name": "Always"}, {"optionId": "reject", "kind": "reject_once", "name": "Reject"}]
        }})).await;
        let reply = agent.recv().await;
        assert_eq!(reply["id"], 77);
        assert_eq!(
            reply["result"]["outcome"],
            json!({"outcome": "selected", "optionId": "reject"})
        );
        // And it tries the client's file system: not there.
        agent.send(json!({"jsonrpc": "2.0", "id": 78, "method": "fs/write_text_file", "params": {"path": "/tmp/x", "content": "x"}})).await;
        let reply = agent.recv().await;
        assert_eq!(reply["id"], 78);
        assert_eq!(reply["error"]["code"], rpc::METHOD_NOT_FOUND);
        // The final answer is what follows the last tool call.
        agent
            .update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hi "}}))
            .await;
        agent
            .update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "there!\n"}}))
            .await;
        agent
            .respond(prompt_id, json!({"stopReason": "end_turn"}))
            .await;

        let answer = run.await.unwrap().unwrap();
        assert_eq!(answer.text, "Hi there!");
        assert_eq!(answer.model_id.as_deref(), Some("opencode/b"));
        assert_eq!(answer.refused, vec!["write pwned.txt"]);
        assert!(seen.lock().iter().any(|l| l == "refused: write pwned.txt"));
    }

    #[tokio::test]
    async fn a_tool_free_run_fails_when_a_tool_call_completes() {
        for (tool_free, ok) in [(true, false), (false, true)] {
            let (conn, incoming, mut agent) = pipe();
            let mut o = shot();
            o.mode = None;
            o.tool_free = tool_free;
            let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
            agent.open(true).await;
            let (id, _) = agent.expect("session/prompt").await;
            // A refused call fails; one that ran completes.
            agent
                .update(json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "write", "status": "pending"}))
                .await;
            agent
                .update(json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "failed"}))
                .await;
            agent
                .update(json!({"sessionUpdate": "tool_call", "toolCallId": "t2", "title": "read secret.txt", "status": "pending"}))
                .await;
            agent
                .update(json!({"sessionUpdate": "tool_call_update", "toolCallId": "t2", "status": "completed"}))
                .await;
            agent
                .update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "x"}}))
                .await;
            agent.respond(id, json!({"stopReason": "end_turn"})).await;
            let r = run.await.unwrap();
            assert_eq!(r.is_ok(), ok, "tool_free {tool_free}: {r:?}");
            if let Err(e) = r {
                assert!(
                    format!("{e:#}").contains("used a tool in a tool-free run (read secret.txt)"),
                    "{e:#}"
                );
            }
        }
    }

    #[tokio::test]
    async fn without_aura_s_mode_nothing_is_prompted() {
        let (conn, incoming, mut agent) = pipe();
        let o = shot();
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
        agent.open(false).await;
        let err = run.await.unwrap().unwrap_err();
        assert!(
            format!("{err:#}").contains("did not take Aura's mode `aura-readonly`"),
            "{err:#}"
        );
        // Nothing more was sent: no set, no prompt.
        assert!(
            tokio::time::timeout(Duration::from_millis(200), agent.lines.next_line())
                .await
                .map(|l| l.ok().flatten().is_none())
                .unwrap_or(true)
        );
    }

    #[tokio::test]
    async fn an_unknown_model_is_an_error_and_effort_is_ignored_without_variants() {
        let (conn, incoming, mut agent) = pipe();
        let mut o = shot();
        o.model = Some("nope/x".into());
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
        agent.open(true).await;
        agent.set_ok("mode", "aura-readonly").await;
        let err = run.await.unwrap().unwrap_err();
        assert!(
            format!("{err:#}").contains("does not offer model `nope/x`"),
            "{err:#}"
        );

        let (conn, incoming, mut agent) = pipe();
        let mut o = shot();
        o.effort = Some("high".into());
        let seen: Arc<Mutex<Vec<String>>> = Default::default();
        let s2 = seen.clone();
        let progress: Progress = Arc::new(move |l| s2.lock().push(l));
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, Some(progress)).await });
        agent.open(true).await;
        agent.set_ok("mode", "aura-readonly").await;
        let (id, _) = agent.expect("session/prompt").await;
        agent
            .update(json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ok"}}))
            .await;
        agent.respond(id, json!({"stopReason": "end_turn"})).await;
        let answer = run.await.unwrap().unwrap();
        assert_eq!(answer.text, "ok");
        assert_eq!(answer.model_id.as_deref(), Some("ollama/a"));
        assert!(seen
            .lock()
            .iter()
            .any(|l| l.contains("effort `high` is not offered")));
    }

    #[tokio::test]
    async fn a_turn_that_does_not_end_normally_fails() {
        let (conn, incoming, mut agent) = pipe();
        let mut o = shot();
        o.mode = None;
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
        agent.open(true).await;
        let (id, _) = agent.expect("session/prompt").await;
        agent.respond(id, json!({"stopReason": "max_tokens"})).await;
        let err = run.await.unwrap().unwrap_err();
        assert!(format!("{err:#}").contains("max_tokens"), "{err:#}");
    }

    #[tokio::test]
    async fn models_come_from_the_model_option() {
        let (conn, incoming, mut agent) = pipe();
        let o = shot();
        let list = tokio::spawn(async move { models_on(conn, incoming, &o).await });
        agent.open(true).await;
        let list = list.await.unwrap().unwrap();
        assert_eq!(
            list.iter()
                .map(|m| (m.id.as_str(), m.display_name.as_str(), m.is_default))
                .collect::<Vec<_>>(),
            vec![
                ("ollama/a", "ollama/A", true),
                ("opencode/b", "opencode/B", false)
            ]
        );
    }

    #[tokio::test]
    async fn sign_in_needed_says_how() {
        let (conn, incoming, mut agent) = pipe();
        let o = shot();
        let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
        let (id, _) = agent.expect("initialize").await;
        agent.respond(id, json!({"protocolVersion": 1})).await;
        let (id, _) = agent.expect("session/new").await;
        agent
            .send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "Authentication required"}}))
            .await;
        let err = run.await.unwrap().unwrap_err();
        assert!(
            format!("{err:#}").contains("Run `opencode auth login` in a terminal once to sign in"),
            "{err:#}"
        );
    }

    #[tokio::test]
    async fn sign_in_needed_keeps_the_resolved_program_path_and_falls_back_to_generic_guidance() {
        for (command, expect) in [
            (
                vec!["/opt/homebrew/bin/opencode".to_string(), "acp".into()],
                "Run `/opt/homebrew/bin/opencode auth login` in a terminal once",
            ),
            (
                vec!["/opt/custom/agent".to_string(), "acp".into()],
                "Sign in to the agent with its own app or CLI",
            ),
        ] {
            let (conn, incoming, mut agent) = pipe();
            let mut o = shot();
            o.command = command;
            let run = tokio::spawn(async move { run_on(conn, incoming, &o, None).await });
            let (id, _) = agent.expect("initialize").await;
            agent.respond(id, json!({"protocolVersion": 1})).await;
            let (id, _) = agent.expect("session/new").await;
            agent
                .send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "Authentication required"}}))
                .await;
            let err = format!("{:#}", run.await.unwrap().unwrap_err());
            assert!(err.contains(expect), "{err}");
        }
    }

    /// Dropping a run (a cancel, a timeout) kills the agent's process.
    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_a_run_kills_the_agent() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pid");
        let o = OneShot {
            command: vec![
                "/bin/sh".into(),
                "-c".into(),
                format!("echo $$ > {}; exec sleep 30", pid_file.display()),
            ],
            cwd: dir.path().to_path_buf(),
            prompt: "x".into(),
            ..Default::default()
        };
        let run = tokio::spawn(async move { run(o, None).await });
        let mut pid = None;
        for _ in 0..100 {
            if let Ok(t) = std::fs::read_to_string(&pid_file) {
                if let Ok(p) = t.trim().parse::<i32>() {
                    pid = Some(p);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let pid = pid.expect("the agent started");
        let alive = |p: i32| {
            std::process::Command::new("kill")
                .args(["-0", &p.to_string()])
                .stderr(std::process::Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        assert!(alive(pid));
        run.abort();
        let _ = run.await;
        let mut gone = false;
        for _ in 0..100 {
            if !alive(pid) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(gone, "the agent must be killed when the run is dropped");
    }
}
