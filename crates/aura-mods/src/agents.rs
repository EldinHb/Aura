//! `aura.agents.runOnce`: one headless, read-only agent run.
//!
//! Generalizes the former pre-review runner (crates/aura-review/src/runner.rs):
//! the agent reads the files under `cwd` and answers on stdout, optionally
//! constrained to a JSON schema. It gets no GitHub credentials (the token
//! variables are removed and `GH_CONFIG_DIR` points at an empty directory),
//! no MCP servers, no web access and no write tools.
//!
//! OpenCode runs through ACP (`opencode acp`, see
//! `aura_provider_acp::oneshot`), locked down in three layers: Aura's client
//! offers no file system or terminal and refuses every permission request;
//! `OPENCODE_CONFIG_CONTENT` denies every OpenCode permission but reading,
//! globbing and grepping inside the folder (globally and for Aura's own
//! agent, which the session must switch to or nothing runs); project config
//! and Claude Code compatibility files are not loaded. OpenCode has no schema
//! option: the schema goes into the prompt and the reply is checked here.

use crate::runtime::ModError;
use serde::Deserialize;
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunArgs {
    pub provider: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    pub prompt: String,
    pub cwd: String,
    #[serde(default)]
    pub json_schema: Option<Value>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

pub type Progress = Arc<dyn Fn(String) + Send + Sync>;

/// The model that did most of the work in Claude's `modelUsage`.
pub fn claude_model(output: &Value) -> Option<String> {
    let usage = output.get("modelUsage")?.as_object()?;
    usage
        .iter()
        .max_by_key(|(_, u)| u.get("outputTokens").and_then(Value::as_u64).unwrap_or(0))
        .map(|(id, _)| id.clone())
}

/// OpenCode's agent for runs: Aura defines it in the run's config, with only
/// reading inside the folder allowed (see [`opencode_config`]).
pub const OPENCODE_AGENT: &str = "aura-readonly";

/// What OpenCode may do in a run: read, glob and grep inside the folder (no
/// `.env` files), nothing else: no edit/write/patch, shell, web fetch or
/// search, subagents, skills, questions, MCP tools or other folders. Rules are
/// "last match wins"; OpenCode puts these after the user's global rules, and
/// [`OPENCODE_AGENT`]'s after everything else for that agent.
pub fn opencode_config() -> Value {
    let rules = json!([
        {"action": "*", "resource": "*", "effect": "deny"},
        {"action": "read", "resource": "*", "effect": "allow"},
        {"action": "glob", "resource": "*", "effect": "allow"},
        {"action": "grep", "resource": "*", "effect": "allow"},
        {"action": "external_directory", "resource": "*", "effect": "deny"},
        {"action": "read", "resource": "*.env", "effect": "deny"},
        {"action": "read", "resource": "*.env.*", "effect": "deny"}
    ]);
    json!({
        "$schema": "https://opencode.ai/config.json",
        "permissions": rules,
        "agents": {
            OPENCODE_AGENT: {
                "mode": "primary",
                "description": "Aura: one read-only run",
                "permissions": rules,
            }
        },
        "snapshots": false,
        "update": "disable",
    })
}

/// The environment of an OpenCode run (on top of aurad's, GitHub tokens removed).
pub fn opencode_env(gh_config_dir: &std::path::Path) -> Vec<(String, String)> {
    vec![
        (
            "OPENCODE_CONFIG_CONTENT".into(),
            opencode_config().to_string(),
        ),
        // No opencode.json, .opencode/ or AGENTS.md from the folder.
        ("OPENCODE_DISABLE_PROJECT_CONFIG".into(), "1".into()),
        // No CLAUDE.md or .claude skills.
        ("OPENCODE_DISABLE_CLAUDE_CODE".into(), "1".into()),
        ("OPENCODE_DISABLE_AUTOUPDATE".into(), "1".into()),
        (
            "GH_CONFIG_DIR".into(),
            gh_config_dir.to_string_lossy().to_string(),
        ),
    ]
}

const GITHUB_TOKENS: [&str; 4] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];

fn opencode_bin() -> Option<String> {
    aura_core::which::find_binary("opencode", "AURA_OPENCODE_BIN", &[])
}

/// The prompt with the schema the answer must match (for agents without a
/// schema option).
pub fn schema_prompt(prompt: &str, schema: &Value) -> String {
    format!(
        "{prompt}\n\nAnswer with one JSON value and nothing else (no other text, no code fence) that matches this JSON Schema:\n{schema}"
    )
}

/// The JSON in `reply`, checked against `schema`.
pub fn schema_answer(reply: &str, schema: &Value) -> Result<Value, ModError> {
    let value = crate::schema::extract_json(reply)
        .ok_or_else(|| ModError::failed("Agent did not return valid JSON"))?;
    crate::schema::validate(schema, &value)
        .map_err(|e| ModError::failed(format!("Agent's answer does not match the schema: {e}")))?;
    Ok(value)
}

async fn run_opencode(a: RunArgs, progress: Option<Progress>) -> Result<Value, ModError> {
    let bin = opencode_bin().ok_or_else(|| ModError::unavailable("opencode is not installed"))?;
    let cwd = std::fs::canonicalize(&a.cwd)
        .ok()
        .filter(|p| p.is_dir())
        .ok_or_else(|| ModError::invalid(format!("{} is not a folder", a.cwd)))?;
    let scratch = tempfile::tempdir().map_err(ModError::failed)?;
    let prompt = match &a.json_schema {
        Some(schema) => schema_prompt(&a.prompt, schema),
        None => a.prompt.clone(),
    };
    let shot = aura_provider_acp::oneshot::OneShot {
        command: vec![bin, "acp".into()],
        env: opencode_env(scratch.path()),
        env_remove: GITHUB_TOKENS.iter().map(|s| s.to_string()).collect(),
        cwd,
        mode: Some(OPENCODE_AGENT.into()),
        model: a.model.clone(),
        effort: a.effort.clone(),
        prompt,
    };
    let limit = Duration::from_millis(a.timeout_ms.unwrap_or(30 * 60 * 1000));
    // Dropping the run (this timeout, or a cancel around run_once) kills OpenCode.
    let answer = tokio::time::timeout(limit, aura_provider_acp::oneshot::run(shot, progress))
        .await
        .map_err(|_| ModError::new("timeout", "the agent did not finish in time"))?
        .map_err(|e| ModError::failed(format!("OpenCode failed: {e:#}")))?;
    let output = match &a.json_schema {
        Some(schema) => Some(schema_answer(&answer.text, schema)?),
        None => None,
    };
    Ok(json!({"output": output, "text": answer.text, "modelId": answer.model_id}))
}

/// `aura.agents.models("opencode")`: the models OpenCode offers (its ACP
/// `model` option: `provider/model` ids), read from a session it opens in
/// an empty folder with the run's lock-down.
pub async fn opencode_models() -> Result<Vec<aura_core::ModelInfo>, ModError> {
    let bin = opencode_bin().ok_or_else(|| ModError::unavailable("opencode is not installed"))?;
    let scratch = tempfile::tempdir().map_err(ModError::failed)?;
    let cwd = std::fs::canonicalize(scratch.path()).map_err(ModError::failed)?;
    let shot = aura_provider_acp::oneshot::OneShot {
        command: vec![bin, "acp".into()],
        env: opencode_env(scratch.path()),
        env_remove: GITHUB_TOKENS.iter().map(|s| s.to_string()).collect(),
        cwd,
        ..Default::default()
    };
    tokio::time::timeout(
        Duration::from_secs(60),
        aura_provider_acp::oneshot::models(shot),
    )
    .await
    .map_err(|_| ModError::new("timeout", "OpenCode did not list its models in time"))?
    .map_err(|e| ModError::failed(format!("OpenCode failed: {e:#}")))
}

/// `aura.agents.providers()`' entry for OpenCode.
pub async fn opencode_provider() -> Value {
    let Some(bin) = opencode_bin() else {
        return json!({"kind": "opencode", "available": false, "version": Value::Null});
    };
    let mut cmd = Command::new(&bin);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let version = match tokio::time::timeout(Duration::from_secs(10), cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            text.split_whitespace()
                .last()
                .map(|v| v.trim_start_matches('v').to_string())
        }
        _ => None,
    };
    json!({"kind": "opencode", "available": true, "version": version})
}

pub async fn run_once(a: RunArgs, progress: Option<Progress>) -> Result<Value, ModError> {
    let provider = a.provider.as_str();
    if provider == "opencode" {
        return run_opencode(a, progress).await;
    }
    let env_override = match provider {
        "codex" => "AURA_CODEX_BIN",
        "claude" => "AURA_CLAUDE_BIN",
        _ => {
            return Err(ModError::invalid(format!(
                "unsupported provider {provider}"
            )))
        }
    };
    let bin = aura_core::which::find_binary(provider, env_override, &[])
        .ok_or_else(|| ModError::unavailable(format!("{provider} is not installed")))?;
    if !std::path::Path::new(&a.cwd).is_dir() {
        return Err(ModError::invalid(format!("{} is not a folder", a.cwd)));
    }
    let scratch = tempfile::tempdir().map_err(ModError::failed)?;
    let schema_path = scratch.path().join("schema.json");
    let output_path = scratch.path().join("result.json");
    let mut cmd = Command::new(bin);
    match provider {
        "codex" => {
            cmd.args([
                "exec",
                "-",
                "--ignore-user-config",
                "--ignore-rules",
                "--ephemeral",
                "--json",
                "--sandbox",
                "read-only",
                "--skip-git-repo-check",
            ]);
            if let Some(schema) = &a.json_schema {
                tokio::fs::write(
                    &schema_path,
                    serde_json::to_vec(schema).map_err(ModError::failed)?,
                )
                .await
                .map_err(ModError::failed)?;
                cmd.arg("--output-schema").arg(&schema_path);
            }
            cmd.arg("-o").arg(&output_path).args([
                "-c",
                "approval_policy=\"never\"",
                "-c",
                "mcp_servers={}",
                "-c",
                "web_search=\"disabled\"",
            ]);
            if let Some(e) = &a.effort {
                cmd.args([
                    "-c",
                    &format!(
                        "model_reasoning_effort={}",
                        serde_json::to_string(e).map_err(ModError::failed)?
                    ),
                ]);
            }
        }
        _ => {
            cmd.args([
                "-p",
                "--safe-mode",
                "--restricted",
                "--disable-slash-commands",
                "--output-format",
                "json",
                "--permission-mode",
                "plan",
                "--tools",
                "Read,Grep,Glob",
                "--strict-mcp-config",
                "--mcp-config",
                "{\"mcpServers\":{}}",
                "--setting-sources",
                "",
            ]);
            if let Some(schema) = &a.json_schema {
                cmd.args(["--json-schema", &schema.to_string()]);
            }
            if let Some(e) = &a.effort {
                cmd.args(["--effort", e]);
            }
        }
    }
    if let Some(model) = &a.model {
        cmd.args(["--model", model]);
    }
    for name in GITHUB_TOKENS {
        cmd.env_remove(name);
    }
    cmd.env("GH_CONFIG_DIR", scratch.path())
        .current_dir(&a.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (mut child, _group) = aura_core::process::spawn_job(&mut cmd)
        .map_err(|e| aura_core::process::explain_out_of_files(e, "start the agent"))
        .map_err(ModError::failed)?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let prompt = a.prompt;
    let capture = async {
        let read = |pipe: Box<dyn tokio::io::AsyncRead + Unpin + Send>,
                    progress: Option<Progress>| async move {
            let mut reader = BufReader::new(pipe).lines();
            let mut text = String::new();
            while let Some(line) = reader.next_line().await? {
                if let Some(p) = &progress {
                    p(line.chars().take(300).collect());
                }
                if text.len() < 8_000_000 {
                    text.push_str(&line);
                    text.push('\n');
                }
            }
            Ok::<String, std::io::Error>(text)
        };
        let input = async {
            stdin.write_all(prompt.as_bytes()).await?;
            drop(stdin);
            Ok::<_, std::io::Error>(())
        };
        let (out, err, ()) = tokio::try_join!(
            read(Box::new(stdout), progress.clone()),
            read(Box::new(stderr), progress.clone()),
            input
        )?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out, err))
    };
    let limit = Duration::from_millis(a.timeout_ms.unwrap_or(30 * 60 * 1000));
    let (status, out, err) = tokio::time::timeout(limit, capture)
        .await
        .map_err(|_| ModError::new("timeout", "the agent did not finish in time"))?
        .map_err(ModError::failed)?;
    if !status.success() {
        return Err(ModError::failed(format!(
            "Agent failed: {}",
            err.chars().take(2000).collect::<String>()
        )));
    }
    if provider == "codex" {
        let text = tokio::fs::read_to_string(&output_path)
            .await
            .map_err(|_| ModError::failed("Agent did not produce output"))?;
        let output =
            if a.json_schema.is_some() {
                Some(serde_json::from_str::<Value>(&text).map_err(|e| {
                    ModError::failed(format!("Agent did not return valid JSON: {e}"))
                })?)
            } else {
                None
            };
        Ok(json!({"output": output, "text": text, "modelId": Value::Null}))
    } else {
        let v: Value = serde_json::from_str(&out)
            .map_err(|e| ModError::failed(format!("Claude returned no JSON: {e}")))?;
        if v["is_error"] == true {
            return Err(ModError::failed(format!(
                "Claude reported an error: {}",
                v["result"]
            )));
        }
        let output = if a.json_schema.is_some() {
            Some(v.get("structured_output").cloned().ok_or_else(|| {
                ModError::failed("Claude did not return schema-constrained output")
            })?)
        } else {
            None
        };
        Ok(json!({
            "output": output,
            "text": v.get("result").and_then(Value::as_str).unwrap_or(""),
            "modelId": claude_model(&v),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_may_only_read_inside_the_folder() {
        let c = opencode_config();
        let rules = c["permissions"].as_array().unwrap();
        // Deny everything first; the last matching rule wins.
        assert_eq!(
            rules[0],
            json!({"action": "*", "resource": "*", "effect": "deny"})
        );
        let allowed: Vec<&str> = rules
            .iter()
            .filter(|r| r["effect"] == "allow")
            .map(|r| r["action"].as_str().unwrap())
            .collect();
        assert_eq!(allowed, vec!["read", "glob", "grep"]);
        for r in rules.iter().filter(|r| r["effect"] == "allow") {
            assert_eq!(r["resource"], "*");
        }
        assert!(rules
            .contains(&json!({"action": "external_directory", "resource": "*", "effect": "deny"})));
        // Aura's own agent carries the same rules, after any the user set.
        assert_eq!(c["agents"][OPENCODE_AGENT]["permissions"], c["permissions"]);
        assert_eq!(c["agents"][OPENCODE_AGENT]["mode"], "primary");
        let env = opencode_env(std::path::Path::new("/tmp/x"));
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("OPENCODE_DISABLE_PROJECT_CONFIG"), Some("1"));
        assert_eq!(get("OPENCODE_DISABLE_CLAUDE_CODE"), Some("1"));
        assert_eq!(
            serde_json::from_str::<Value>(get("OPENCODE_CONFIG_CONTENT").unwrap()).unwrap(),
            c
        );
    }

    #[test]
    fn a_schema_answer_is_parsed_and_checked() {
        let schema = json!({"type": "object", "properties": {"text": {"type": "string"}, "notes": {"type": ["string", "null"]}}, "required": ["text", "notes"], "additionalProperties": false});
        let p = schema_prompt("Rewrite: hi", &schema);
        assert!(p.starts_with("Rewrite: hi\n\n"));
        assert!(p.contains(&schema.to_string()));
        assert_eq!(
            schema_answer(
                "```json\n{\"text\": \"Hi!\", \"notes\": null}\n```",
                &schema
            )
            .unwrap(),
            json!({"text": "Hi!", "notes": null})
        );
        let e = schema_answer("{\"text\": \"Hi!\"}", &schema).unwrap_err();
        assert_eq!(e.code, "failed");
        assert!(
            e.message
                .contains("does not match the schema: `$`: `notes` is missing"),
            "{}",
            e.message
        );
        let e = schema_answer("I cannot do that.", &schema).unwrap_err();
        assert!(
            e.message.contains("did not return valid JSON"),
            "{}",
            e.message
        );
    }

    #[test]
    fn claude_model_is_the_one_that_wrote_most() {
        let v = json!({"modelUsage":{"claude-haiku-4-5":{"outputTokens":40},"claude-opus-5-5":{"outputTokens":900}}});
        assert_eq!(claude_model(&v).as_deref(), Some("claude-opus-5-5"));
        assert_eq!(claude_model(&json!({})), None);
    }
}
