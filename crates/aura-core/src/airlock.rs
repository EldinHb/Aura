//! The Airlock: Aura stops an agent's external actions (push, pull request,
//! comment, merge, GitHub writes), stages the exact payload, and runs it only
//! when the user confirms (target-flow-addendum §3).
//!
//! The agent never runs a gated command itself. Three layers stage it: a git
//! remote helper (`git push`), a PATH shim (`gh`, `git`) and the provider's
//! own gate (Claude's PreToolUse hook, Codex approvals, ACP permissions).

pub mod git;
pub mod parse;
#[cfg(test)]
mod credential_tests {
    #[test]
    fn credentials_are_found_and_redacted() {
        for c in [
            "ghp_0123456789abcdefghijABCDEFGHIJ",
            "Authorization: token abc",
            "https://bob:s3cret@github.com/a/b",
            "-H 'authorization: Bearer abcdefghijkl'",
        ] {
            assert!(super::has_credential(c), "{c}");
            assert!(!super::redact(c).contains("s3cret") && !super::redact(c).contains("ghp_0123"));
        }
        for fine in [
            "git@github.com:a/b",
            "https://github.com/a/b",
            "Fix the token parser",
        ] {
            assert!(!super::has_credential(fine), "{fine}");
        }
    }
}
pub mod resolve;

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
    /// What the push changes; None when it is not known (the remote's
    /// state could not be read, so there is no base to diff against, or
    /// the diff could not be read), never a guess.
    pub diff: Option<crate::types::DiffTotals>,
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
    /// Allowed without the user (an own-branch push, `airlock.allow_own_branch_push`):
    /// Aura ran it and kept a receipt; `message` says how it went.
    Ran,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AirlockStageResult {
    pub status: AirlockStageStatus,
    /// The staged action's id.
    pub id: Option<String>,
    /// What to tell the agent (§3.4).
    pub message: Option<String>,
    /// For `ran`: whether it succeeded.
    #[serde(default)]
    #[ts(optional)]
    pub ok: Option<bool>,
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

// ------------------------------------------------------------ credentials

fn credential_patterns() -> &'static [regex::Regex] {
    static RE: std::sync::OnceLock<Vec<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        [
            r"\bgh[pousr]_[A-Za-z0-9]{20,}",
            r"\bgithub_pat_[A-Za-z0-9_]{20,}",
            r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{10,}",
            r"(?i)\b(proxy-)?authorization\s*:\s*\S+",
            r"(?i)\btoken\s+[A-Za-z0-9._~+/=-]{20,}",
            r"(?i)\b[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@",
            r"(?i)x-access-token:[^@\s]+@",
        ]
        .iter()
        .map(|p| regex::Regex::new(p).expect("credential pattern"))
        .collect()
    })
}

/// Whether `text` holds what looks like a credential: a GitHub token, a
/// bearer or Authorization header, a password in a URL.
pub fn has_credential(text: &str) -> bool {
    credential_patterns().iter().any(|re| re.is_match(text))
}

/// `text` with what looks like a credential replaced by `***`.
pub fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for re in credential_patterns() {
        out = re.replace_all(&out, "***").into_owned();
    }
    out
}

// ------------------------------------------------------- the agent's side

/// What the agent is told when its action is staged (§3.4).
pub fn staged_message(id: &str, summary: &str) -> String {
    format!(
        "Aura staged this for the user's approval as airlock action {id}: {summary}. \
         Do not retry it or work around it. Aura runs it when the user confirms and sends \
         you the result. Continue with other work or end your turn."
    )
}

/// What the agent is told about a command Aura holds but will not run.
pub fn manual_message(id: &str, summary: &str) -> String {
    format!(
        "Aura's airlock held this as action {id}: {summary}. Aura does not run this kind of \
         command; the user decides and may run it themselves. Do not retry it or work around it. \
         Continue with other work or end your turn."
    )
}

/// The receipt the agent gets after Aura ran a confirmed action.
pub fn receipt_message(action: &AirlockAction) -> String {
    let head = crate::prompts::aura_header("Airlock receipt");
    let Some(r) = &action.receipt else {
        return format!("{head}{} — no receipt.", action.summary);
    };
    if action.kind == AirlockKind::McpWrite {
        return format!(
            "{head}The user approved {}. Call the tool {} again with the same arguments; \
             Aura lets that one call through.",
            action.summary,
            match &action.payload {
                AirlockPayload::McpWrite { tool, .. } => tool.as_str(),
                _ => "",
            }
        );
    }
    if r.exit_code == Some(0) {
        let what = r
            .url
            .clone()
            .or_else(|| {
                r.remote_sha
                    .as_ref()
                    .map(|s| s[..s.len().min(12)].to_string())
            })
            .map(|w| format!(" {w}."))
            .unwrap_or_default();
        format!("{head}{} — done.{what}", action.summary)
    } else {
        let line = r
            .stderr_tail
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("no output");
        let code = r
            .exit_code
            .map(|c| c.to_string())
            .unwrap_or_else(|| "timeout".into());
        format!("{head}{} — failed (exit {code}): {line}.", action.summary)
    }
}

/// What the agent is told when the user declines its action.
pub fn decline_message(summary: &str, note: Option<&str>) -> String {
    let note = note
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| format!(" Note: {n}"))
        .unwrap_or_default();
    format!(
        "{}The user declined {summary}.{note}",
        crate::prompts::aura_header("Airlock")
    )
}

/// Printed by the shim or the remote helper when it cannot reach the daemon
/// (a sandbox): one line, then the base64 JSON of an [`AirlockStageRequest`].
/// Aura stages from it when the command's output arrives.
pub const MARKER: &str = "AURA-AIRLOCK-STAGE ";
/// The shim's exit code for a staged command (`EX_TEMPFAIL`).
pub const STAGED_EXIT: i32 = 75;

pub fn marker_line(req: &AirlockStageRequest) -> String {
    use base64::Engine;
    let json = serde_json::to_vec(req).unwrap_or_default();
    format!(
        "{MARKER}{}",
        base64::engine::general_purpose::STANDARD.encode(json)
    )
}

/// The stage requests in a command's output.
pub fn markers_in(output: &str) -> Vec<AirlockStageRequest> {
    use base64::Engine;
    output
        .lines()
        .filter_map(|l| l.trim().strip_prefix(MARKER))
        .filter_map(|b| {
            base64::engine::general_purpose::STANDARD
                .decode(b.trim())
                .ok()
        })
        .filter_map(|j| serde_json::from_slice(&j).ok())
        .collect()
}

/// The Airlock's part of an agent's start: env for its processes and, for
/// Claude, the PreToolUse hook command. Never stored or sent.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AgentAirlock {
    pub env: Vec<(String, String)>,
    /// The user's login-shell environment (see `which::login_env`), for a
    /// provider whose shell runs without a login profile (Codex under the
    /// Airlock). `env` is applied after it and wins, PATH included.
    pub shell_env: Vec<(String, String)>,
    /// Variables taken out of the agent's environment: GitHub tokens, which
    /// would let it write past the Airlock ([`TOKEN_VARS`]).
    pub remove: Vec<String>,
    /// `<aura> airlock hook`, quoted for a shell.
    pub hook: String,
}

impl AgentAirlock {
    /// Claude's `--settings` with the PreToolUse hook.
    pub fn claude_settings(&self) -> String {
        serde_json::json!({"hooks": {"PreToolUse": [{
            "matcher": "Bash|mcp__.*",
            "hooks": [{"type": "command", "command": self.hook}]
        }]}})
        .to_string()
    }
}

/// The push redirect for `hosts`: `url.aura-airlock::<prefix>.pushInsteadOf
/// = <prefix>` for https, scp-style and ssh URLs. Appended after the
/// `GIT_CONFIG_*` entries already in `base` (the daemon's own).
pub fn git_config_env(hosts: &[String], base: &[(String, String)]) -> Vec<(String, String)> {
    let count = base
        .iter()
        .find(|(k, _)| k == "GIT_CONFIG_COUNT")
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut env = vec![];
    let mut n = count;
    for host in hosts {
        for prefix in [
            format!("https://{host}/"),
            format!("git@{host}:"),
            format!("ssh://git@{host}/"),
        ] {
            env.push((
                format!("GIT_CONFIG_KEY_{n}"),
                format!("url.aura-airlock::{prefix}.pushInsteadOf"),
            ));
            env.push((format!("GIT_CONFIG_VALUE_{n}"), prefix));
            n += 1;
        }
    }
    env.push(("GIT_CONFIG_COUNT".into(), n.to_string()));
    env.push(("AURA_AIRLOCK_GIT_CONFIG_BASE".into(), count.to_string()));
    env
}

/// The shims Aura puts first on an agent's PATH, by file name. `AURA` is
/// replaced with the quoted path of the `aura` binary.
#[cfg(unix)]
pub const SHIMS: &[(&str, &str)] = &[
    (
        "git",
        "#!/bin/sh\n# Aura's Airlock: `git push` is staged for the user; everything else is git.\n\
         for a in \"$@\"; do\n  if [ \"$a\" = push ]; then exec AURA airlock exec -- git \"$@\"; fi\ndone\n\
         self=\"${0%/*}\"\nIFS=:\nfor d in $PATH; do\n  [ \"$d\" = \"$self\" ] && continue\n\
         [ -x \"$d/git\" ] && exec \"$d/git\" \"$@\"\ndone\necho \"git: not found\" >&2\nexit 127\n",
    ),
    (
        "gh",
        "#!/bin/sh\n# Aura's Airlock: gh writes are staged for the user.\n\
         exec AURA airlock exec -- gh \"$@\"\n",
    ),
];
/// On Windows the shims are `aura.exe` itself, linked or copied under these
/// names: it knows from its own name to act as one, so the arguments never
/// pass through cmd (whose `%*` mangles `^`, `%` and `&`).
#[cfg(windows)]
pub const SHIMS: &[(&str, &str)] = &[];
#[cfg(windows)]
pub const EXE_SHIMS: &[&str] = &["git.exe", "gh.exe"];
/// Shims of earlier builds, removed when the folder is set up.
#[cfg(windows)]
pub const OLD_SHIMS: &[&str] = &["git.cmd", "gh.cmd"];
/// The remote helper's file name (a link to, or copy of, `aura`).
pub const REMOTE_HELPER: &str = if cfg!(windows) {
    "git-remote-aura-airlock.exe"
} else {
    "git-remote-aura-airlock"
};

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
/// Start agents without the Airlock when it cannot be set up for them.
/// Default false: they do not start.
pub const ALLOW_UNPROTECTED_KEY: &str = "airlock.allow_unprotected";
/// GitHub tokens never in an agent's environment while the Airlock is on.
pub const TOKEN_VARS: &[&str] = &[
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
];
/// Whether an environment variable's name says it holds a credential: such
/// variables are taken out of every agent's environment while the Airlock
/// is on (see [`AGENT_KEEPS`] for the exceptions).
pub fn is_credential_var(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    const EXACT: &[&str] = &[
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AZURE_CLIENT_SECRET",
        "AZURE_CLIENT_CERTIFICATE_PASSWORD",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "NPM_TOKEN",
        "NODE_AUTH_TOKEN",
        "DOCKER_AUTH_CONFIG",
        "HF_TOKEN",
        "PGPASSWORD",
    ];
    EXACT.contains(&n.as_str())
        || [
            "TOKEN",
            "SECRET",
            "PASSWORD",
            "PASSWD",
            "APIKEY",
            "API_KEY",
            "CREDENTIAL",
            "PRIVATE_KEY",
        ]
        .iter()
        .any(|w| n.contains(w))
        || n.ends_with("_KEY")
        || n.starts_with("AWS_SECRET")
}

/// Credentials the agent CLIs themselves sign in with: kept, or they could
/// not run. Their shells see them too; that is an inherent limit.
pub const AGENT_KEEPS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
];

/// The help text of the credential rule, for Settings → Airlock.
pub const CREDENTIAL_VARS_HELP: &str = "While the Airlock is on, agents do not get environment variables whose \
names look like credentials: any name containing TOKEN, SECRET, PASSWORD, PASSWD, APIKEY, API_KEY, \
CREDENTIAL or PRIVATE_KEY, or ending in _KEY, and AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, \
AWS_SESSION_TOKEN, AZURE_CLIENT_SECRET, GOOGLE_APPLICATION_CREDENTIALS, NPM_TOKEN, NODE_AUTH_TOKEN, \
HF_TOKEN and PGPASSWORD. The agents' own sign-in keys (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, \
CLAUDE_CODE_OAUTH_TOKEN, OPENAI_API_KEY, GEMINI_API_KEY, GOOGLE_API_KEY) stay, or they could not run.";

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

/// The help text of Settings → Airlock: what it covers and what it cannot.
pub const LIMITS_HELP: &str =
    "Airlock stops git push, the gh CLI and GitHub MCP tools of agents and \
holds them for you; Aura runs them with your credentials when you confirm. It is a guard, not \
a sandbox: agents run as you, so curl or other HTTP clients, GitHub SDKs, direct SSH, your \
credential helpers and keychain, remotes on hosts not listed here, scripts and MCP servers \
that never ask, and changes to Aura's own files are not stopped. GitHub tokens in the \
environment (GH_TOKEN, GITHUB_TOKEN and their Enterprise forms) are removed from agents while \
it is on, with every variable whose name looks like a credential (see below). Agent CLIs run \
in terminal mode are covered only partly.";

/// Settings only Aura's window may change: the Airlock's own, however the
/// key is spelled (`AIRLOCK.MODE`, ` airlock.mode`).
pub fn window_only_setting(key: &str) -> bool {
    key.trim().to_ascii_lowercase().starts_with("airlock.")
}

/// An Airlock key spelled other than its canonical form: refused, never
/// kept as a key of its own that looks like the real one.
pub fn misspelled_setting(key: &str) -> Option<String> {
    let canonical = key.trim().to_ascii_lowercase();
    (canonical.starts_with("airlock.") && canonical != key).then_some(canonical)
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
        ALLOW_OWN_BRANCH_PUSH_KEY | NOTIFY_KEY | ALLOW_UNPROTECTED_KEY
            if !matches!(value, "true" | "false") =>
        {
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
