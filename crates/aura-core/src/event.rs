use crate::types::*;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum NoticeLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum ItemDelta {
    /// Append to `item.text`.
    Text { text: String },
    /// Append to `item.data.output` (command output).
    Output { text: String },
    /// Merge into `item.data`.
    Data {
        #[ts(type = "Record<string, unknown>")]
        data: serde_json::Value,
    },
}

/// Normalized event stream. Every event carries `session_id` so clients can
/// route without inspecting the payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export)]
pub enum Event {
    SessionCreated {
        session: Session,
    },
    SessionUpdated {
        session: Session,
    },
    SessionRemoved {
        session_id: SessionId,
    },
    TurnStarted {
        session_id: SessionId,
        turn: Turn,
    },
    TurnCompleted {
        session_id: SessionId,
        turn: Turn,
    },
    ItemStarted {
        session_id: SessionId,
        item: Item,
    },
    ItemDelta {
        session_id: SessionId,
        item_id: String,
        delta: ItemDelta,
    },
    ItemCompleted {
        session_id: SessionId,
        item: Item,
    },
    ApprovalRequested {
        session_id: SessionId,
        approval: Approval,
    },
    ApprovalResolved {
        session_id: SessionId,
        approval_id: String,
        decision: ApprovalDecision,
    },
    UserInputRequested {
        session_id: SessionId,
        request: UserInputRequest,
    },
    UserInputResolved {
        session_id: SessionId,
        request_id: String,
        response: UserInputResponse,
    },
    Notice {
        session_id: SessionId,
        level: NoticeLevel,
        message: String,
    },
    UsageLimitReached {
        session_id: SessionId,
        provider: ProviderKind,
        account_key: String,
        resets_at: Option<chrono::DateTime<chrono::Utc>>,
        raw_message: String,
    },
    ResumePlansChanged {},
    /// Provider specific metadata (e.g. Claude `system/init`, Codex thread info).
    ProviderInfo {
        session_id: SessionId,
        #[ts(type = "Record<string, unknown>")]
        info: serde_json::Value,
    },
    /// Native session id became known or changed (e.g. after fork).
    NativeId {
        session_id: SessionId,
        native_id: String,
    },
    /// Usage changed (tokens, cost, context).
    Usage {
        session_id: SessionId,
        usage: Usage,
    },
    /// The structured driver or PTY process exited.
    ProcessExited {
        session_id: SessionId,
        exit_code: Option<i32>,
        message: Option<String>,
    },
    /// Settings acknowledged by the provider.
    SettingChanged {
        session_id: SessionId,
        setting: Setting,
    },
    /// The user dismissed the session's notices. Stored in the history like
    /// any other event, so a replay drops the notices that came before it.
    NoticesCleared {
        session_id: SessionId,
    },
    /// The feature a feature owner owns changed. Not part of the history:
    /// the feature record is its own state (see `feature.get`).
    FeatureUpdated {
        session_id: SessionId,
        feature: crate::features::Feature,
    },
    /// The specialists Aura suggested from repeated ad-hoc work changed:
    /// all of them, pending and resolved. Belongs to no session; not part
    /// of the history (see `suggestions.list`).
    SpecialistSuggestionsUpdated {
        suggestions: Vec<crate::features::SpecialistSuggestion>,
    },
    /// A workspace was created, renamed or deleted: all of them, in order.
    /// Belongs to no session; not part of the history (see `workspace.list`).
    WorkspacesChanged {
        workspaces: Vec<Workspace>,
    },
    /// Aura wrote a usage summary on its own (the daily one, see
    /// `usage.daily`). Belongs to no session; not part of the history
    /// (see `usage.reports`).
    UsageReport {
        report: crate::usage::UsageReport,
    },
    /// A session template was created, changed or deleted: all of them, by
    /// name. Belongs to no session; not part of the history (see `template.list`).
    TemplatesChanged {
        templates: Vec<crate::templates::SessionTemplate>,
    },
    /// A session's work state changed, or its reason kind changed within
    /// `needs_you`. Not part of the history: kept 30 days in the work log
    /// (see `work.recap`). The session's row arrives as `SessionUpdated`.
    WorkChanged {
        session_id: SessionId,
        /// The top of the session's tree: itself for a leader.
        leader_id: SessionId,
        from: WorkState,
        to: WorkState,
        reason: WorkReason,
        at: chrono::DateTime<chrono::Utc>,
        /// The desktop shows an OS notification for it (subject to the
        /// user's `notify.*` settings).
        notify: bool,
        /// What clicking the notification opens; set when `notify` is.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        target: Option<WorkTarget>,
    },
    /// An Airlock action was staged, or its status or receipt changed. Not
    /// part of the history (see `airlock.list`).
    AirlockChanged {
        action: crate::airlock::AirlockAction,
    },
    /// An envelope changed state (ok → wrap-up → reached), its cap changed,
    /// or its usage moved by 5 % or more. Not part of the history.
    EnvelopeChanged {
        envelope: Envelope,
    },
    /// A repository's collisions were recomputed and differ: the whole set
    /// for `repo_root`. Not part of the history.
    CollisionsChanged {
        repo_root: String,
        collisions: Vec<crate::collisions::Collision>,
    },
    /// A turn's result changed after it was set (the critic finished, a
    /// criterion was ticked): fetch `work.result` again. Not part of the history.
    ResultUpdated {
        session_id: SessionId,
        turn_id: String,
    },
}

impl Event {
    pub fn session_id(&self) -> &str {
        match self {
            Event::SessionCreated { session } | Event::SessionUpdated { session } => &session.id,
            Event::SessionRemoved { session_id }
            | Event::TurnStarted { session_id, .. }
            | Event::TurnCompleted { session_id, .. }
            | Event::ItemStarted { session_id, .. }
            | Event::ItemDelta { session_id, .. }
            | Event::ItemCompleted { session_id, .. }
            | Event::ApprovalRequested { session_id, .. }
            | Event::ApprovalResolved { session_id, .. }
            | Event::UserInputRequested { session_id, .. }
            | Event::UserInputResolved { session_id, .. }
            | Event::Notice { session_id, .. }
            | Event::UsageLimitReached { session_id, .. }
            | Event::ProviderInfo { session_id, .. }
            | Event::NativeId { session_id, .. }
            | Event::Usage { session_id, .. }
            | Event::ProcessExited { session_id, .. }
            | Event::SettingChanged { session_id, .. }
            | Event::NoticesCleared { session_id }
            | Event::FeatureUpdated { session_id, .. }
            | Event::WorkChanged { session_id, .. }
            | Event::ResultUpdated { session_id, .. } => session_id,
            Event::AirlockChanged { action } => &action.session_id,
            Event::EnvelopeChanged { envelope } => match &envelope.scope {
                EnvelopeScope::Session { session_id } => session_id,
                EnvelopeScope::Feature { owner_id } => owner_id,
            },
            Event::ResumePlansChanged {}
            | Event::SpecialistSuggestionsUpdated { .. }
            | Event::WorkspacesChanged { .. }
            | Event::UsageReport { .. }
            | Event::TemplatesChanged { .. }
            | Event::CollisionsChanged { .. } => "",
        }
    }

    /// Whether the event should be persisted into the replayable history.
    /// Session lifecycle events are derived from the session table instead.
    pub fn is_persistent(&self) -> bool {
        !matches!(
            self,
            Event::SessionCreated { .. }
                | Event::SessionUpdated { .. }
                | Event::SessionRemoved { .. }
                | Event::ResumePlansChanged {}
                | Event::UsageLimitReached { .. }
                | Event::ItemDelta { .. }
                | Event::FeatureUpdated { .. }
                | Event::SpecialistSuggestionsUpdated { .. }
                | Event::WorkspacesChanged { .. }
                | Event::UsageReport { .. }
                | Event::TemplatesChanged { .. }
                | Event::WorkChanged { .. }
                | Event::AirlockChanged { .. }
                | Event::EnvelopeChanged { .. }
                | Event::CollisionsChanged { .. }
                | Event::ResultUpdated { .. }
        )
    }
}

/// Raw PTY output for terminal sessions. Not part of the event log; the
/// scrollback buffer is the replay mechanism.
#[derive(Debug, Clone)]
pub struct PtyChunk {
    pub session_id: SessionId,
    pub data: bytes::Bytes,
}
