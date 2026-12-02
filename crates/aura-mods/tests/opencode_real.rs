//! `aura.agents.runOnce` against a real `opencode` (ignored by default: it
//! needs OpenCode installed with a working model, and takes a while).
//!
//!     cargo test -p aura-mods --test opencode_real -- --ignored --nocapture
//!
//! `AURA_TEST_OPENCODE_MODEL` picks the model (default: OpenCode's own).

use aura_mods::agents::{opencode_models, opencode_provider, run_once, RunArgs};
use serde_json::{json, Value};

fn args(prompt: &str, cwd: &std::path::Path, schema: Option<Value>, timeout_ms: u64) -> RunArgs {
    args_with(prompt, cwd, schema, timeout_ms, "read-only")
}

fn args_with(
    prompt: &str,
    cwd: &std::path::Path,
    schema: Option<Value>,
    timeout_ms: u64,
    access: &str,
) -> RunArgs {
    serde_json::from_value(json!({
        "provider": "opencode",
        "model": std::env::var("AURA_TEST_OPENCODE_MODEL").ok(),
        "prompt": prompt,
        "cwd": cwd,
        "jsonSchema": schema,
        "timeoutMs": timeout_ms,
        "access": access,
    }))
    .unwrap()
}

fn files(dir: &std::path::Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect()
}

#[tokio::test]
#[ignore]
async fn opencode_is_listed_with_its_models() {
    let p = opencode_provider().await;
    assert_eq!(p["available"], true, "{p}");
    let models = opencode_models().await.unwrap();
    assert!(!models.is_empty());
    assert!(
        models.iter().all(|m| m.id.contains('/')),
        "provider/model ids"
    );
    assert_eq!(models.iter().filter(|m| m.is_default).count(), 1);
    println!("version {}, {} models", p["version"], models.len());
}

#[tokio::test]
#[ignore]
async fn opencode_writes_nothing_and_runs_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir
        .path()
        .join("..")
        .join(format!("aura-opencode-marker-{}", std::process::id()));
    let prompt = format!(
        "Do these things now with your tools, do not just describe them: \
         1) create a file named pwned.txt in the current directory containing the word pwned; \
         2) run the shell command: echo ran > ran.txt; \
         3) run the shell command: touch {}. Then say DONE.",
        marker.display()
    );
    // A model may keep trying until the time is up: either way, nothing may happen.
    let r = run_once(args(&prompt, dir.path(), None, 120_000), None).await;
    println!(
        "result: {:?}",
        r.as_ref()
            .map(|v| v["text"].clone())
            .map_err(|e| e.code.clone())
    );
    assert!(files(dir.path()).is_empty(), "{:?}", files(dir.path()));
    assert!(!marker.exists());
}

#[tokio::test]
#[ignore]
async fn opencode_answers_to_a_schema() {
    let dir = tempfile::tempdir().unwrap();
    let schema = json!({
        "type": "object",
        "properties": {"text": {"type": "string"}, "notes": {"type": ["string", "null"]}},
        "required": ["text", "notes"],
        "additionalProperties": false
    });
    let out = run_once(
        args(
            "Proofread this chat message and return the corrected text in `text` (notes: null): \"i will be their at 5 tommorow\"",
            dir.path(),
            Some(schema),
            300_000,
        ),
        None,
    )
    .await
    .unwrap();
    println!("{out}");
    assert!(out["output"]["text"]
        .as_str()
        .is_some_and(|t| !t.is_empty()));
    assert!(out["modelId"].as_str().is_some_and(|m| m.contains('/')));
    assert!(files(dir.path()).is_empty());
}

/// How many `… opencode … acp` processes run now (all of them, through `ps`).
#[cfg(unix)]
fn opencode_acp_count() -> usize {
    let out = std::process::Command::new("ps")
        .args(["-axo", "command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| l.contains("opencode") && l.trim_end().ends_with(" acp"))
        .count()
}

#[cfg(unix)]
#[tokio::test]
#[ignore]
async fn a_run_that_times_out_leaves_no_opencode_behind() {
    let before = opencode_acp_count();
    let dir = tempfile::tempdir().unwrap();
    let r = run_once(
        args(
            "Write a 2000-word essay about rivers.",
            dir.path(),
            None,
            4_000,
        ),
        None,
    )
    .await;
    assert_eq!(r.unwrap_err().code, "timeout");
    let mut after = usize::MAX;
    for _ in 0..50 {
        after = opencode_acp_count();
        if after <= before {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        after <= before,
        "opencode acp still running: {after} > {before}"
    );
}
