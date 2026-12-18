//! The Airlock: Aura stops an agent's external actions (push, pull request,
//! comment, merge, GitHub writes), stages the exact payload, and runs it only
//! when the user confirms (target-flow-addendum §3).
//!
//! The agent never runs a gated command itself. Three layers stage it: a git
//! remote helper (`git push`), a PATH shim (`gh`, `git`) and the provider's
//! own gate (Claude's PreToolUse hook, Codex approvals, ACP permissions).

use crate::types::{PrFact, SessionId};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// What a gated action does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockKind {
    /// `git push …`
    Push,
    /// `gh pr create`
    PrCreate,
    /// `gh pr edit|ready|close|reopen`
    PrEdit,
    /// `gh pr merge`
    PrMerge,
    /// `gh pr comment|review`, `gh issue comment`
    Comment,
    /// `gh issue|release|repo …` writes, `gh workflow run`
    IssueWrite,
    /// `gh api` with a method other than GET, or with fields
    ApiWrite,
    /// A write tool of a GitHub MCP server
    McpWrite,
}

/// Which layer caught the action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockSource {
    /// `git-remote-aura-airlock`, through the push redirect in the agent's env.
    RemoteHelper,
    /// The `gh` / `git` shim on the agent's PATH.
    Shim,
    /// Claude's PreToolUse hook (`aura airlock hook`).
    ClaudeHook,
    /// A Codex approval request for a gated command.
    CodexApproval,
    /// An ACP `session/request_permission` for a gated command or tool.
    AcpPermission,
    /// An `AURA-AIRLOCK-STAGE` line in a command's output: the shim or helper
    /// could not reach the daemon (a sandbox), so Aura stages from the output.
    OutputMarker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockStatus {
    /// Waiting for the user.
    Staged,
    /// Confirmed; Aura is running it.
    Running,
    /// Ran and exited 0.
    Done,
    /// Ran and failed (see the receipt).
    Failed,
    /// The user declined it.
    Declined,
    /// What it would do changed since it was staged; re-stage to confirm.
    Stale,
    /// Not decided within `airlock.expire_hours`.
    Expired,
}

impl AirlockStatus {
    /// Whether the action is settled: it can no longer run.
    pub fn is_final(self) -> bool {
        !matches!(self, AirlockStatus::Staged | AirlockStatus::Running)
    }
}

/// One commit in a push.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CommitLine {
    pub sha: String,
    pub subject: String,
}

/// One ref a push updates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PushRef {
    /// The local ref (`refs/heads/x`), or empty for a delete.
    pub local_ref: String,
    pub remote_ref: String,
    /// The remote's sha now; None when `git ls-remote` could not tell (then
    /// the card warns `old_sha_unknown`), or when the ref is new.
    pub old_sha: Option<String>,
    /// The sha the remote ref becomes; all zeros for a delete.
    pub new_sha: String,
    pub force: bool,
    /// `old..new`, newest first, at most 50.
    pub commits: Vec<CommitLine>,
    pub diff: crate::types::DiffTotals,
}

/// The exact thing Aura runs when the user confirms, resolved at staging.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockPayload {
    Push {
        /// The remote's name as given (`origin`), or the URL.
        remote: String,
        remote_url: String,
        refs: Vec<PushRef>,
    },
    PrCreate {
        /// `owner/name`; empty when gh resolves it from the folder.
        repo: String,
        base: String,
        head: String,
        title: String,
        body: String,
        draft: bool,
        reviewers: Vec<String>,
        labels: Vec<String>,
    },
    PrEdit {
        repo: String,
        number: u64,
        #[ts(type = "Record<string, unknown>")]
        changes: serde_json::Value,
    },
    PrMerge {
        repo: String,
        number: u64,
        /// `merge`, `squash` or `rebase`; empty: gh's default.
        method: String,
        delete_branch: bool,
        /// The pull request as pr-status last saw it.
        pr: Option<PrFact>,
    },
    Comment {
        repo: String,
        /// `pr` or `issue`.
        target: String,
        number: u64,
        body: String,
        path: Option<String>,
        line: Option<u32>,
        /// For `gh pr review`: `approve`, `request_changes` or `comment`.
        review_event: Option<String>,
    },
    ApiWrite {
        method: String,
        endpoint: String,
        #[ts(type = "Record<string, unknown>")]
        fields: serde_json::Value,
    },
    McpWrite {
        server: String,
        tool: String,
        #[ts(type = "unknown")]
        arguments: serde_json::Value,
    },
    IssueWrite {
        argv_summary: String,
        #[ts(type = "Record<string, unknown>")]
        fields: serde_json::Value,
    },
}

/// Something the user should notice before confirming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockWarning {
    ForcePush,
    /// A push to the repository's default branch.
    DefaultBranch,
    /// A merge while the pull request's checks fail.
    FailingChecks,
    /// The payload names a path that matches `proof.sensitive_patterns`.
    SensitivePath,
    /// The remote's current sha is unknown, so a force cannot be ruled out.
    OldShaUnknown,
    /// The pushed branch has a `conflict` collision with another worktree.
    Collision,
}

/// What happened when Aura ran a confirmed action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockReceipt {
    pub exit_code: Option<i32>,
    /// At most 4 KB each, the end of the output.
    pub stdout_tail: String,
    pub stderr_tail: String,
    /// The pull request, comment or merge URL, when the output has one.
    pub url: Option<String>,
    /// For a push: the remote ref's sha afterwards.
    pub remote_sha: Option<String>,
    pub confirmed_at: DateTime<Utc>,
    pub finished_at: DateTime<Utc>,
    pub duration_ms: u64,
}

/// An agent's external action, held for the user.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockAction {
    pub id: String,
    /// The session whose agent tried it.
    pub session_id: SessionId,
    /// The top of that session's tree.
    pub leader_id: SessionId,
    /// The main repository root, when `cwd` is in a git repository.
    pub repo_root: Option<String>,
    pub cwd: String,
    pub kind: AirlockKind,
    pub source: AirlockSource,
    /// The exact command Aura runs on confirm (for `mcp_write`: empty).
    pub argv: Vec<String>,
    /// One line: "Push feat/x → origin".
    pub summary: String,
    pub payload: AirlockPayload,
    pub warnings: Vec<AirlockWarning>,
    /// sha256 of the canonical payload and the local shas it depends on.
    /// `airlock.confirm` must name it: a change since staging makes it stale.
    pub fingerprint: String,
    pub status: AirlockStatus,
    pub staged_at: DateTime<Utc>,
    pub decided_at: Option<DateTime<Utc>>,
    pub decline_note: Option<String>,
    pub receipt: Option<AirlockReceipt>,
}

// ---------------------------------------------------------------- staging

/// `airlock.stage`: an agent's command or tool call, from the shim, the git
/// remote helper or a provider gate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockStageRequest {
    pub session_id: SessionId,
    pub cwd: String,
    /// The command, binary first (`git`, `gh`); empty for an MCP tool.
    #[serde(default)]
    pub argv: Vec<String>,
    pub source: AirlockSource,
    /// For an MCP tool call.
    #[serde(default)]
    #[ts(optional)]
    pub tool: Option<AirlockStageTool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockStageTool {
    pub server: String,
    pub name: String,
    #[serde(default)]
    #[ts(type = "unknown")]
    pub arguments: serde_json::Value,
}

/// What became of a staged command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AirlockStageStatus {
    /// Held for the user; the caller fails the command with `message`.
    Staged,
    /// Not gated (or the Airlock is off here): the caller runs it.
    NotGated,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockStageResult {
    pub status: AirlockStageStatus,
    /// The staged action's id.
    pub id: Option<String>,
    /// What to tell the agent (§3.4).
    pub message: Option<String>,
}

/// `airlock.list` filters; all optional.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AirlockFilter {
    #[serde(default)]
    pub session_id: Option<SessionId>,
    #[serde(default)]
    pub leader_id: Option<SessionId>,
    #[serde(default)]
    pub status: Option<AirlockStatus>,
}

// ------------------------------------------------------------------ settings

/// `stage` (default) or `off`.
pub const MODE_KEY: &str = "airlock.mode";
/// Per repository root: `{mode: "stage"|"off"|"inherit", allow_own_branch_push: bool}`.
pub const REPOS_KEY: &str = "airlock.repos";
/// Pushes to the session's own non-default worktree branch run without
/// staging (a receipt is still kept). Default false.
pub const ALLOW_OWN_BRANCH_PUSH_KEY: &str = "airlock.allow_own_branch_push";
/// Hosts whose remotes the push redirect covers. Default `["github.com"]`.
pub const HOSTS_KEY: &str = "airlock.hosts";
pub const HOSTS_DEFAULT: &[&str] = &["github.com"];
/// How long the user holds the confirm control. Default 800 ms.
pub const HOLD_MS_KEY: &str = "airlock.hold_ms";
pub const HOLD_MS_DEFAULT: u64 = 800;
/// `hold` (default) or `dialog`.
pub const CONFIRM_STYLE_KEY: &str = "airlock.confirm_style";
/// Staged actions expire after this many hours. Default 72.
pub const EXPIRE_HOURS_KEY: &str = "airlock.expire_hours";
pub const EXPIRE_HOURS_DEFAULT: u64 = 72;
/// A confirmed action is stopped after this many seconds. Default 120.
pub const RUN_TIMEOUT_S_KEY: &str = "airlock.run_timeout_s";
pub const RUN_TIMEOUT_S_DEFAULT: u64 = 120;
/// OS notification on staging. Default true.
pub const NOTIFY_KEY: &str = "notify.airlock";

/// A repository's own Airlock settings (`airlock.repos`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockRepoSettings {
    /// `stage`, `off` or `inherit` (the global `airlock.mode`).
    #[serde(default = "inherit")]
    pub mode: String,
    /// None: the global `airlock.allow_own_branch_push`.
    #[serde(default)]
    pub allow_own_branch_push: Option<bool>,
}

fn inherit() -> String {
    "inherit".into()
}

/// Check an Airlock setting before it is stored. Other keys pass.
pub fn validate_setting(key: &str, value: &str) -> anyhow::Result<()> {
    use anyhow::bail;
    let number = |min: u64, max: u64| -> anyhow::Result<()> {
        match value.trim().parse::<u64>() {
            Ok(n) if (min..=max).contains(&n) => Ok(()),
            _ => bail!("expected a whole number from {min} to {max} for {key}"),
        }
    };
    match key {
        MODE_KEY if !matches!(value, "stage" | "off") => {
            bail!("expected \"stage\" or \"off\" for {key}")
        }
        CONFIRM_STYLE_KEY if !matches!(value, "hold" | "dialog") => {
            bail!("expected \"hold\" or \"dialog\" for {key}")
        }
        ALLOW_OWN_BRANCH_PUSH_KEY | NOTIFY_KEY if !matches!(value, "true" | "false") => {
            bail!("expected true or false for {key}")
        }
        HOLD_MS_KEY => number(200, 5000),
        EXPIRE_HOURS_KEY => number(1, 24 * 30),
        RUN_TIMEOUT_S_KEY => number(5, 3600),
        HOSTS_KEY => {
            let hosts: Vec<String> = serde_json::from_str(value)
                .map_err(|_| anyhow::anyhow!("expected a JSON array of host names for {key}"))?;
            if hosts.iter().any(|h| {
                h.is_empty()
                    || h.len() > 253
                    || !h
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'))
            }) {
                bail!("each host in {key} must be a host name, like github.com");
            }
            Ok(())
        }
        REPOS_KEY => {
            let repos: std::collections::BTreeMap<String, AirlockRepoSettings> =
                serde_json::from_str(value).map_err(|e| {
                    anyhow::anyhow!("expected a JSON object of repository roots for {key}: {e}")
                })?;
            if let Some((root, _)) = repos
                .iter()
                .find(|(_, r)| !matches!(r.mode.as_str(), "stage" | "off" | "inherit"))
            {
                bail!("the mode for {root} in {key} must be \"stage\", \"off\" or \"inherit\"");
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_are_checked() {
        assert!(validate_setting(MODE_KEY, "stage").is_ok());
        assert!(validate_setting(MODE_KEY, "on").is_err());
        assert!(validate_setting(HOSTS_KEY, r#"["github.com","ghe.acme.io"]"#).is_ok());
        assert!(validate_setting(HOSTS_KEY, r#"["https://x"]"#).is_err());
        assert!(validate_setting(REPOS_KEY, r#"{"/r":{"mode":"off"}}"#).is_ok());
        assert!(validate_setting(REPOS_KEY, r#"{"/r":{"mode":"maybe"}}"#).is_err());
        assert!(validate_setting(HOLD_MS_KEY, "50").is_err());
        assert!(validate_setting("other.key", "anything").is_ok());
    }
}
