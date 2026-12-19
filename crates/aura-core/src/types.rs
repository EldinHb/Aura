use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use ts_rs::TS;

pub type SessionId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ProviderKind {
    Claude,
    Codex,
    /// Any agent speaking the Agent Client Protocol. Which one is in `Session::agent`.
    Acp,
    #[default]
    Terminal,
}

impl ProviderKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ProviderKind::Claude => "claude",
            ProviderKind::Codex => "codex",
            ProviderKind::Acp => "acp",
            ProviderKind::Terminal => "terminal",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "acp" => Some(Self::Acp),
            "terminal" => Some(Self::Terminal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionStatus {
    Idle,
    Running,
    WaitingApproval,
    WaitingInput,
    Error,
    Exited,
}

/// Why a session wants the user to look at it. Set when the agent stops and
/// kept until the user opens the session (see [`Session::attention`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Attention {
    /// A turn ended, or a terminal command exited cleanly.
    Done,
    /// A turn failed, the agent crashed or a terminal command exited with an error.
    Failed,
    /// The agent waits on an approval or an answer.
    Waiting,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SessionMode {
    Structured,
    Terminal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, Default)]
#[ts(export)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Cached input: cache reads plus, where the agent reports them
    /// (Claude), cache writes.
    pub cached_input_tokens: u64,
    /// The part of `cached_input_tokens` that was written to the cache. Zero
    /// when the agent does not report it, and in usage stored before Aura
    /// kept it.
    #[serde(default)]
    pub cache_write_tokens: u64,
    pub total_cost_usd: Option<f64>,
    pub context_window: Option<u64>,
    pub context_used: Option<u64>,
    /// The token counts are the conversation's running totals as the agent
    /// reports them, so a later report can be measured against them. Usage
    /// stored before Aura kept totals, and a turn's own usage, lack it.
    #[serde(default)]
    pub running_totals: bool,
}

impl Usage {
    /// What was spent between `before` and `self`, both session totals: the
    /// usage of one turn. The context is a level, not a total, so it is kept.
    pub fn since(&self, before: &Usage) -> Usage {
        Usage {
            input_tokens: self.input_tokens.saturating_sub(before.input_tokens),
            output_tokens: self.output_tokens.saturating_sub(before.output_tokens),
            cached_input_tokens: self
                .cached_input_tokens
                .saturating_sub(before.cached_input_tokens),
            cache_write_tokens: self
                .cache_write_tokens
                .saturating_sub(before.cache_write_tokens),
            total_cost_usd: self
                .total_cost_usd
                .map(|c| (c - before.total_cost_usd.unwrap_or(0.0)).max(0.0)),
            context_window: self.context_window,
            context_used: self.context_used,
            running_totals: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorktreeInfo {
    pub repo_root: String,
    pub path: String,
    pub branch: String,
    // Full base ref or pinned commit. A missing field predates base tracking.
    // Explicit null means Aura reused a branch with no upstream.
    #[serde(default = "legacy_worktree_base")]
    #[ts(optional = nullable)]
    pub base_ref: Option<String>,
}

fn legacy_worktree_base() -> Option<String> {
    Some("HEAD".into())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Session {
    pub id: SessionId,
    pub provider: ProviderKind,
    /// For `ProviderKind::Acp`: the id of the ACP agent (see [`AgentInfo`]).
    #[serde(default)]
    pub agent: Option<String>,
    /// The provider's own identifier (Claude session id, Codex thread id). None until known.
    pub native_id: Option<String>,
    pub cwd: String,
    pub worktree: Option<WorktreeInfo>,
    pub title: String,
    pub group: Option<String>,
    /// The id of the [`Workspace`] the session is in; every session is in
    /// exactly one. Sessions stored before workspaces read as empty and are
    /// put in the default workspace when the daemon loads them.
    #[serde(default)]
    pub workspace: String,
    pub status: SessionStatus,
    pub mode: SessionMode,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub sandbox_mode: Option<String>,
    /// Command for terminal sessions (argv). For structured sessions this is the
    /// command used when switching to terminal mode.
    pub command: Option<Vec<String>>,
    pub created_at: DateTime<Utc>,
    pub last_activity: DateTime<Utc>,
    pub archived: bool,
    pub pinned: bool,
    pub usage: Usage,
    /// Last error message when status == Error.
    pub last_error: Option<String>,
    /// Number of approvals / inputs currently waiting for the user.
    pub pending_count: u32,
    /// Exit code for exited terminal sessions.
    pub exit_code: Option<i32>,
    /// The user's system prompt for this session, added after the global and
    /// per-agent prompts. Takes effect the next time the agent starts.
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// This session orchestrates other sessions: it gets Aura's orchestration
    /// tools and receives a report whenever one of its workers stops.
    #[serde(default)]
    pub orchestrator: bool,
    /// The orchestrator that started this session, if any.
    #[serde(default)]
    pub orchestrator_id: Option<SessionId>,
    /// An orchestrator that owns one feature end to end (see
    /// [`crate::features`]): it gets the feature owner's prompt and tools on
    /// top of an orchestrator's. Always an orchestrator too.
    #[serde(default)]
    pub feature_owner: bool,
    /// For a worker a feature owner hired as a specialist: the specialist's
    /// id, whose instructions the worker's system prompt gets.
    #[serde(default)]
    pub specialist_id: Option<String>,
    /// The specialist's name as it was when hired, for labels.
    #[serde(default)]
    pub specialist_name: Option<String>,
    /// An orchestrator that belongs to no folder of the user's. It runs in a
    /// directory Aura made for it (`cwd`) and names a folder for each worker.
    #[serde(default)]
    pub folderless: bool,
    /// What happened since the user last opened the session, if anything.
    /// Cleared by [`crate::Manager::mark_seen`]. A `Waiting` one also ends
    /// once nothing waits any more, e.g. after an answer from the inbox.
    #[serde(default)]
    pub attention: Option<Attention>,
    /// The scheduled task that started this session, if one did. Set by the
    /// scheduler (see [`crate::schedules`]); kept after the task is deleted.
    #[serde(default)]
    pub scheduled_task_id: Option<String>,
    /// That task's name when it started the session, for labels.
    #[serde(default)]
    pub scheduled_task_name: Option<String>,
    /// The scheduled task whose run this session is part of: set on the run
    /// itself (with `scheduled_task_id`) and on every worker under it, at any
    /// depth, when they start. Kept when the run's orchestrator is deleted,
    /// so a surviving worker is still known as part of a scheduled run.
    /// Unlike `scheduled_task_id`, it does not make the session one of the
    /// task's runs (its history, its overlap check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub scheduled_run: Option<String>,
    /// The complete system prompt Aura hands the agent when it starts: global,
    /// per-agent and per-session prompts with their placeholders filled in.
    /// Set by the manager just before `Provider::start`; never stored or sent.
    #[serde(skip)]
    #[ts(skip)]
    pub instructions: Option<String>,
    /// MCP servers Aura hands the agent when it starts (the orchestration
    /// tools). Set by the manager next to `instructions`; never stored or sent.
    #[serde(skip)]
    #[ts(skip)]
    pub mcp_servers: Vec<McpServer>,
    /// Explicit worker overrides for this initial start only. Preferences and
    /// settings restored on a later start are best effort.
    #[serde(skip)]
    #[ts(skip)]
    pub requested_settings: Vec<Setting>,
    /// The Airlock's env and hook for the agent (see [`crate::airlock`]).
    /// Set by the manager next to `instructions`; never stored or sent.
    #[serde(skip)]
    #[ts(skip)]
    pub airlock: Option<crate::airlock::AgentAirlock>,

    // ---- work state (see `crate::work`): derived from the facts below ----
    // Optional in TypeScript: a daemon from before work states sends none.
    /// Whose move it is; drives the sidebar section. Derived by the daemon
    /// from the facts below; viewing a session never changes it.
    #[serde(default)]
    #[ts(as = "Option<WorkState>", optional)]
    pub work_state: WorkState,
    /// Why the session is in `work_state`, for the row's reason text.
    #[serde(default)]
    #[ts(as = "Option<WorkReason>", optional)]
    pub work_reason: WorkReason,
    /// When the session entered `work_state` (or, within `needs_you`, its
    /// current reason kind).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub work_since: Option<DateTime<Utc>>,
    /// A finished result the user has not accepted.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub review: Option<ReviewPending>,
    /// The user (or a merge, or Aura for a scheduled run that changed
    /// nothing) accepted the work.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub acceptance: Option<Acceptance>,
    /// HEAD at the last Accept: the "since your last review" baseline.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub review_base: Option<String>,
    /// What stopped the agent and needs the user.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub blocker: Option<Blocker>,
    /// Parked by the user, optionally until a time.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub later: Option<Later>,
    /// Pull requests mods reported for this session (see `work.report_pr`),
    /// at most one per URL.
    #[serde(default)]
    #[ts(as = "Option<Vec<PrFact>>", optional)]
    pub prs: Vec<PrFact>,
    /// When the session last entered `done`; None while it is not done.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub done_at: Option<DateTime<Utc>>,
    /// The session this one fixes or follows up (`session.create {follows}`).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub follows: Option<SessionId>,
    /// Iteration of the task: 0 until the first user turn after a review or
    /// an Accept, then one more for each such turn.
    #[serde(default)]
    #[ts(as = "Option<u32>", optional)]
    pub iteration: u32,
    /// When the user last opened the session (`session.mark_seen`).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub seen_at: Option<DateTime<Utc>>,
    /// The latest qualifying turn's result, small enough for the row.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub result: Option<ResultSummary>,
    /// The optional critic that reviews this session's results (Proof v1);
    /// None: off, unless `proof.critic_default` says otherwise.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub critic: Option<CriticConfig>,
}

// ------------------------------------------------------------- work states

/// Whose move it is (see docs: target-flow-spec §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkState {
    /// Blocked on the user, or the user must act.
    NeedsYou,
    /// A finished result the user has not accepted.
    Review,
    /// An agent in this tree runs, or a message is in flight.
    Working,
    /// Accepted; an external party acts (CI, reviewers, merge queue).
    Waiting,
    /// Parked by the user.
    Later,
    /// Accepted with nothing open, or its PR merged.
    Done,
    /// Nothing to review, nothing claimed.
    #[default]
    Idle,
}

/// Why a session is in its work state. Every row shows it as text.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum WorkReason {
    Approval {
        title: String,
    },
    /// `text`: the first question, at most 120 characters.
    Question {
        text: String,
    },
    Decision {
        title: String,
    },
    Checkpoint {
        title: String,
    },
    /// `message`: the first line of the error.
    Failed {
        message: String,
    },
    Crashed {
        message: String,
    },
    UsageLimit {
        provider: String,
        resets_at: Option<DateTime<Utc>>,
    },
    /// `stop_reason`: `max_tokens`, `refusal` or `max_turn_requests`.
    AgentStopped {
        stop_reason: String,
    },
    StoppedOnRestart,
    WorkerNeedsYou {
        worker_title: String,
        count: u32,
    },
    PrChangesRequested {
        pr: PrFact,
    },
    PrChecksFailing {
        pr: PrFact,
    },
    PrConflict {
        pr: PrFact,
    },
    PrClosed {
        pr: PrFact,
    },
    PrReadyToMerge {
        pr: PrFact,
    },
    Running,
    WorkersRunning {
        count: u32,
    },
    ResultReady,
    Delivered,
    ChecksPending {
        pr: PrFact,
    },
    ReviewersPending {
        pr: PrFact,
    },
    MergeQueued {
        pr: PrFact,
    },
    Later {
        until: Option<DateTime<Utc>>,
    },
    Accepted,
    NothingToDo,
    Merged {
        pr: PrFact,
    },
    /// The session's (or its feature's) envelope reached its cap.
    EnvelopeReached {
        measure: EnvelopeMeasure,
        used: f64,
        cap: f64,
    },
    #[default]
    None,
}

impl WorkReason {
    /// The `kind` tag, as on the wire.
    pub fn kind(&self) -> &'static str {
        match self {
            WorkReason::Approval { .. } => "approval",
            WorkReason::Question { .. } => "question",
            WorkReason::Decision { .. } => "decision",
            WorkReason::Checkpoint { .. } => "checkpoint",
            WorkReason::Failed { .. } => "failed",
            WorkReason::Crashed { .. } => "crashed",
            WorkReason::UsageLimit { .. } => "usage_limit",
            WorkReason::AgentStopped { .. } => "agent_stopped",
            WorkReason::StoppedOnRestart => "stopped_on_restart",
            WorkReason::WorkerNeedsYou { .. } => "worker_needs_you",
            WorkReason::PrChangesRequested { .. } => "pr_changes_requested",
            WorkReason::PrChecksFailing { .. } => "pr_checks_failing",
            WorkReason::PrConflict { .. } => "pr_conflict",
            WorkReason::PrClosed { .. } => "pr_closed",
            WorkReason::PrReadyToMerge { .. } => "pr_ready_to_merge",
            WorkReason::Running => "running",
            WorkReason::WorkersRunning { .. } => "workers_running",
            WorkReason::ResultReady => "result_ready",
            WorkReason::Delivered => "delivered",
            WorkReason::ChecksPending { .. } => "checks_pending",
            WorkReason::ReviewersPending { .. } => "reviewers_pending",
            WorkReason::MergeQueued { .. } => "merge_queued",
            WorkReason::Later { .. } => "later",
            WorkReason::Accepted => "accepted",
            WorkReason::NothingToDo => "nothing_to_do",
            WorkReason::Merged { .. } => "merged",
            WorkReason::EnvelopeReached { .. } => "envelope_reached",
            WorkReason::None => "none",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ReviewPending {
    /// The turn whose result waits; for a feature owner, the turn it delivered in.
    pub turn_id: String,
    pub since: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AcceptedBy {
    /// `work.accept`.
    User,
    /// A pull request of the session merged.
    Merge,
    /// A scheduled run that changed nothing.
    Auto,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Acceptance {
    pub by: AcceptedBy,
    pub at: DateTime<Utc>,
    /// HEAD of the session's folder when accepted, if it is a git repository.
    pub head: Option<String>,
    /// The turn whose result was accepted; `work.unaccept` puts it back.
    pub turn_id: Option<String>,
    /// The `Gap` kinds the user accepted with (`work.accept {acknowledged_gaps}`).
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub acknowledged_gaps: Vec<String>,
    /// The criteria the user ticked, by index.
    #[serde(default)]
    #[ts(as = "Option<Vec<u32>>", optional)]
    pub checked_criteria: Vec<u32>,
    /// What `work.unaccept` puts back: the review pending before the
    /// acceptance, and the review baseline it replaced.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub previous_review: Option<ReviewPending>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub previous_review_base: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Blocker {
    Failed {
        message: String,
    },
    Crashed {
        message: String,
    },
    UsageLimit {
        provider: String,
        resets_at: Option<DateTime<Utc>>,
    },
    AgentStopped {
        stop_reason: String,
    },
    StoppedOnRestart,
    /// An envelope reached its cap; Aura interrupted the sessions in its
    /// scope. The user's options: `envelope.raise` clears it and resumes
    /// them (`+`); `work.result_from_last_turn` reviews what is there (`r`);
    /// `work.dismiss` stops here (`d`). Accept needs `force`.
    Envelope {
        envelope_id: String,
        measure: EnvelopeMeasure,
        used: f64,
        cap: f64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Later {
    /// None: until the user brings it back.
    pub until: Option<DateTime<Utc>>,
    pub set_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum PrState {
    Draft,
    Open,
    Merged,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ChecksState {
    #[default]
    None,
    Pending,
    Passing,
    Failing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ReviewState {
    #[default]
    None,
    Required,
    Approved,
    ChangesRequested,
}

/// A pull request's state as a mod (pr-status) last saw it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PrFact {
    pub url: String,
    /// `owner/name`.
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub state: PrState,
    #[serde(default)]
    pub checks: ChecksState,
    #[serde(default)]
    pub checks_passed: u32,
    #[serde(default)]
    pub checks_total: u32,
    #[serde(default)]
    pub review: ReviewState,
    /// None while GitHub has not worked it out.
    #[serde(default)]
    pub mergeable: Option<bool>,
    #[serde(default)]
    pub merge_queued: bool,
    #[serde(default)]
    pub head_sha: Option<String>,
    /// The pull request's head branch: with the repository, whether it is
    /// a session's own.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub head_ref: Option<String>,
    /// The branch it merges into.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub base_ref: Option<String>,
    #[serde(default)]
    pub merge_commit: Option<String>,
    /// The id of the mod that reported it, e.g. `pr-status`. Set by the host.
    #[serde(default)]
    pub source: String,
    pub checked_at: DateTime<Utc>,
}

/// A test command that ran in a turn (see `work.test_patterns`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TestRun {
    pub command: String,
    pub exit_code: Option<i32>,
    /// The `command_exec` item, for "Show output".
    pub item_id: String,
}

/// A turn's result, small enough to keep on every session for its row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ResultSummary {
    pub turn_id: String,
    pub iteration: u32,
    pub ended_at: DateTime<Utc>,
    /// The first line of the final agent message, at most 140 characters.
    pub outcome_line: String,
    pub files: u32,
    pub added: u64,
    pub deleted: u64,
    pub files_truncated: bool,
    /// Test commands that ran (each counted once, by its last run); 0: none.
    pub tests_run: u32,
    /// Of those, the ones whose last run failed.
    pub tests_failed: u32,
    /// Of those, the ones whose outcome is unknown (no exit code, or a test
    /// inside a compound line its runner did not report on): not passing.
    #[serde(default)]
    #[ts(as = "Option<u32>", optional)]
    pub tests_unknown: u32,
    pub pr: Option<PrFact>,
    /// The kinds of the result's Proof gaps (`no_tests_ran`, …), for the row.
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub gaps: Vec<String>,
}

/// One file's lines added and deleted. Same shape as `aura_git`'s `DiffStat`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FileStat {
    pub path: String,
    pub added: u32,
    pub deleted: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DiffTotals {
    pub files: u32,
    pub added: u64,
    pub deleted: u64,
}

/// A worker's part in an orchestrator's or feature owner's result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorkerResult {
    pub session_id: SessionId,
    pub title: String,
    pub work_state: WorkState,
    pub files: u32,
    pub added: u64,
    pub deleted: u64,
    pub pr: Option<PrFact>,
}

/// The full Result card of a turn (`work.result`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct TurnResult {
    pub summary: ResultSummary,
    /// The first paragraph of the final agent message, at most 1200 characters.
    pub outcome: String,
    /// The final agent message item, for "Show full message".
    pub outcome_item_id: Option<String>,
    pub duration_ms: u64,
    pub cost_usd: Option<f64>,
    pub head_before: Option<String>,
    pub head_after: Option<String>,
    pub commits: u32,
    pub pushed: bool,
    pub branch: Option<String>,
    pub file_stats: Vec<FileStat>,
    /// Against `review_base`; None without an earlier Accept.
    pub since_review: Option<DiffTotals>,
    pub tests: Vec<TestRun>,
    pub prs: Vec<PrFact>,
    /// Orchestrators and feature owners only.
    pub workers: Vec<WorkerResult>,
    /// Feature owners only.
    pub delivery: Option<crate::features::DeliveryReport>,
    /// Criteria, evidence, gaps and the critic's review (Proof v1).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub proof: Option<Proof>,
}

/// One session's latest work-state change in a recap.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct RecapEntry {
    pub session_id: SessionId,
    pub title: String,
    pub to: WorkState,
    pub reason: WorkReason,
    pub at: DateTime<Utc>,
}

/// What happened since a time (`work.recap`): leaders only, the latest
/// change per session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Recap {
    pub since: DateTime<Utc>,
    pub needs_you: u32,
    pub review: u32,
    pub done: u32,
    pub merged: u32,
    pub failed: u32,
    pub entries: Vec<RecapEntry>,
    /// What was spent since `since`; None when a price is unknown.
    #[serde(default)]
    #[ts(optional = nullable)]
    pub spend_usd: Option<f64>,
    /// Minutes agents were running since `since`.
    #[serde(default)]
    #[ts(as = "Option<f64>", optional)]
    pub active_minutes: f64,
    /// Leaders still working.
    #[serde(default)]
    #[ts(as = "Option<Vec<SessionId>>", optional)]
    pub running: Vec<SessionId>,
    /// Airlock actions waiting for the user.
    #[serde(default)]
    #[ts(as = "Option<u32>", optional)]
    pub airlock_staged: u32,
    /// Envelopes at or past their wrap-up threshold.
    #[serde(default)]
    #[ts(as = "Option<Vec<EnvelopeScope>>", optional)]
    pub envelopes_warned: Vec<EnvelopeScope>,
    /// The sessions that spent the most since `since`, most first (at most
    /// 10), priced as the feature cost is.
    #[serde(default)]
    #[ts(as = "Option<Vec<SessionSpend>>", optional)]
    pub spend_by_session: Vec<SessionSpend>,
}

/// What one session spent in a period (`Recap::spend_by_session`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SessionSpend {
    pub session_id: SessionId,
    pub title: String,
    pub cost_usd: f64,
    /// Part of it is estimated from token counts and model prices.
    pub estimated: bool,
}

/// Which card a notification opens the session at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum WorkCard {
    /// The approval or question card.
    Pending,
    /// The Result card (or the feature owner's delivery report).
    Result,
    /// The blocker banner (failed, crashed, usage limit, stopped).
    Blocker,
    /// The pull request (Inspector PR section).
    Pr,
}

/// What clicking a work notification opens: `{kind: "session", session_id, card}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum WorkTarget {
    Session {
        /// The session holding the card: the worker for `worker_needs_you`.
        session_id: SessionId,
        card: WorkCard,
    },
    /// A staged Airlock action (`airlock.get`).
    Airlock { id: String },
}

/// How a session that follows another (`session.create {follows}`) gets its folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FollowMode {
    /// In the followed session's folder (its worktree, when it has one).
    SameWorktree,
    /// On a new branch from the followed session's base, freshly fetched.
    NewBranch,
}

// ------------------------------------------------------------- proof (v1)
// Filled by the work-states track (`work::proof`); see target-flow-addendum §2.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CriterionStatus {
    #[default]
    Unchecked,
    /// The user ticked it.
    Checked,
    /// The critic's verdicts.
    Met,
    Unmet,
    Unclear,
}

/// One acceptance criterion taken from the session's first prompt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Criterion {
    pub index: u32,
    pub text: String,
    pub status: CriterionStatus,
    /// The critic's one-line reason.
    pub reason: Option<String>,
    /// For a fix session: a criterion of the original session.
    pub from_original: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EvidenceKind {
    /// The same test command failed earlier and passes now.
    FailedThenPassed,
    Passes,
    Fails,
    /// The last run reported no exit code: neither passing nor failing.
    Unknown,
}

/// One line of test evidence on the Result card.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Evidence {
    pub kind: EvidenceKind,
    /// The normalised test command.
    pub command: String,
    pub exit_code: Option<i32>,
    /// The `command_exec` item of the last run, for "Show output".
    pub item_id: String,
    /// For `failed_then_passed`: the failing run's item.
    pub before_item_id: Option<String>,
}

/// Something the result does not show, or shows as risky. Always visible.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Gap {
    NoTestsRan,
    TestsFailing { count: u32 },
    TestsWeakened { files: Vec<String> },
    SensitivePath { paths: Vec<String> },
    DependencyChanged { files: Vec<String> },
    LargeChange { added: u64, deleted: u64 },
    Uncommitted,
    NotPushed { commits: u32 },
    BaseBehind { commits: u32, base: String },
    CriteriaUnchecked { count: u32 },
    Collision { with_session: SessionId, files: u32 },
    AirlockPending { count: u32 },
}

impl Gap {
    /// The `kind` tag, as on the wire (and in `ResultSummary::gaps`).
    pub fn kind(&self) -> &'static str {
        match self {
            Gap::NoTestsRan => "no_tests_ran",
            Gap::TestsFailing { .. } => "tests_failing",
            Gap::TestsWeakened { .. } => "tests_weakened",
            Gap::SensitivePath { .. } => "sensitive_path",
            Gap::DependencyChanged { .. } => "dependency_changed",
            Gap::LargeChange { .. } => "large_change",
            Gap::Uncommitted => "uncommitted",
            Gap::NotPushed { .. } => "not_pushed",
            Gap::BaseBehind { .. } => "base_behind",
            Gap::CriteriaUnchecked { .. } => "criteria_unchecked",
            Gap::Collision { .. } => "collision",
            Gap::AirlockPending { .. } => "airlock_pending",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CriticVerdict {
    Met,
    Unmet,
    Unclear,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CriticFinding {
    pub path: String,
    pub line: Option<u32>,
    /// `major` or `minor`.
    pub severity: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum CriticStatus {
    #[default]
    Off,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CriticResult {
    pub status: CriticStatus,
    /// Why it failed ("Critic failed: …").
    pub error: Option<String>,
    pub findings: Vec<CriticFinding>,
    pub cost_usd: Option<f64>,
}

/// The evidence block of a Result card (Proof v1).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Proof {
    pub criteria: Vec<Criterion>,
    pub evidence: Vec<Evidence>,
    pub gaps: Vec<Gap>,
    pub critic: CriticResult,
}

/// A session's critic (`work.set_critic`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct CriticConfig {
    pub enabled: bool,
    pub provider: Option<ProviderKind>,
    /// None: the setting `proof.critic_model`.
    pub model: Option<String>,
}

// --------------------------------------------------------------- envelopes
// An optional cap on what a session, or a feature (owner and workers),
// spends; see `crate::envelopes` and target-flow-addendum §4.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EnvelopeMeasure {
    Usd,
    Minutes,
}

/// What an envelope caps.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum EnvelopeScope {
    Session {
        session_id: SessionId,
    },
    /// The feature owner and all its workers.
    Feature {
        owner_id: SessionId,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum EnvelopeState {
    #[default]
    Ok,
    /// Past the wrap-up threshold (`envelope.wrap_up_pct`); the agent was told.
    WrapUp,
    /// At or past a cap; the sessions in scope were interrupted.
    Reached,
    /// A dollar cap with an unknown price in scope: not enforced.
    Paused,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Envelope {
    pub id: String,
    pub scope: EnvelopeScope,
    pub cap_usd: Option<f64>,
    pub cap_minutes: Option<f64>,
    /// None when a price in scope is unknown.
    pub used_usd: Option<f64>,
    /// Active minutes: finished turns plus the running ones.
    pub used_minutes: f64,
    pub cost_known: bool,
    pub state: EnvelopeState,
    pub wrap_up_sent_at: Option<DateTime<Utc>>,
    pub reached_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
}

/// A stdio MCP server an agent is started with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McpServer {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
}

/// A named container the user works in. Every session is in exactly one
/// (see [`Session::workspace`]); the app shows one workspace at a time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Workspace {
    pub id: String,
    /// Unique, ignoring case; trimmed, 1 to 40 characters.
    pub name: String,
    pub created_at: DateTime<Utc>,
    /// Order in the app's workspace list, lowest first.
    pub position: u32,
}

/// What `Manager::delete_many` did, per session.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct BulkDeleteResult {
    /// Every session deleted: those asked for and the workers that went with them.
    pub deleted: Vec<SessionId>,
    /// The sessions that could not be deleted, with why. Workers under one
    /// that failed are kept with it, and are in neither list.
    pub failed: Vec<BulkDeleteFailure>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct BulkDeleteFailure {
    pub id: SessionId,
    pub error: String,
}

/// A session group the user created. Kept after its last session is deleted,
/// until the user deletes it in settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Group {
    pub name: String,
    /// Repositories that sessions in this group ran in.
    pub repos: Vec<GroupRepo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct GroupRepo {
    /// Root of the main working tree; sessions in a linked worktree count as its repository.
    pub path: String,
    /// When a session in this repository last joined the group. With several
    /// groups linked to one repository, the most recent one is suggested.
    pub last_used: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum TurnStatus {
    Running,
    Completed,
    Interrupted,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Turn {
    pub id: String,
    pub session_id: SessionId,
    pub status: TurnStatus,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub usage: Option<Usage>,
    pub error: Option<String>,
    /// Why the agent stopped, when the provider says and it is not a plain
    /// end of turn: `max_tokens`, `refusal` or `max_turn_requests` (ACP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stop_reason: Option<String>,
    /// The session's iteration this turn belongs to (`Session::iteration`
    /// when it started). Set by the daemon; None in turns from before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub iteration: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ItemKind {
    UserMessage,
    AgentMessage,
    Reasoning,
    ToolCall,
    CommandExec,
    FileChange,
    Plan,
    Subagent,
    WebSearch,
    McpCall,
    Error,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ItemStatus {
    InProgress,
    Completed,
    Failed,
}

/// A unit of work inside a turn. `text` accumulates streamed text (message,
/// reasoning). Kind specific structured data lives in `data`:
///
/// - `command_exec`: `{ command, cwd?, output, exit_code?, duration_ms? }`
/// - `file_change`: `{ changes: [{ path, kind, diff? }] }`
/// - `tool_call`: `{ tool_name, input, result?, is_error? }`
/// - `plan`: `{ steps: [{ step, status }] }` or `{ text }`
/// - `subagent`: `{ description, agent_type? }`
/// - `web_search`: `{ query, results? }`
/// - `mcp_call`: `{ server, tool, input, result?, is_error? }`
/// - `error` / `system`: `{ message, level? }`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Item {
    pub id: String,
    pub session_id: SessionId,
    pub turn_id: Option<String>,
    pub kind: ItemKind,
    pub status: ItemStatus,
    pub title: Option<String>,
    pub text: String,
    #[ts(type = "Record<string, unknown>")]
    pub data: serde_json::Value,
    /// For items produced by a subagent: the id of the parent `subagent` item.
    pub parent_id: Option<String>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}

impl Item {
    pub fn new(session_id: &str, turn_id: Option<String>, kind: ItemKind) -> Self {
        Self {
            id: crate::new_id(),
            session_id: session_id.to_string(),
            turn_id,
            kind,
            status: ItemStatus::InProgress,
            title: None,
            text: String::new(),
            data: serde_json::json!({}),
            parent_id: None,
            started_at: crate::now(),
            ended_at: None,
        }
    }
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = id.into();
        self
    }
    pub fn with_title(mut self, t: impl Into<String>) -> Self {
        self.title = Some(t.into());
        self
    }
    pub fn with_text(mut self, t: impl Into<String>) -> Self {
        self.text = t.into();
        self
    }
    pub fn with_data(mut self, d: serde_json::Value) -> Self {
        self.data = d;
        self
    }
    pub fn completed(mut self) -> Self {
        self.status = ItemStatus::Completed;
        self.ended_at = Some(crate::now());
        self
    }
    pub fn failed(mut self) -> Self {
        self.status = ItemStatus::Failed;
        self.ended_at = Some(crate::now());
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalKind {
    Command,
    FileChange,
    Permission,
    Tool,
    Generic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ApprovalOption {
    Accept,
    AcceptForSession,
    Decline,
    Cancel,
    EditInput,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ApprovalDecision {
    pub option: ApprovalOption,
    /// For `EditInput`: the modified tool input / command.
    #[ts(type = "Record<string, unknown> | null")]
    pub updated_input: Option<serde_json::Value>,
    /// Optional message to the agent (e.g. why declined).
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Approval {
    pub id: String,
    pub session_id: SessionId,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub kind: ApprovalKind,
    pub title: String,
    pub description: Option<String>,
    /// Kind specific payload: `{ command, cwd }`, `{ changes: [...] }`, `{ tool_name, input }`.
    #[ts(type = "Record<string, unknown>")]
    pub payload: serde_json::Value,
    pub options: Vec<ApprovalOption>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct QuestionOption {
    pub label: String,
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Question {
    pub id: String,
    pub header: Option<String>,
    pub question: String,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
    pub allow_free_text: bool,
    /// The answer is a secret (a password, a token): typed hidden, and kept
    /// out of the stored event log.
    #[serde(default)]
    pub secret: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UserInputRequest {
    pub id: String,
    pub session_id: SessionId,
    pub turn_id: Option<String>,
    pub item_id: Option<String>,
    pub questions: Vec<Question>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct UserInputResponse {
    pub request_id: String,
    /// question id -> selected labels / free text
    pub answers: HashMap<String, Vec<String>>,
    /// The user dismissed the question without answering; `answers` is empty.
    /// Claude is told so in a denied tool result. Codex has no way to say it:
    /// it gets no answers, which its own instructions read as "carry on with
    /// best judgment, do not ask again".
    #[serde(default)]
    pub declined: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    pub description: Option<String>,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SlashCommand {
    pub name: String,
    pub description: Option<String>,
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, Default)]
#[ts(export)]
pub struct CapabilitySet {
    pub structured: bool,
    pub models: bool,
    pub effort: bool,
    pub permission_modes: Vec<String>,
    pub sandbox_modes: Vec<String>,
    pub fork: bool,
    pub steer: bool,
    pub interrupt: bool,
    pub review: bool,
    pub compact: bool,
    pub mcp_status: bool,
    pub skills_list: bool,
    pub slash_commands: bool,
    pub images: bool,
    pub diff_stream: bool,
    pub plan_stream: bool,
    pub native_sessions: bool,
    pub rename: bool,
    pub terminal_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProviderInfo {
    pub kind: ProviderKind,
    pub display_name: String,
    pub available: bool,
    pub version: Option<String>,
    pub binary: Option<String>,
    pub capabilities: CapabilitySet,
    /// Agents reachable through this provider. Only the ACP provider has any.
    #[serde(default)]
    pub agents: Vec<AgentInfo>,
}

/// An agent launched through the Agent Client Protocol.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct AgentInfo {
    /// Stable id stored in `Session::agent` (e.g. `gemini`).
    pub id: String,
    pub display_name: String,
    /// argv that starts the agent in ACP mode.
    pub command: Vec<String>,
    /// Whether the agent's binary was found.
    pub available: bool,
    /// Resolved path of `command[0]` when found.
    pub binary: Option<String>,
    /// `builtin` for agents Aura knows about, `custom` for ones from `acp-agents.json`.
    pub source: String,
    // Modes learned from this agent's latest ACP session, plus local choices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub permission_modes: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct NativeSession {
    pub provider: ProviderKind,
    pub native_id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub updated_at: Option<DateTime<Utc>>,
    pub preview: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, Default)]
#[ts(export)]
pub struct ImageInput {
    /// Absolute path to an image on disk, or None when `data` is set.
    pub path: Option<String>,
    /// base64 data (no data: prefix) when pasted.
    pub data: Option<String>,
    pub media_type: Option<String>,
    /// File name, when the image came from a file. Display only.
    #[serde(default)]
    pub name: Option<String>,
    /// Small preview as a `data:` URL, recorded on the sent message so the
    /// transcript can show it without loading the full image.
    #[serde(default)]
    pub thumbnail: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    /// Size before the app shrank the image to the agent's limits; `width`
    /// and `height` are what was sent.
    #[serde(default)]
    pub original_width: Option<u32>,
    #[serde(default)]
    pub original_height: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, Default)]
#[serde(default)]
#[ts(export)]
pub struct Input {
    pub text: String,
    #[serde(default)]
    pub images: Vec<ImageInput>,
    /// Append to the running turn instead of queueing a new one (Codex steer).
    #[serde(default)]
    pub steer: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
#[ts(export)]
pub enum Setting {
    Model(String),
    Effort(String),
    PermissionMode(String),
    SandboxMode(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WorktreeOpts {
    /// Branch to create (or reuse) for the worktree.
    pub branch: String,
    /// Base ref to branch from. Defaults to HEAD's remote-tracking ref or HEAD.
    pub base: Option<String>,
    /// Directory in which to create the worktree. Defaults to `<repo>/.aura-worktrees/<branch>`.
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, Default)]
#[serde(default)]
#[ts(export)]
pub struct CreateSessionOpts {
    pub provider: ProviderKind,
    /// ACP agent id, required when `provider` is `Acp`.
    pub agent: Option<String>,
    /// Where the session works. Empty for an orchestrator gives it no folder
    /// (see [`Session::folderless`]); for other sessions it means the daemon's
    /// own directory.
    pub cwd: String,
    pub title: Option<String>,
    pub group: Option<String>,
    /// The workspace to create the session in. None (or empty) puts it in the
    /// workspace the user was last active in. A worker always goes into its
    /// orchestrator's workspace, whatever this says.
    pub workspace: Option<String>,
    /// Structured (default for AI providers) or Terminal.
    pub mode: Option<SessionMode>,
    /// argv for terminal sessions. Defaults to the user's shell.
    pub command: Option<Vec<String>>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub sandbox_mode: Option<String>,
    pub worktree: Option<WorktreeOpts>,
    /// Sent as the first message once the session is up.
    pub initial_prompt: Option<String>,
    /// Resume this native session instead of starting a new one.
    pub resume_native_id: Option<String>,
    /// When resuming, fork into a new native session.
    pub fork: bool,
    /// This session's own system prompt (see [`Session::system_prompt`]).
    pub system_prompt: Option<String>,
    /// See [`Session::orchestrator`].
    pub orchestrator: bool,
    /// See [`Session::orchestrator_id`].
    pub orchestrator_id: Option<SessionId>,
    /// See [`Session::feature_owner`]. Makes the session an orchestrator too.
    pub feature_owner: bool,
    /// For a feature owner: what the feature is for.
    pub feature_goal: Option<String>,
    /// For a feature owner: the feature's own autonomy. None follows the
    /// setting for every feature owner.
    pub autonomy: Option<crate::autonomy::Autonomy>,
    /// The session this one fixes or follows up (see [`Session::follows`]).
    pub follows: Option<SessionId>,
    /// With `follows` and no `cwd` / `worktree` of its own: where the new
    /// session works. None: in the followed session's folder.
    pub follow_mode: Option<FollowMode>,
    /// The specialist (id, name) a feature owner hires the session as. Only
    /// Aura sets it, through `Manager::hire`.
    #[serde(skip)]
    #[ts(skip)]
    pub specialist: Option<(String, String)>,
    /// The scheduled task (id, name) that starts the session. Only the
    /// scheduler sets it.
    #[serde(skip)]
    #[ts(skip)]
    pub scheduled_task: Option<(String, String)>,
}

impl Session {
    pub fn new(opts: &CreateSessionOpts) -> Self {
        let now = crate::now();
        let mode = opts.mode.unwrap_or(match opts.provider {
            ProviderKind::Terminal => SessionMode::Terminal,
            _ => SessionMode::Structured,
        });
        let title = opts.title.clone().unwrap_or_else(|| {
            let base = std::path::Path::new(&opts.cwd)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| opts.cwd.clone());
            format!("{} · {}", opts.label(), base)
        });
        Self {
            id: crate::new_id(),
            provider: opts.provider,
            agent: opts.agent.clone(),
            // When forking this is the source session; the provider replaces it with the new id.
            native_id: opts.resume_native_id.clone(),
            cwd: opts.cwd.clone(),
            worktree: None,
            title,
            group: opts.group.clone(),
            workspace: opts.workspace.clone().unwrap_or_default(),
            status: SessionStatus::Idle,
            mode,
            model: opts.model.clone(),
            effort: opts.effort.clone(),
            permission_mode: opts.permission_mode.clone(),
            sandbox_mode: opts.sandbox_mode.clone(),
            command: opts.command.clone(),
            created_at: now,
            last_activity: now,
            archived: false,
            pinned: false,
            usage: Usage::default(),
            last_error: None,
            pending_count: 0,
            exit_code: None,
            system_prompt: opts.system_prompt.clone().filter(|p| !p.trim().is_empty()),
            orchestrator: opts.orchestrator || opts.feature_owner,
            orchestrator_id: opts.orchestrator_id.clone(),
            feature_owner: opts.feature_owner,
            specialist_id: opts.specialist.as_ref().map(|(id, _)| id.clone()),
            specialist_name: opts.specialist.as_ref().map(|(_, name)| name.clone()),
            folderless: false,
            attention: None,
            scheduled_task_id: opts.scheduled_task.as_ref().map(|(id, _)| id.clone()),
            scheduled_task_name: opts.scheduled_task.as_ref().map(|(_, name)| name.clone()),
            scheduled_run: opts.scheduled_task.as_ref().map(|(id, _)| id.clone()),
            instructions: None,
            mcp_servers: vec![],
            requested_settings: vec![],
            airlock: None,
            work_state: WorkState::Idle,
            work_reason: WorkReason::None,
            work_since: Some(now),
            review: None,
            acceptance: None,
            review_base: None,
            blocker: None,
            later: None,
            prs: vec![],
            done_at: None,
            follows: opts.follows.clone().filter(|f| !f.is_empty()),
            iteration: 0,
            seen_at: None,
            result: None,
            critic: None,
        }
    }
}

impl CreateSessionOpts {
    /// Short name used in default titles: the ACP agent id, else the provider.
    pub fn label(&self) -> &str {
        match (&self.provider, &self.agent) {
            (ProviderKind::Acp, Some(agent)) => agent,
            (p, _) => p.as_str(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_and_questions_from_before_dismissal_and_secrets_read_as_false() {
        let r: UserInputResponse =
            serde_json::from_str(r#"{"request_id":"r1","answers":{"q":["a"]}}"#).unwrap();
        assert!(!r.declined);
        let q: Question = serde_json::from_str(
            r#"{"id":"q","header":null,"question":"?","options":[],"multi_select":false,"allow_free_text":true}"#,
        )
        .unwrap();
        assert!(!q.secret);
    }

    #[test]
    fn usage_since_is_what_one_turn_spent() {
        let before = Usage {
            input_tokens: 10,
            output_tokens: 5,
            cached_input_tokens: 100,
            cache_write_tokens: 40,
            total_cost_usd: Some(0.25),
            context_window: Some(200_000),
            context_used: Some(1_000),
            running_totals: true,
        };
        let after = Usage {
            input_tokens: 14,
            output_tokens: 9,
            cached_input_tokens: 300,
            cache_write_tokens: 90,
            total_cost_usd: Some(0.5),
            context_window: Some(200_000),
            context_used: Some(1_500),
            running_totals: true,
        };
        let turn = after.since(&before);
        assert_eq!(
            (
                turn.input_tokens,
                turn.output_tokens,
                turn.cached_input_tokens
            ),
            (4, 4, 200)
        );
        assert_eq!(turn.cache_write_tokens, 50);
        assert_eq!(turn.total_cost_usd, Some(0.25));
        assert_eq!(turn.context_used, Some(1_500));
        // A total that went down (a cleared conversation) never spends a negative amount.
        assert_eq!(before.since(&after).input_tokens, 0);
        assert_eq!(before.since(&after).total_cost_usd, Some(0.0));
    }

    #[test]
    fn usage_stored_before_running_totals_is_not_a_baseline() {
        let old: Usage = serde_json::from_str(r#"{"input_tokens":2,"output_tokens":5,"cached_input_tokens":90,"total_cost_usd":0.01,"context_window":200000,"context_used":20000}"#).unwrap();
        assert!(!old.running_totals);
    }
}
