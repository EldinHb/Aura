//! Orchestration: one session (the orchestrator) starts and directs other
//! sessions (its workers) of any agent kind. Workers are ordinary sessions;
//! they only carry `orchestrator_id`. The orchestrator drives them through the
//! `aura mcp` tools, which call the methods here over the daemon RPC.
//!
//! Whenever a worker stops (its turn ends, it fails, or it waits on the user),
//! the orchestrator is sent a report once it is idle. Workers that `wait`
//! already returned are not reported again. Reports are messages from Aura
//! (see [`crate::prompts::aura_header`]), which the user's chat leaves out;
//! a turn one starts marks the orchestrator for the user only once its
//! workers are done.
//!
//! Messages from Aura that are not reports (notes) wait in a queue per
//! session until it is free; besides the user's answers to a feature owner,
//! they bring a feature owner's team its meetings and one-on-ones (see
//! `team`). A turn such a note starts on a worker *answers* it: its end is
//! not reported to the orchestrator, its last reply is the answer instead.
//!
//! An orchestrator need not belong to a folder. One created without one runs
//! in a directory of its own under [`Manager::enable_orchestrator_dirs`] and
//! names the folder of every worker it starts.
use super::Manager;
use crate::event::*;
use crate::prompts::{PromptPart, PromptSource};
use crate::types::*;
use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const LIMIT_STOP: &str = "Stopped by the usage limit. Aura resumes it after the reset if the user agrees. Don't message it.";

/// How long to wait before each new try to send a note to an orchestrator
/// whose agent could not take it; after the last, the note waits for the
/// next time the orchestrator is free.
const NOTE_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
];

/// Longest last reply included in a report; longer ones keep their end, where
/// agents put their summary.
const REPLY_LIMIT: usize = 6000;

#[derive(Default)]
pub(super) struct State {
    /// `aura` binary and data directory the MCP server is started with.
    /// Without them orchestrators get no tools.
    cli: Option<(PathBuf, PathBuf)>,
    /// Where orchestrators without a folder get their directories.
    dirs: Option<PathBuf>,
    /// Orchestrator id -> workers with a report not yet delivered.
    /// Each with its report as it was when the worker stopped, so a turn it
    /// takes before the report goes out (answering a meeting, say) does not
    /// replace what it reported.
    queued: HashMap<SessionId, BTreeMap<SessionId, WorkerReport>>,
    /// Orchestrators sent a report whose turn has not started yet.
    delivering: HashSet<SessionId>,
    /// Those of `delivering` sent a worker report, not another message from Aura.
    reporting: HashSet<SessionId>,
    /// Orchestrators whose current turn a worker report started.
    report_turns: HashSet<SessionId>,
    /// Workers sent a message whose turn has not started yet, so a `wait`
    /// right after dispatching does not mistake them for finished.
    dispatched: HashSet<SessionId>,
    /// Session id -> other messages from Aura waiting for it to be free,
    /// such as the user's answers to a feature owner, or a meeting's agenda
    /// for one of its workers. Sent one per turn, before worker reports.
    notes: HashMap<SessionId, VecDeque<Note>>,
    /// The note sent to an orchestrator whose agent has not yet shown it
    /// took it (see `note_events`). Registered before the send, so an echo
    /// that comes before `send` returns is not missed. One at a time.
    unacked: HashMap<SessionId, Pending>,
    /// Numbers deliveries, so a failed send only cleans up its own.
    next_delivery: u64,
    /// Orchestrator id -> notes its agent failed to take in a row.
    note_failures: HashMap<SessionId, u32>,
    /// Orchestrators whose notes wait: out a back-off after a failure, after
    /// the last retry, or after the user stopped it, until its agent works
    /// again (a turn ends well) or a retry is due.
    held: HashSet<SessionId>,
    /// Bumped to cancel the retry timers of an orchestrator: when it is
    /// stopped, deleted or demoted, or the daemon stops.
    retry_gen: HashMap<SessionId, u64>,
    /// Overrides [`NOTE_RETRY_DELAYS`].
    retry_delays: Option<Vec<Duration>>,
    /// Session token -> the session whose tools hold it, and what it may do
    /// (see `session_token` and `mod_tools_token`).
    tokens: HashMap<String, (SessionId, TokenScope)>,
    /// Feature owners the user stopped: sent nothing from Aura until a turn
    /// of theirs starts, which only the user can start then (see `pause_owner`).
    paused: HashSet<SessionId>,
    /// Workers sent a note to answer whose turn has not started yet.
    answer_next: HashMap<SessionId, NoteAbout>,
    /// Workers whose current turn answers a note: a meeting's agenda, a
    /// live meeting's turn or a teammate's question.
    answering: HashMap<SessionId, NoteAbout>,
    /// The daemon is stopping: agents that stop now did not fail, and what
    /// they were answering is asked again after the restart.
    shutting_down: bool,
}

/// A message from Aura that is not a worker report.
#[derive(Debug, Clone)]
pub(super) struct Note {
    pub text: String,
    /// What in its feature record the note brings a feature owner, marked
    /// delivered once it is sent, so a daemon restart sends it again.
    pub about: Option<NoteAbout>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum NoteAbout {
    /// The user's answer to this question.
    Answer(String),
    /// What the user made of this specialist suggestion.
    Suggestion(String),
    /// A meeting's agenda for one of its attendees, who answers it.
    Agenda {
        owner: SessionId,
        meeting: String,
        worker: SessionId,
    },
    /// Every answer to a meeting, for its owner.
    Meeting(String),
    /// A live meeting's thread so far for the attendee whose turn it is, who
    /// speaks in reply.
    Turn {
        owner: SessionId,
        meeting: String,
        round: u32,
        worker: SessionId,
    },
    /// A live meeting's round that ended, for its chair, the owner.
    Round { meeting: String, round: u32 },
    /// A one-on-one question for the one asked: a teammate answers it in
    /// its turn, the owner with `reply_to_teammate`.
    Ask { owner: SessionId, id: String },
    /// The answer to a one-on-one, for the one who asked.
    Reply { owner: SessionId, id: String },
}

impl NoteAbout {
    /// The feature owner whose record the note is about, when it is not the
    /// session it goes to.
    pub(super) fn owner(&self) -> Option<&str> {
        match self {
            NoteAbout::Agenda { owner, .. }
            | NoteAbout::Turn { owner, .. }
            | NoteAbout::Ask { owner, .. }
            | NoteAbout::Reply { owner, .. } => Some(owner),
            _ => None,
        }
    }

    /// Whether the turn it starts on `receiver` answers it.
    fn answered_by(&self, receiver: &str) -> bool {
        match self {
            NoteAbout::Agenda { .. } | NoteAbout::Turn { .. } => true,
            NoteAbout::Ask { owner, .. } => owner != receiver,
            _ => false,
        }
    }
}

/// A note sent and not yet taken in by the agent.
#[derive(Debug, Clone)]
pub(super) struct Pending {
    delivery: u64,
    note: Note,
    /// The turn the agent's echo of the note came in: unset until it comes.
    /// The echo alone is no proof (Claude and ACP show it before they write
    /// the prompt): the agent's own output in that turn, or that turn ending
    /// well, is.
    echoed: Option<Option<String>>,
}

/// What `deliver` sends.
enum Delivery {
    Report(String),
    Note(Note),
}

pub(super) const ALLOW_UNATTENDED_WORKERS: &str = "orchestrators.allow_unattended_workers";

/// Unknown ACP modes must not grant an orchestrator more authority or let
/// it bypass the check by requesting an unfamiliar mode.
fn permission_rank(mode: &str, provider: ProviderKind, sandbox: Option<&str>) -> Option<u8> {
    match mode {
        "plan" | "read-only" | "dontAsk" => Some(0),
        "untrusted" => Some(1),
        "default" | "ask" | "on-request" => Some(2),
        "accept-edits" | "acceptEdits" => Some(3),
        "auto" => Some(4),
        "never" if provider == ProviderKind::Codex => {
            Some(if sandbox == Some("danger-full-access") {
                5
            } else {
                4
            })
        }
        "bypass" | "bypassPermissions" | "auto-approve" => Some(5),
        _ => None,
    }
}

/// What an orchestrator asks for when it starts a worker.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkerSpec {
    /// `claude`, `codex`, or an ACP agent id (`gemini`, `acp:goose`, ...).
    pub agent: String,
    /// The worker's first message.
    pub prompt: String,
    pub title: Option<String>,
    /// The folder the worker works in. Defaults to the orchestrator's folder,
    /// which relative paths resolve against; an orchestrator without a folder
    /// must give an absolute path.
    pub cwd: Option<String>,
    /// Run the worker in a new git worktree on this branch.
    pub branch: Option<String>,
    /// Base ref for `branch`. Defaults to HEAD.
    pub base: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
}

/// A worker as the orchestrator sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkerReport {
    pub id: SessionId,
    pub title: String,
    pub agent: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    pub status: SessionStatus,
    pub cwd: String,
    pub branch: Option<String>,
    /// Approvals and questions waiting on the user.
    pub waiting_on_user: Vec<String>,
    pub last_error: Option<String>,
    /// The worker's last message to whoever wrote to it last.
    pub last_reply: Option<String>,
}

/// A folder or repository the user's sessions work in, for an orchestrator
/// choosing where a worker goes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct Project {
    /// Root of the main working tree, or the folder when it is not in a repository.
    pub path: String,
    pub repo: bool,
    /// Groups linked to it.
    pub groups: Vec<String>,
    /// Sessions that work in it, its worktrees included. Archived ones are not counted.
    #[ts(type = "number")]
    pub sessions: usize,
    pub last_used: DateTime<Utc>,
}

/// What a session token lets its session's tools do (see
/// [`Manager::session_token`] and [`Manager::mod_tools_token`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenScope {
    /// An orchestrator's or a team member's tools: its own `orchestrator.*`,
    /// `owner.*` and `team.*` methods (which the manager checks again), and
    /// the tools mods offer.
    Session,
    /// The tools mods offer (`mods.tools.*`) and nothing else.
    ModTools,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WaitResult {
    pub timed_out: bool,
    pub workers: Vec<WorkerReport>,
}

impl Manager {
    /// Give orchestrators their tools: `aura mcp`, run from `aura` against the
    /// daemon in `data_dir`.
    pub fn enable_orchestration(&self, aura: PathBuf, data_dir: PathBuf) {
        self.inner.orchestration.lock().cli = Some((aura, data_dir));
    }

    /// Keep the directories of orchestrators without a folder under `dir`.
    /// Without it they go to the system's temporary directory.
    pub fn enable_orchestrator_dirs(&self, dir: PathBuf) {
        self.inner.orchestration.lock().dirs = Some(dir);
    }

    /// The token a session's tools (its `aura mcp`) connect to the daemon
    /// with, made the first time it is asked for. It only lets them act for
    /// this session, never as the user; the daemon forgets it when the
    /// session is deleted or stops orchestrating, and when it stops. This is
    /// the token of an orchestrator's or a team member's tools
    /// ([`TokenScope::Session`]); other sessions get [`Self::mod_tools_token`].
    pub fn session_token(&self, id: &str) -> String {
        self.token_for(id, TokenScope::Session)
    }

    /// The token of a session's mods' tools, for a session that is neither an
    /// orchestrator nor on a team (a plain session, or any other worker). It
    /// reaches only `mods.tools.*` (and `daemon.ping`), acting for this session:
    /// a mod's tool learns the caller from the token, never from arguments.
    /// Forgotten when the session is deleted, and when the daemon stops.
    pub fn mod_tools_token(&self, id: &str) -> String {
        self.token_for(id, TokenScope::ModTools)
    }

    fn token_for(&self, id: &str, scope: TokenScope) -> String {
        let mut st = self.inner.orchestration.lock();
        if let Some((token, _)) = st
            .tokens
            .iter()
            .find(|(_, (s, sc))| s == id && *sc == scope)
        {
            return token.clone();
        }
        let token = format!(
            "s-{}{}",
            crate::new_id().replace('-', ""),
            crate::new_id().replace('-', "")
        );
        st.tokens.insert(token.clone(), (id.to_string(), scope));
        token
    }

    /// The session a session token belongs to.
    pub fn session_for_token(&self, token: &str) -> Option<SessionId> {
        self.token_scope(token).map(|(id, _)| id)
    }

    /// The session a session token belongs to, and what it may do.
    pub fn token_scope(&self, token: &str) -> Option<(SessionId, TokenScope)> {
        self.inner.orchestration.lock().tokens.get(token).cloned()
    }

    /// How long to wait before each new try to send a note an orchestrator's
    /// agent could not take. For tests and tuning; the default backs off from
    /// seconds to minutes.
    pub fn set_note_retry_delays(&self, delays: Vec<Duration>) {
        self.inner.orchestration.lock().retry_delays = Some(delays);
    }

    fn orchestrator_dirs(&self) -> PathBuf {
        self.inner
            .orchestration
            .lock()
            .dirs
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join("aura-orchestrators"))
    }

    /// Whether `cwd` has the shape of a directory Aura made for an
    /// orchestrator: a plainly named, direct child of the base directory.
    /// Nothing else is ever created or removed as one.
    pub(super) fn is_orchestrator_dir(&self, cwd: &str) -> bool {
        let dir = Path::new(cwd);
        matches!(dir.components().next_back(), Some(Component::Normal(_)))
            && dir.parent() == Some(self.orchestrator_dirs().as_path())
    }

    /// Whether the existing directory `dir` lies in the base directory of
    /// orchestrators, with `..` and links resolved. Only orchestrators without
    /// a folder work there, each in the one Aura made for it.
    pub(crate) fn in_orchestrator_dirs(&self, dir: &str) -> bool {
        let base = canonical(&self.orchestrator_dirs());
        std::fs::canonicalize(dir).is_ok_and(|d| d.starts_with(base))
    }

    /// Make the directory of a new orchestrator without a folder.
    pub(super) fn make_orchestrator_dir(&self, id: &str) -> Result<String> {
        let dir = self.orchestrator_dirs().join(id);
        std::fs::create_dir_all(&dir)
            .with_context(|| format!("create the orchestrator's directory {}", dir.display()))?;
        Ok(dir.to_string_lossy().into_owned())
    }

    /// Remove the directory of a deleted orchestrator without a folder, unless
    /// a session still works in it (a fork resumes in the same one).
    pub(super) fn remove_orchestrator_dir(&self, s: &Session) {
        if !s.folderless
            || !self.is_orchestrator_dir(&s.cwd)
            || self.list_sessions().iter().any(|o| o.cwd == s.cwd)
        {
            return;
        }
        if let Err(e) = std::fs::remove_dir_all(&s.cwd) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("remove orchestrator directory {}: {e}", s.cwd);
            }
        }
    }

    /// The `aura` binary and the data directory it is pointed at, when known.
    pub(super) fn aura_cli(&self) -> Option<(PathBuf, PathBuf)> {
        self.inner.orchestration.lock().cli.clone()
    }

    pub(super) fn mcp_servers_for(&self, s: &Session) -> Vec<McpServer> {
        let Some((aura, data_dir)) = self.inner.orchestration.lock().cli.clone() else {
            return vec![];
        };
        let mut args = vec![
            "mcp".into(),
            "--data-dir".into(),
            data_dir.to_string_lossy().into_owned(),
        ];
        // Its own token lets the server act for this session only. An
        // orchestrator gets its tools; a worker on a feature owner's team the
        // team's; every other session (a plain one, a worker on no team) only
        // the tools mods offer, with a token that reaches nothing else.
        let teammate = !s.orchestrator && self.team_owner(s).is_some();
        let (role, token) = if s.orchestrator {
            ("--orchestrator", self.session_token(&s.id))
        } else if teammate {
            ("--worker", self.session_token(&s.id))
        } else {
            ("--session", self.mod_tools_token(&s.id))
        };
        args.extend([role.into(), s.id.clone(), "--token".into(), token]);
        // A feature owner's server adds the owner's tools.
        if s.feature_owner {
            args.push("--feature-owner".into());
        }
        vec![McpServer {
            name: "aura".into(),
            command: aura.to_string_lossy().into_owned(),
            args,
        }]
    }

    /// The parts of the system prompt that explain the session's role.
    pub(super) fn orchestration_parts(
        &self,
        s: &Session,
        lb: Option<&crate::load_balancer::Stored>,
    ) -> Vec<PromptPart> {
        let aura = |label: &str, text: String| PromptPart::new(label, PromptSource::Aura, text);
        if s.orchestrator {
            let tools = self.inner.orchestration.lock().cli.is_some();
            let mut parts = vec![aura(
                "Orchestrator",
                crate::prompts::orchestrator_prompt(s, tools),
            )];
            if s.feature_owner {
                // Unreadable, the feature is the goal-less one its owner starts with.
                let feature = self.feature(&s.id).unwrap_or_else(|e| {
                    tracing::warn!("feature of {}: {e:#}", s.id);
                    crate::features::Feature::new(&s.id, "", None)
                });
                parts.extend([
                    aura(
                        "Feature owner",
                        crate::prompts::feature_owner_prompt(&feature.goal),
                    ),
                    aura("Autonomy", self.effective_autonomy(&feature).prompt()),
                    aura(
                        "Meetings",
                        self.meeting_settings()
                            .prompt(self.effective_meeting_mode(&feature)),
                    ),
                ]);
            }
            if let Some(p) = lb.and_then(|lb| lb.prompt()) {
                parts.push(aura("Load balancer", p));
            }
            return parts;
        }
        let Some(orchestrator) = s
            .orchestrator_id
            .as_deref()
            .and_then(|id| self.get_session(id).ok())
        else {
            return vec![];
        };
        let mut parts = vec![aura(
            "Worker",
            crate::prompts::worker_prompt(&orchestrator.title),
        )];
        if orchestrator.feature_owner && self.inner.orchestration.lock().cli.is_some() {
            parts.push(aura("Team", crate::prompts::team_prompt()));
        }
        parts.extend(self.specialist_part(s));
        parts
    }

    /// Make a session an orchestrator or a regular session again. Takes effect
    /// the next time its agent starts.
    pub async fn set_orchestrator(&self, id: &str, on: bool) -> Result<Session> {
        let s = self.get_session(id)?;
        if !on && s.folderless {
            bail!("this orchestrator has no folder, so it cannot be a regular session");
        }
        if on && s.mode == SessionMode::Terminal {
            bail!("an orchestrator runs in the structured view, where its workers' reports reach it; switch the session to it first");
        }
        self.update_session(id, |s| {
            s.orchestrator = on;
            if on {
                s.orchestrator_id = None;
            } else {
                // A feature owner is an orchestrator first; its record stays.
                s.feature_owner = false;
            }
        })?;
        if !on {
            self.forget_orchestrator(id);
        }
        self.restart_idle_agents(|s| s.id == id).await;
        self.get_session(id)
    }

    /// Forget a demoted orchestrator: detach its workers and drop the reports
    /// from and to it.
    fn forget_orchestrator(&self, id: &str) {
        let workers: Vec<String> = self
            .list_sessions()
            .into_iter()
            .filter(|s| s.orchestrator_id.as_deref() == Some(id))
            .map(|s| s.id)
            .collect();
        for w in &workers {
            let _ = self.update_session(w, |s| s.orchestrator_id = None);
        }
        self.drop_reports(id);
        // They are on no team now: their team's tools and messages go (the
        // mods' tools of a worker that was on no team stay).
        let mut st = self.inner.orchestration.lock();
        st.tokens
            .retain(|_, (s, scope)| !(workers.contains(s) && *scope == TokenScope::Session));
        for w in &workers {
            st.answer_next.remove(w);
            st.answering.remove(w);
        }
        for q in st.notes.values_mut() {
            q.retain(|n| n.about.as_ref().is_none_or(|a| a.owner() != Some(id)));
        }
        st.notes.retain(|_, q| !q.is_empty());
    }

    /// Drop the reports from and to a session that is deleted or no longer orchestrates.
    pub(super) fn drop_reports(&self, id: &str) {
        let mut st = self.inner.orchestration.lock();
        st.queued.remove(id);
        st.delivering.remove(id);
        st.reporting.remove(id);
        st.report_turns.remove(id);
        st.dispatched.remove(id);
        st.notes.remove(id);
        st.unacked.remove(id);
        st.note_failures.remove(id);
        st.held.remove(id);
        st.retry_gen.remove(id);
        st.paused.remove(id);
        st.tokens.retain(|_, (s, _)| s != id);
        st.answer_next.remove(id);
        st.answering.remove(id);
        for q in st.queued.values_mut() {
            q.remove(id);
        }
    }

    /// The session `id`, when it is an orchestrator.
    pub fn orchestrator(&self, id: &str) -> Result<Session> {
        let s = self.get_session(id)?;
        if !s.orchestrator {
            bail!("session {} is not an orchestrator", short(id));
        }
        Ok(s)
    }

    /// The orchestrator's worker matching `key`: an id, a title or an id
    /// prefix. A title or prefix that several workers share matches none.
    pub fn worker(&self, orchestrator: &str, key: &str) -> Result<Session> {
        let key = key.trim();
        let workers: Vec<Session> = self.workers_of(orchestrator);
        if let Some(s) = workers.iter().find(|s| s.id == key) {
            return Ok(s.clone());
        }
        let titled: Vec<&Session> = workers.iter().filter(|s| s.title == key).collect();
        match titled.as_slice() {
            [one] => return Ok((*one).clone()),
            [] => {}
            several => bail!(
                "{} workers are titled `{key}`; use the id of the one you mean: {}",
                several.len(),
                several
                    .iter()
                    .map(|s| format!("`{}`", s.id))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        }
        let matches: Vec<&Session> = workers
            .iter()
            .filter(|s| !key.is_empty() && s.id.starts_with(key))
            .collect();
        match matches.as_slice() {
            [one] => Ok((*one).clone()),
            [] => bail!("no worker of this orchestrator matches `{key}`; list_sessions shows them"),
            _ => bail!("`{key}` matches several workers; use the full id"),
        }
    }

    /// The session and everything under it: its workers, theirs, and so on,
    /// each orchestrator before its workers. Deleting the session deletes them all.
    pub fn with_workers(&self, id: &str) -> Vec<Session> {
        let all = self.list_sessions();
        let mut out: Vec<Session> = all.iter().filter(|s| s.id == id).cloned().collect();
        let mut i = 0;
        while i < out.len() {
            let parent = out[i].id.clone();
            for s in &all {
                if s.orchestrator_id.as_deref() == Some(parent.as_str())
                    && !out.iter().any(|o| o.id == s.id)
                {
                    out.push(s.clone());
                }
            }
            i += 1;
        }
        out
    }

    pub(super) fn workers_of(&self, orchestrator: &str) -> Vec<Session> {
        let mut v: Vec<Session> = self
            .list_sessions()
            .into_iter()
            .filter(|s| s.orchestrator_id.as_deref() == Some(orchestrator))
            .collect();
        v.sort_by_key(|s| s.created_at);
        v
    }

    /// Start a worker and give it its first task.
    pub async fn start_worker(&self, orchestrator: &str, spec: WorkerSpec) -> Result<Session> {
        self.start_worker_as(orchestrator, spec, None, None).await
    }

    /// The folder a worker asked for in `cwd` works in.
    pub fn worker_cwd(&self, orch: &Session, cwd: Option<&str>) -> Result<String> {
        let cwd = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) if orch.folderless => {
                let dir = resolve_dir("", c);
                if !Path::new(&dir).is_absolute() {
                    bail!("`cwd` must be an absolute path: you have no folder of your own for `{c}` to be relative to");
                }
                dir
            }
            Some(c) => resolve_dir(&orch.cwd, c),
            None if orch.folderless => bail!(
                "`cwd` is required: you have no folder of your own, so name the absolute path of the folder or repository the worker works in (list_projects shows the ones Aura knows)"
            ),
            None => orch.cwd.clone(),
        };
        if self.in_orchestrator_dirs(&cwd) {
            bail!("`{cwd}` is where Aura keeps the directories of orchestrators; give the worker the folder or repository it works in");
        }
        Ok(cwd)
    }

    fn check_worker_permission(
        &self,
        orch: &Session,
        requested: &str,
        provider: ProviderKind,
        sandbox: Option<&str>,
    ) -> Result<()> {
        let own = if orch.sandbox_mode.as_deref() == Some("read-only") {
            "read-only"
        } else {
            orch.permission_mode.as_deref().unwrap_or("default")
        };
        if permission_rank(requested, provider, sandbox).unwrap_or(5)
            > permission_rank(own, orch.provider, orch.sandbox_mode.as_deref()).unwrap_or(0)
            && self.get_setting(ALLOW_UNATTENDED_WORKERS)?.as_deref() != Some("true")
        {
            bail!("worker permission_mode `{requested}` is more permissive than the orchestrator's `{own}`. Choose a less permissive mode or enable “Let orchestrators start workers that skip approvals” in Settings → Orchestrators ({ALLOW_UNATTENDED_WORKERS}).");
        }
        Ok(())
    }

    /// The catalog can omit custom models. Only a known model's effort
    /// choices are authoritative. ACP publishes its choices after connecting.
    async fn validate_worker_settings(
        &self,
        provider: ProviderKind,
        model: Option<&str>,
        effort: Option<&str>,
        mode: Option<&str>,
    ) -> Result<Option<String>> {
        if provider == ProviderKind::Acp {
            return Ok(None);
        }
        let caps = self.provider(provider)?.capabilities();
        if let Some(mode) = mode {
            if !caps.permission_modes.iter().any(|m| m == mode) {
                bail!(
                    "{} does not support permission_mode `{mode}`; choose from {}",
                    provider.as_str(),
                    caps.permission_modes.join(", ")
                );
            }
        }
        if !caps.models || (model.is_none() && effort.is_none()) {
            return Ok(None);
        }
        let Ok(models) = self.list_models(provider).await else {
            return Ok(Some(format!(
                "Could not list {} models. Passing the settings to the agent without validation.",
                provider.as_str()
            )));
        };
        let Some(selected) = models
            .iter()
            .find(|m| model.map_or(m.is_default, |id| m.id == id))
        else {
            return Ok(Some(format!("{} model `{}` is not listed. Passing the settings to the agent without validation.", provider.as_str(), model.unwrap_or("default"))));
        };
        if let Some(e) = effort {
            if !selected.efforts.iter().any(|v| v == e) {
                let choices = if selected.efforts.is_empty() {
                    "omit effort".into()
                } else {
                    format!("choose from {}", selected.efforts.join(", "))
                };
                bail!(
                    "model `{}` does not support effort `{e}`; {choices}",
                    selected.id
                );
            }
        }
        Ok(None)
    }

    /// Start a worker, hired as `specialist` if given. A feature owner's
    /// workers join its team. A guest of a meeting is sent no brief: the
    /// meeting's agenda is its first message.
    pub(super) async fn start_worker_as(
        &self,
        orchestrator: &str,
        spec: WorkerSpec,
        specialist: Option<&crate::specialists::Specialist>,
        guest_of: Option<&str>,
    ) -> Result<Session> {
        if spec.permission_mode.is_some() {
            self.flush_events().await?;
        }
        let orch = self.orchestrator(orchestrator)?;
        if guest_of.is_none() && spec.prompt.trim().is_empty() {
            bail!("a worker needs a prompt");
        }
        if orch.feature_owner {
            self.may_staff(&orch.id)?;
        }
        let (provider, agent) = parse_agent(&spec.agent)?;
        // Rank the worker using the sandbox it will actually inherit.
        let same_agent = provider == orch.provider && agent == orch.agent;
        let sandbox = orch.sandbox_mode.clone().filter(|_| same_agent);
        let mode = spec.permission_mode.filter(|m| !m.is_empty());
        if let Some(m) = &mode {
            self.check_worker_permission(&orch, m, provider, sandbox.as_deref())?;
        }
        let bare = |a: &str| a.trim().trim_start_matches("acp:").to_ascii_lowercase();
        let preferences = specialist.filter(|s| {
            s.agent
                .as_deref()
                .is_none_or(|a| bare(a) == bare(&spec.agent))
        });
        let requested_model = spec.model.filter(|m| !m.trim().is_empty());
        let requested_effort = spec.effort.filter(|e| !e.trim().is_empty());
        let model = requested_model
            .clone()
            .or_else(|| preferences.and_then(|s| s.model.clone()))
            .filter(|m| provider != ProviderKind::Codex || m != "default");
        let effort = requested_effort
            .clone()
            .or_else(|| preferences.and_then(|s| s.effort.clone()));
        let mut requested = Vec::new();
        if requested_model.is_some() && provider != ProviderKind::Claude {
            requested.extend(model.clone().map(Setting::Model));
        }
        requested.extend(requested_effort.clone().map(Setting::Effort));
        requested.extend(mode.clone().map(Setting::PermissionMode));
        let key = agent.as_deref().unwrap_or(provider.as_str());
        if let Some(entry) = self
            .stored_load_balancer()?
            .forbidden(key, model.as_deref())
        {
            bail!("the user's load balancer settings forbid `{entry}`; pick another agent or model from list_agents");
        }
        let warning = self
            .validate_worker_settings(
                provider,
                model.as_deref(),
                requested_effort.as_deref(),
                mode.as_deref(),
            )
            .await?;
        let cwd = self.worker_cwd(&orch, spec.cwd.as_deref())?;
        let started = self
            .create(
                CreateSessionOpts {
                    provider,
                    agent,
                    cwd,
                    title: spec.title.filter(|t| !t.trim().is_empty()),
                    group: orch.group.clone(),
                    // An orchestra never spans two workspaces.
                    workspace: Some(orch.workspace.clone()),
                    model,
                    effort,
                    permission_mode: mode
                        .clone()
                        .or_else(|| orch.permission_mode.clone().filter(|_| same_agent)),
                    sandbox_mode: sandbox,
                    worktree: spec.branch.filter(|b| !b.trim().is_empty()).map(|branch| {
                        WorktreeOpts {
                            branch,
                            base: spec.base,
                            path: None,
                        }
                    }),
                    orchestrator_id: Some(orch.id.clone()),
                    specialist: specialist.map(|s| (s.id.clone(), s.name.clone())),
                    ..Default::default()
                },
                None,
                &requested,
            )
            .await;
        let session = match started {
            Ok(s) => s,
            Err(e) => {
                if let Some(failed) = e.downcast_ref::<super::SessionStartFailed>() {
                    if self
                        .get_session(&failed.session_id)
                        .is_ok_and(|s| s.worktree.is_some())
                    {
                        let _ = self.delete(&failed.session_id, true).await;
                    }
                }
                return Err(e);
            }
        };
        if let Some(message) = warning {
            self.publish(Event::Notice {
                session_id: session.id.clone(),
                level: NoticeLevel::Warn,
                message,
            });
        }
        // Startup emits settings through the same queue as later changes.
        // Compare before joining the team or dispatching a first prompt.
        self.flush_events().await?;
        let session = self.get_session(&session.id)?;
        for setting in &requested {
            let (field, want, actual) = match setting {
                Setting::Model(v) => ("model", v, &session.model),
                Setting::Effort(v) => ("effort", v, &session.effort),
                Setting::PermissionMode(v) => ("permission_mode", v, &session.permission_mode),
                Setting::SandboxMode(v) => ("sandbox_mode", v, &session.sandbox_mode),
            };
            if actual.as_ref() != Some(want) {
                let _ = self.delete(&session.id, true).await;
                bail!(
                    "{} {field} mismatch: requested `{want}`, applied `{}`; task not sent",
                    label(&session),
                    actual.as_deref().unwrap_or("default")
                );
            }
        }
        // Deleted while the worker started: it goes too, rather than be left
        // pointing at an orchestrator that is gone.
        let current = self.get_session(orchestrator);
        // Startup can include an agent handshake. Respect a restriction the
        // user applied while it was in progress, before sending the prompt.
        if let (Ok(parent), Some(mode)) = (&current, &mode) {
            if let Err(e) = self.check_worker_permission(
                parent,
                mode,
                session.provider,
                session.sandbox_mode.as_deref(),
            ) {
                let _ = self.delete(&session.id, true).await;
                return Err(e);
            }
        }
        match current {
            Err(_) => {
                let _ = self.delete(&session.id, true).await;
                bail!("the orchestrator was deleted while the worker started");
            }
            // Made a regular session meanwhile: like its other workers, this
            // one is on its own now, and its task is not sent.
            Ok(o) if !o.orchestrator => {
                let _ = self.update_session(&session.id, |s| s.orchestrator_id = None);
                bail!(
                    "this session stopped orchestrating while the worker started; {} (`{}`) is kept as a regular session and was not given the task",
                    session.title,
                    session.id
                );
            }
            // Checked again now it has started: a checkpoint review opened
            // meanwhile keeps it from the team and its task.
            Ok(o) if o.feature_owner => {
                let project = match &session.worktree {
                    Some(wt) => wt.repo_root.clone(),
                    None => {
                        let (me, cwd) = (self.clone(), session.cwd.clone());
                        tokio::task::spawn_blocking(move || me.project_root(&cwd))
                            .await
                            .unwrap_or_else(|_| session.cwd.clone())
                    }
                };
                let brief = Some((spec.prompt.as_str(), project.as_str()));
                if let Err(e) = self.join_team(orchestrator, &session, specialist, guest_of, brief)
                {
                    let _ = self.delete(&session.id, true).await;
                    return Err(e);
                }
            }
            Ok(_) => {}
        }
        if guest_of.is_none() {
            self.dispatch(orchestrator, &session.id, spec.prompt)
                .await?;
            self.flush_events().await?;
        }
        self.get_session(&session.id)
    }

    /// Send a message from the orchestrator to one of its workers.
    pub async fn message_worker(
        &self,
        orchestrator: &str,
        worker: &str,
        text: String,
    ) -> Result<Session> {
        let orch = self.orchestrator(orchestrator)?;
        let w = self.worker(orchestrator, worker)?;
        if text.trim().is_empty() {
            bail!("empty message");
        }
        if orch.feature_owner {
            self.may_message(&orch.id)?;
        }
        self.dispatch(orchestrator, &w.id, text).await?;
        self.get_session(&w.id)
    }

    /// Send a worker a message from its orchestrator. The user message it
    /// makes records the orchestrator in `data.from_orchestrator`, which tells
    /// it apart from what the user typed to the worker.
    async fn dispatch(&self, orchestrator: &str, worker: &str, text: String) -> Result<()> {
        let w = self.get_session(worker)?;
        // Unlike a manual user send, a dispatch may never clear a limit.
        let driver = if w.mode == SessionMode::Structured {
            let _gate = self.gate(worker).await;
            if self.limit_stopped(worker) {
                bail!(LIMIT_STOP);
            }
            let driver = self.prepare_send(worker).await?;
            self.stage_data(
                worker,
                &text,
                "from_orchestrator",
                serde_json::Value::String(orchestrator.to_string()),
            );
            Some(driver)
        } else {
            None
        };
        // A busy worker stays `running`, which `wait` already treats as busy;
        // marking it would wait for a turn that may never start on its own.
        let busy = w.status == SessionStatus::Running;
        if !busy {
            self.inner
                .orchestration
                .lock()
                .dispatched
                .insert(worker.to_string());
        }
        let input = Input {
            text: text.clone(),
            ..Default::default()
        };
        let result = match driver {
            Some(driver) => self.dispatch_input(worker, driver, input).await,
            None => self.send(worker, input).await,
        };
        if result.is_err() {
            self.inner.orchestration.lock().dispatched.remove(worker);
            self.unstage(worker, &text);
        }
        result
    }

    pub async fn interrupt_worker(&self, orchestrator: &str, worker: &str) -> Result<()> {
        let w = self.worker(orchestrator, worker)?;
        self.inner.orchestration.lock().dispatched.remove(&w.id);
        self.interrupt(&w.id).await
    }

    pub async fn stop_worker(&self, orchestrator: &str, worker: &str) -> Result<()> {
        let w = self.worker(orchestrator, worker)?;
        self.inner.orchestration.lock().dispatched.remove(&w.id);
        self.stop_by_request(&w.id).await
    }

    /// Delete one of the orchestrator's workers as the user would: stopped,
    /// with its history and its own workers, its worktree kept. Returns what
    /// was deleted, the worker first.
    pub async fn delete_worker(&self, orchestrator: &str, worker: &str) -> Result<Vec<Session>> {
        self.orchestrator(orchestrator)?;
        let w = self.worker(orchestrator, worker)?;
        let deleted = self.with_workers(&w.id);
        self.delete(&w.id, false).await?;
        Ok(deleted)
    }

    /// The folders and repositories the user's sessions work in and their
    /// groups are linked to, most recently used first. Asks git about each
    /// folder, so call it off the async runtime.
    pub fn projects(&self) -> Result<Vec<Project>> {
        fn add(
            found: &mut BTreeMap<String, Project>,
            path: String,
            repo: bool,
            last_used: DateTime<Utc>,
        ) -> &mut Project {
            let p = found.entry(path.clone()).or_insert_with(|| Project {
                path,
                repo,
                groups: vec![],
                sessions: 0,
                last_used,
            });
            p.repo |= repo;
            p.last_used = p.last_used.max(last_used);
            p
        }
        let mut found: BTreeMap<String, Project> = BTreeMap::new();
        let mut roots: HashMap<String, Option<String>> = HashMap::new();
        for s in self.list_sessions() {
            if s.folderless || self.in_orchestrator_dirs(&s.cwd) {
                continue;
            }
            let root = match &s.worktree {
                Some(wt) => Some(wt.repo_root.clone()),
                None => roots
                    .entry(s.cwd.clone())
                    .or_insert_with(|| self.repo_root(&s.cwd))
                    .clone(),
            };
            let repo = root.is_some();
            let p = add(
                &mut found,
                root.unwrap_or_else(|| s.cwd.clone()),
                repo,
                s.last_activity,
            );
            if !s.archived {
                p.sessions += 1;
            }
            if let Some(g) = s.group.filter(|g| !g.trim().is_empty()) {
                if !p.groups.contains(&g) {
                    p.groups.push(g);
                }
            }
        }
        for g in self.list_groups()? {
            for r in g.repos {
                let p = add(&mut found, r.path, true, r.last_used);
                if !p.groups.contains(&g.name) {
                    p.groups.push(g.name.clone());
                }
            }
        }
        let mut v: Vec<Project> = found
            .into_values()
            .filter(|p| Path::new(&p.path).is_dir())
            .map(|mut p| {
                p.groups.sort();
                p
            })
            .collect();
        v.sort_by(|a, b| b.last_used.cmp(&a.last_used).then(a.path.cmp(&b.path)));
        Ok(v)
    }

    pub fn worker_reports(&self, orchestrator: &str) -> Result<Vec<WorkerReport>> {
        self.orchestrator(orchestrator)?;
        Ok(self
            .workers_of(orchestrator)
            .iter()
            .filter(|s| !s.archived)
            .map(|s| self.report(s))
            .collect())
    }

    /// The last `turns` exchanges of a worker as plain text.
    pub fn worker_transcript(
        &self,
        orchestrator: &str,
        worker: &str,
        turns: usize,
    ) -> Result<String> {
        let w = self.worker(orchestrator, worker)?;
        let items = self.items(&w.id)?;
        let starts: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, i)| i.kind == ItemKind::UserMessage)
            .map(|(n, _)| n)
            .collect();
        let from = match starts.len().checked_sub(turns.max(1)) {
            Some(n) => starts[n],
            None => 0,
        };
        let mut out = format!(
            "{} ({}) · {} · {}\n",
            w.title,
            w.id,
            label(&w),
            status_name(w.status)
        );
        let marked = items
            .iter()
            .position(|i| i.kind == ItemKind::UserMessage && from_orchestrator(i));
        for (n, item) in items.iter().enumerate().skip(from) {
            let line = match item.kind {
                ItemKind::UserMessage if crate::prompts::is_aura_message(&item.text) => {
                    format!("\n## Message from Aura\n{}\n", item.text.trim())
                }
                ItemKind::UserMessage if from_orchestrator(item) => {
                    format!("\n## Your message to the worker\n{}\n", item.text.trim())
                }
                // Before Aura marked the orchestrator's messages, neither could be told apart.
                ItemKind::UserMessage if marked.is_some_and(|m| n > m) => {
                    format!("\n## Message from the user\n{}\n", item.text.trim())
                }
                ItemKind::UserMessage => {
                    format!("\n## Message to the worker\n{}\n", item.text.trim())
                }
                ItemKind::AgentMessage => format!("\n## Worker\n{}\n", item.text.trim()),
                ItemKind::Reasoning | ItemKind::System => continue,
                ItemKind::CommandExec => format!(
                    "- ran `{}`{}\n",
                    item.data
                        .get("command")
                        .and_then(|c| c.as_str())
                        .or(item.title.as_deref())
                        .unwrap_or("a command"),
                    match item.data.get("exit_code").and_then(|c| c.as_i64()) {
                        Some(0) | None => String::new(),
                        Some(code) => format!(" (exit {code})"),
                    }
                ),
                ItemKind::FileChange => {
                    let paths: Vec<&str> = item
                        .data
                        .get("changes")
                        .and_then(|c| c.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|c| c.get("path").and_then(|p| p.as_str()))
                                .collect()
                        })
                        .unwrap_or_default();
                    format!(
                        "- changed {}\n",
                        if paths.is_empty() {
                            "files".into()
                        } else {
                            paths.join(", ")
                        }
                    )
                }
                ItemKind::Error => format!(
                    "- error: {}\n",
                    item.data
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or(&item.text)
                ),
                _ => format!(
                    "- {}\n",
                    item.title.as_deref().unwrap_or(kind_name(item.kind))
                ),
            };
            out.push_str(&line);
        }
        let report = self.report(&w);
        for p in &report.waiting_on_user {
            out.push_str(&format!("\nWaiting on the user: {p}\n"));
        }
        Ok(out)
    }

    /// Wait until the given workers (all of them when empty) have stopped
    /// working: `any` returns at the first one. Returned workers count as
    /// reported.
    pub async fn wait_workers(
        &self,
        orchestrator: &str,
        workers: &[String],
        any: bool,
        timeout: Duration,
    ) -> Result<WaitResult> {
        self.orchestrator(orchestrator)?;
        let targets: Vec<Session> = if workers.is_empty() {
            self.workers_of(orchestrator)
                .into_iter()
                .filter(|s| !s.archived)
                .collect()
        } else {
            workers
                .iter()
                .map(|w| self.worker(orchestrator, w))
                .collect::<Result<_>>()?
        };
        let mut rx = self.subscribe();
        let deadline = tokio::time::Instant::now() + timeout;
        let timed_out = loop {
            let settled: Vec<bool> = targets.iter().map(|s| self.settled(&s.id)).collect();
            let done = if any {
                settled.iter().any(|x| *x)
            } else {
                settled.iter().all(|x| *x)
            };
            if done || targets.is_empty() {
                break false;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break true;
            }
            // Re-check on every event, and now and then in case one was missed.
            let _ =
                tokio::time::timeout((deadline - now).min(Duration::from_secs(2)), rx.recv()).await;
        };
        let mut reports = vec![];
        for s in &targets {
            let s = self.get_session(&s.id)?;
            // Returned here, it is not reported again; a report not yet sent
            // is what it stopped with, which a turn answering a meeting since
            // does not replace.
            let queued = self.settled(&s.id).then(|| {
                self.inner
                    .orchestration
                    .lock()
                    .queued
                    .get_mut(orchestrator)
                    .and_then(|q| q.remove(&s.id))
            });
            reports.push(queued.flatten().unwrap_or_else(|| self.report(&s)));
        }
        Ok(WaitResult {
            timed_out,
            workers: reports,
        })
    }

    /// Not working: idle, finished, failed, or waiting on the user.
    fn settled(&self, id: &str) -> bool {
        if self.inner.orchestration.lock().dispatched.contains(id) {
            return false;
        }
        self.get_session(id)
            .map(|s| s.status != SessionStatus::Running)
            .unwrap_or(true)
    }

    fn report(&self, s: &Session) -> WorkerReport {
        let mut waiting = vec![];
        if let Some(rt) = self.inner.runtimes.lock().get(&s.id) {
            for a in rt.pending_approvals.values() {
                waiting.push(format!("approval: {}", a.title));
            }
            for r in rt.pending_inputs.values() {
                for q in &r.questions {
                    waiting.push(format!("question: {}", q.question));
                }
            }
        }
        let last_reply = self.last_reply(&s.id);
        WorkerReport {
            id: s.id.clone(),
            title: s.title.clone(),
            agent: label(s),
            model: s.model.clone(),
            effort: s.effort.clone(),
            status: s.status,
            cwd: s.cwd.clone(),
            branch: s.worktree.as_ref().map(|w| w.branch.clone()),
            waiting_on_user: waiting,
            last_error: if self.limit_stopped(&s.id) {
                Some(LIMIT_STOP.into())
            } else {
                s.last_error
                    .clone()
                    .filter(|_| s.status == SessionStatus::Error)
            },
            last_reply,
        }
    }

    /// Completed items of a session, in order.
    pub(super) fn items(&self, id: &str) -> Result<Vec<Item>> {
        Ok(self
            .inner
            .store
            .events(id, 0, usize::MAX)?
            .into_iter()
            .filter_map(|e| match e.event {
                Event::ItemCompleted { item, .. } if item.parent_id.is_none() => Some(item),
                _ => None,
            })
            .collect())
    }

    /// Whether `ev` starts or ends a turn that a worker report started.
    /// Called for every event before the session row is updated.
    pub(super) fn report_turn(&self, ev: &Event) -> bool {
        // Called for every event, streamed text included: leave early.
        if !matches!(
            ev,
            Event::TurnStarted { .. } | Event::TurnCompleted { .. } | Event::ProcessExited { .. }
        ) {
            return false;
        }
        let sid = ev.session_id();
        let mut st = self.inner.orchestration.lock();
        match ev {
            Event::TurnStarted { .. } => {
                if st.reporting.remove(sid) {
                    st.report_turns.insert(sid.to_string())
                } else {
                    st.report_turns.remove(sid);
                    false
                }
            }
            Event::TurnCompleted { .. } => st.report_turns.remove(sid),
            Event::ProcessExited { .. } => {
                st.report_turns.remove(sid);
                false
            }
            _ => false,
        }
    }

    /// What the turn an event starts or ends answers, if it answers a note
    /// (see [`NoteAbout::answered_by`]). Called for every event before the
    /// session row is updated; an ending turn is forgotten here.
    pub(super) fn answer_turn(&self, ev: &Event) -> Option<NoteAbout> {
        if !matches!(
            ev,
            Event::TurnStarted { .. } | Event::TurnCompleted { .. } | Event::ProcessExited { .. }
        ) {
            return None;
        }
        let sid = ev.session_id();
        let mut st = self.inner.orchestration.lock();
        match ev {
            Event::TurnStarted { .. } => {
                let about = st.answer_next.remove(sid)?;
                st.answering.insert(sid.to_string(), about.clone());
                Some(about)
            }
            Event::TurnCompleted { .. } => st.answering.remove(sid),
            // Gone before its turn started, too.
            _ => st
                .answering
                .remove(sid)
                .or_else(|| st.answer_next.remove(sid)),
        }
    }

    /// Whether Aura sent the session a message (a report or a note) whose
    /// turn has not started yet, or reports wait to go out to it, or it is
    /// a worker sent a message that has not started its turn.
    pub(super) fn aura_in_flight(&self, id: &str) -> bool {
        let st = self.inner.orchestration.lock();
        st.delivering.contains(id)
            || st.dispatched.contains(id)
            || st.queued.get(id).is_some_and(|q| !q.is_empty())
    }

    /// Whether the turn about to start was claimed by a message from Aura.
    pub(super) fn delivering_to(&self, id: &str) -> bool {
        self.inner.orchestration.lock().delivering.contains(id)
    }

    /// Whether the session's current turn answers a note.
    pub(super) fn is_answering(&self, id: &str) -> bool {
        self.inner.orchestration.lock().answering.contains_key(id)
    }

    /// Stop treating agents that stop as stopped by the user: the daemon is
    /// going, and what they answer is asked again when it is back.
    pub(super) fn begin_shutdown(&self) {
        self.inner.orchestration.lock().shutting_down = true;
    }

    pub(super) fn shutting_down(&self) -> bool {
        self.inner.orchestration.lock().shutting_down
    }

    /// Whether a note about `about` waits in the session's queue again.
    pub(super) fn queued_again(&self, id: &str, about: &NoteAbout) -> bool {
        self.inner
            .orchestration
            .lock()
            .notes
            .get(id)
            .is_some_and(|q| q.iter().any(|n| n.about.as_ref() == Some(about)))
    }

    /// Drop the queued notes `drop` picks, wherever they wait.
    pub(super) fn drop_notes(&self, drop: impl Fn(&NoteAbout) -> bool) {
        let mut st = self.inner.orchestration.lock();
        for q in st.notes.values_mut() {
            q.retain(|n| !n.about.as_ref().is_some_and(&drop));
        }
        st.notes.retain(|_, q| !q.is_empty());
    }

    /// Whether a turn a report started ends with nothing for the user yet:
    /// it finished well and the orchestrator still has workers working or
    /// reports to take. When the last of them stops, the turn it reports
    /// starts the one that marks the orchestrator done.
    pub(super) fn quiet_report_turn(&self, ev: &Event, pending: u32) -> bool {
        let Event::TurnCompleted { session_id, turn } = ev else {
            return false;
        };
        if turn.status != TurnStatus::Completed || pending > 0 {
            return false;
        }
        let queued = self
            .inner
            .orchestration
            .lock()
            .queued
            .get(session_id)
            .is_some_and(|q| !q.is_empty());
        queued
            || self
                .workers_of(session_id)
                .iter()
                .any(|w| !w.archived && !self.settled(&w.id))
    }

    /// Follow events that matter to orchestration. Called for every event
    /// after the session row is updated, with what the turn that `ev` ends
    /// answered (see [`Manager::answer_turn`]).
    pub(super) fn on_orchestration_event(&self, ev: &Event, answered: Option<NoteAbout>) {
        self.note_events(ev);
        // A turn of a paused owner is the user's (Aura sends it nothing):
        // they set it going again, and what waited goes once the turn ends.
        if let Event::TurnStarted { session_id, .. } = ev {
            if self.paused(session_id) {
                self.pause_owner(session_id, false);
            }
        }
        // Called for every event, streamed text included: leave early.
        if !matches!(
            ev,
            Event::TurnStarted { .. }
                | Event::TurnCompleted { .. }
                | Event::ProcessExited { .. }
                | Event::ApprovalRequested { .. }
                | Event::ApprovalResolved { .. }
                | Event::UserInputRequested { .. }
                | Event::UserInputResolved { .. }
        ) {
            return;
        }
        let sid = ev.session_id();
        let ended = matches!(
            ev,
            Event::TurnCompleted { .. } | Event::ProcessExited { .. }
        );
        if ended || matches!(ev, Event::TurnStarted { .. }) {
            let mut st = self.inner.orchestration.lock();
            st.delivering.remove(sid);
            st.reporting.remove(sid);
            if !matches!(ev, Event::TurnCompleted { .. }) {
                st.dispatched.remove(sid);
            }
        }
        let Ok(s) = self.get_session(sid) else { return };
        // An owner that was itself stopped must not receive a stale
        // "don't message it" report after this worker has resumed.
        if matches!(ev, Event::TurnStarted { .. }) {
            if let Some(owner) = &s.orchestrator_id {
                if let Some(q) = self.inner.orchestration.lock().queued.get_mut(owner) {
                    if q.get(sid)
                        .is_some_and(|r| r.last_error.as_deref() == Some(LIMIT_STOP))
                    {
                        q.remove(sid);
                    }
                }
            }
        }
        let stopped = match ev {
            Event::TurnCompleted { .. }
            | Event::ApprovalRequested { .. }
            | Event::UserInputRequested { .. } => true,
            Event::ProcessExited { message, .. } => message.is_some(),
            _ => false,
        };
        // A turn that answers a meeting or a teammate brings its answer
        // there, not to the orchestrator: no report, which would cost the
        // orchestrator a turn for what it gets anyway.
        let answering = answered.is_some() || (stopped && self.is_answering(sid));
        if ended {
            if let Some(about) = answered {
                self.answer_ended(sid, about, ev);
            }
        }
        // Its agent failed: what waits for it to answer gets no answer.
        if let Event::ProcessExited {
            message: Some(m), ..
        } = ev
        {
            self.unavailable(&s, &format!("failed: {m}"), false);
        }
        // A worker that waits on a teammate's or the owner's answer is not
        // done: it is reported when it goes on with the answer.
        let waits = matches!(ev, Event::TurnCompleted { turn, .. } if turn.status == TurnStatus::Completed)
            && self.waits_on_answer(&s);
        if stopped && !answering && !waits {
            if let Some(o) = s
                .orchestrator_id
                .clone()
                .filter(|o| self.get_session(o).is_ok_and(|o| o.orchestrator))
            {
                let mut report = self.report(&s);
                {
                    let mut st = self.inner.orchestration.lock();
                    let q = st.queued.entry(o.clone()).or_default();
                    // A stop without a reply of its own (an approval asked
                    // for at once) keeps the reply not yet reported.
                    if report.last_reply.is_none() {
                        report.last_reply = q.get(&s.id).and_then(|r| r.last_reply.clone());
                    }
                    q.insert(s.id.clone(), report);
                }
                self.flush_reports(&o);
            }
        }
        // Whatever made the orchestrator idle (a turn ending, an approval
        // resolved after it), it can take reports now. Not right after the
        // user interrupted it, though: that would set it going again at once.
        let interrupted = matches!(ev, Event::TurnCompleted { turn, .. } if turn.status == TurnStatus::Interrupted);
        let notes = self.inner.orchestration.lock().notes.contains_key(sid);
        if (s.orchestrator || notes) && !interrupted {
            self.flush_reports(&s.id);
        }
    }

    /// Follow the note an orchestrator was sent until its agent shows it
    /// took it in: its echo of the note, then its own output in that turn or
    /// the turn ending well. A failed turn or a crash before that is a
    /// failure to take it (see `note_failed`); a stop puts it back, held. A
    /// turn that ends well also shows the agent works again, which ends a hold.
    fn note_events(&self, ev: &Event) {
        let sid = ev.session_id();
        let mut st = self.inner.orchestration.lock();
        let in_turn = |echoed: &Option<Option<String>>, turn: &Option<String>| match echoed {
            Some(None) => true,
            Some(t) => t == turn,
            None => false,
        };
        enum Outcome {
            Received(Option<NoteAbout>),
            Failed(Note),
            Stopped(Note),
        }
        let mut outcome = None;
        if let Some(p) = st.unacked.get_mut(sid) {
            match ev {
                Event::ItemCompleted { item, .. }
                    if item.kind == ItemKind::UserMessage
                        && item.parent_id.is_none()
                        && p.echoed.is_none()
                        && item.text.trim() == p.note.text.trim() =>
                {
                    p.echoed = Some(item.turn_id.clone());
                }
                Event::ItemStarted { item, .. } | Event::ItemCompleted { item, .. }
                    if agent_output(item.kind) && in_turn(&p.echoed, &item.turn_id) =>
                {
                    outcome = Some(Outcome::Received(p.note.about.clone()));
                }
                Event::TurnCompleted { turn, .. } if in_turn(&p.echoed, &Some(turn.id.clone())) => {
                    outcome = Some(if turn.status == TurnStatus::Failed {
                        Outcome::Failed(p.note.clone())
                    } else {
                        Outcome::Received(p.note.about.clone())
                    });
                }
                Event::ProcessExited { message, .. } => {
                    outcome = Some(if message.is_some() {
                        Outcome::Failed(p.note.clone())
                    } else {
                        Outcome::Stopped(p.note.clone())
                    });
                }
                _ => {}
            }
        }
        if outcome.is_some() {
            st.unacked.remove(sid);
        }
        let works =
            matches!(ev, Event::TurnCompleted { turn, .. } if turn.status == TurnStatus::Completed);
        match outcome {
            Some(Outcome::Received(about)) => {
                Self::clear_hold(&mut st, sid);
                drop(st);
                if let Some(about) = about {
                    self.note_delivered(sid, &about);
                }
            }
            Some(Outcome::Failed(note)) => {
                drop(st);
                self.note_failed(sid, note, "its agent stopped before it took it in".into());
            }
            Some(Outcome::Stopped(note)) => {
                st.notes
                    .entry(sid.to_string())
                    .or_default()
                    .push_front(note);
                st.held.insert(sid.to_string());
            }
            None if works => Self::clear_hold(&mut st, sid),
            None => {}
        }
    }

    /// Pause a feature owner the user stopped, or (`false`) let Aura send it
    /// messages again. Kept in its feature too, for after a restart.
    pub(super) fn pause_owner(&self, id: &str, paused: bool) {
        {
            let mut st = self.inner.orchestration.lock();
            if paused {
                st.paused.insert(id.to_string());
            } else if !st.paused.remove(id) {
                return;
            }
        }
        let saved = self.change_feature(id, |f| {
            f.stopped = paused;
            Ok(())
        });
        if let Err(e) = saved {
            tracing::warn!("keep whether {id} is paused: {e:#}");
        }
    }

    /// Whether Aura holds everything back from a feature owner the user stopped.
    pub(super) fn paused(&self, id: &str) -> bool {
        self.inner.orchestration.lock().paused.contains(id)
    }

    /// After a restart: owners the user had stopped stay paused.
    pub(super) fn restore_paused(&self, f: &crate::features::Feature) {
        if f.stopped {
            self.inner
                .orchestration
                .lock()
                .paused
                .insert(f.owner_id.clone());
        }
    }

    /// The agent works: notes go again, with a fresh count of failures.
    fn clear_hold(st: &mut State, id: &str) {
        st.held.remove(id);
        st.note_failures.remove(id);
        *st.retry_gen.entry(id.to_string()).or_default() += 1;
    }

    /// The user stopped an orchestrator (or the daemon stops): its retry
    /// timers are void, and its notes wait until its agent works again,
    /// rather than start it again on their own.
    pub(super) fn hold_notes(&self, id: &str) {
        let mut st = self.inner.orchestration.lock();
        *st.retry_gen.entry(id.to_string()).or_default() += 1;
        if st.notes.get(id).is_some_and(|n| !n.is_empty()) || st.held.contains(id) {
            st.held.insert(id.to_string());
        }
    }

    /// Whether a message from Aura is on its way to the session: a note or a
    /// worker report waiting, or one sent whose turn has not started.
    pub(super) fn is_shutting_down(&self) -> bool {
        self.inner.orchestration.lock().shutting_down
    }

    pub(super) fn has_undelivered(&self, id: &str) -> bool {
        let st = self.inner.orchestration.lock();
        st.notes.get(id).is_some_and(|n| !n.is_empty())
            || st.queued.get(id).is_some_and(|q| !q.is_empty())
            || st.delivering.contains(id)
            || st.unacked.contains_key(id)
            || st.dispatched.contains(id)
            || st.answer_next.contains_key(id)
    }

    /// Hold a session's notes until its agent works again, whether or not
    /// any wait now, so one that comes later does not start it either.
    pub(super) fn hold_all_notes(&self, id: &str) {
        let mut st = self.inner.orchestration.lock();
        *st.retry_gen.entry(id.to_string()).or_default() += 1;
        st.held.insert(id.to_string());
    }

    /// An orchestrator's agent could not take a note: it goes back to the
    /// front of the queue, which is held, and is tried again after the next
    /// of the retry delays. After the last it waits until the agent works again.
    fn note_failed(&self, id: &str, note: Note, why: String) {
        let (delay, generation) = {
            let mut st = self.inner.orchestration.lock();
            st.notes.entry(id.to_string()).or_default().push_front(note);
            st.held.insert(id.to_string());
            let failures = st.note_failures.entry(id.to_string()).or_default();
            *failures += 1;
            let n = *failures as usize;
            let delay = st
                .retry_delays
                .as_deref()
                .unwrap_or(&NOTE_RETRY_DELAYS)
                .get(n - 1)
                .copied();
            let generation = st.retry_gen.entry(id.to_string()).or_default();
            *generation += 1;
            (delay, *generation)
        };
        self.publish(Event::Notice {
            session_id: id.to_string(),
            level: NoticeLevel::Warn,
            message: format!(
                "Could not deliver a message from Aura: {why}. {}",
                if delay.is_some() {
                    "Aura tries again shortly."
                } else {
                    "Aura sends it once the agent works again."
                }
            ),
        });
        let Some(delay) = delay else { return };
        let me = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let due = {
                let mut st = me.inner.orchestration.lock();
                let due = st.retry_gen.get(&id) == Some(&generation);
                if due {
                    st.held.remove(&id);
                }
                due
            };
            if due {
                me.flush_reports(&id);
            }
        });
    }

    /// Free to take a message from Aura: a structured session that is not
    /// working and not waiting on the user. Whether one is already being sent
    /// is checked when claiming the `delivering` gate.
    fn takes_aura_message(&self, s: &Session) -> bool {
        let busy = self
            .inner
            .runtimes
            .lock()
            .get(&s.id)
            .is_some_and(|r| r.current_turn.is_some());
        !s.archived
            && s.mode == SessionMode::Structured
            && matches!(s.status, SessionStatus::Idle | SessionStatus::Error)
            && !busy
    }

    /// Put a note from Aura in a session's chat without starting a turn: a
    /// `system` item titled `title`, in the running turn if there is one. The
    /// user sees it; the agent does not, so whoever posts it tells the agent
    /// in its next message if it should know. `from`: the mod that posted it
    /// (id, label), as the mod host knows it; its label heads the title.
    pub fn post_note(
        &self,
        id: &str,
        title: &str,
        text: &str,
        from: Option<(&str, &str)>,
    ) -> Result<()> {
        self.get_session(id)?;
        let turn = self
            .inner
            .runtimes
            .lock()
            .get(id)
            .and_then(|r| r.current_turn.as_ref().map(|t| t.id.clone()));
        let (title, data) = match from {
            Some((mod_id, label)) => (
                format!("{label}: {title}"),
                serde_json::json!({ "message": text, "note": true, "mod": { "id": mod_id, "label": label } }),
            ),
            None => (
                title.to_string(),
                serde_json::json!({ "message": text, "note": true }),
            ),
        };
        let item = Item::new(id, turn, ItemKind::System)
            .with_title(title)
            .with_text(text)
            .with_data(data)
            .completed();
        self.publish(Event::ItemCompleted {
            session_id: id.to_string(),
            item,
        });
        Ok(())
    }

    /// Send a message from Aura (not the user) to a session if it is free to
    /// take it now. Returns false, sending nothing, when it is not. Shares the
    /// gate with worker reports, so the two never start two turns at once.
    pub async fn send_when_free(&self, id: &str, text: String) -> Result<bool> {
        let s = self.get_session(id)?;
        // Checked and claimed under one lock, so a worker report cannot slip in.
        if self.paused(id)
            || self.limit_stopped(id)
            || !self.takes_aura_message(&s)
            || !self
                .inner
                .orchestration
                .lock()
                .delivering
                .insert(id.to_string())
        {
            return Ok(false);
        }
        let result = self
            .send_from_aura(
                id,
                Input {
                    text,
                    ..Default::default()
                },
            )
            .await;
        if result.is_err() {
            self.inner.orchestration.lock().delivering.remove(id);
        }
        result.map(|_| true)
    }

    /// The session's last reply since the last message it was sent.
    pub fn last_reply(&self, id: &str) -> Option<String> {
        let items = self.items(id).ok()?;
        let last_user = items
            .iter()
            .rposition(|i| i.kind == ItemKind::UserMessage)
            .map_or(0, |n| n + 1);
        items[last_user..]
            .iter()
            .rev()
            .find(|i| i.kind == ItemKind::AgentMessage && !i.text.trim().is_empty())
            .map(|i| tail(i.text.trim(), REPLY_LIMIT))
    }

    /// Send the orchestrator its queued reports, if it is free to take them.
    fn flush_reports(&self, orchestrator: &str) {
        let Ok(o) = self.get_session(orchestrator) else {
            return;
        };
        if o.archived {
            self.inner.orchestration.lock().queued.remove(orchestrator);
            return;
        }
        // The user stopped it: notes and reports wait until they resume it.
        if self.paused(orchestrator) || self.limit_stopped(orchestrator) {
            return;
        }
        let busy = self
            .inner
            .runtimes
            .lock()
            .get(orchestrator)
            .is_some_and(|r| r.current_turn.is_some());
        // A failed orchestrator still takes notes, such as the user's answer
        // it waits for: sending one starts its agent again.
        let free = o.status == SessionStatus::Idle;
        let failed = o.status == SessionStatus::Error;
        if o.mode != SessionMode::Structured || busy || !(free || failed) {
            return;
        }
        self.drop_stale_meeting_notes(orchestrator);
        // Claim the gate in the same lock that checks it, so a message from
        // `send_when_free` cannot start a second turn at the same time.
        let workers = {
            let mut st = self.inner.orchestration.lock();
            if st.delivering.contains(orchestrator) {
                return;
            }
            // Other messages from Aura first, one per turn; the reports
            // follow when that turn ends.
            // One note at a time, and none while they are held.
            let note = if st.held.contains(orchestrator) || st.unacked.contains_key(orchestrator) {
                None
            } else {
                st.notes.get_mut(orchestrator).and_then(VecDeque::pop_front)
            };
            if st.notes.get(orchestrator).is_some_and(VecDeque::is_empty) {
                st.notes.remove(orchestrator);
            }
            if let Some(note) = note {
                st.delivering.insert(orchestrator.to_string());
                // Claimed with the gate: the turn it starts answers it.
                if let Some(about) = note.about.clone().filter(|a| a.answered_by(orchestrator)) {
                    st.answer_next.insert(orchestrator.to_string(), about);
                }
                drop(st);
                self.deliver(orchestrator, Delivery::Note(note));
                return;
            }
            if !free {
                return;
            }
            match st.queued.remove(orchestrator) {
                Some(q) if !q.is_empty() => {
                    st.delivering.insert(orchestrator.to_string());
                    st.reporting.insert(orchestrator.to_string());
                    q
                }
                _ => return,
            }
        };
        let reports: Vec<WorkerReport> = workers
            .into_values()
            .filter(|r| self.get_session(&r.id).is_ok())
            .collect();
        if reports.is_empty() {
            let mut st = self.inner.orchestration.lock();
            st.delivering.remove(orchestrator);
            st.reporting.remove(orchestrator);
            return;
        }
        self.deliver(orchestrator, Delivery::Report(report_message(&reports)));
    }

    /// Drop the meeting notes waiting for a session that are out of date
    /// (see `stale_meeting_note`), before it is sent the next.
    fn drop_stale_meeting_notes(&self, id: &str) {
        let waiting: Vec<NoteAbout> = self
            .inner
            .orchestration
            .lock()
            .notes
            .get(id)
            .map(|q| {
                q.iter()
                    .filter_map(|n| n.about.clone())
                    .filter(|a| matches!(a, NoteAbout::Agenda { .. } | NoteAbout::Turn { .. }))
                    .collect()
            })
            .unwrap_or_default();
        let stale: Vec<NoteAbout> = waiting
            .into_iter()
            .filter(|a| self.stale_meeting_note(a))
            .collect();
        if stale.is_empty() {
            return;
        }
        let mut st = self.inner.orchestration.lock();
        if let Some(q) = st.notes.get_mut(id) {
            q.retain(|n| !n.about.as_ref().is_some_and(|a| stale.contains(a)));
        }
        st.notes.retain(|_, q| !q.is_empty());
    }

    /// Queue a message from Aura (not a worker report) for a session, sent
    /// as soon as it is free.
    pub(super) fn queue_note(&self, orchestrator: &str, note: Note) {
        self.inner
            .orchestration
            .lock()
            .notes
            .entry(orchestrator.to_string())
            .or_default()
            .push_back(note);
        self.flush_reports(orchestrator);
    }

    /// Send a message the `delivering` gate was claimed for. A note is
    /// registered as pending before it is sent (see `note_events`); one that
    /// cannot be sent counts as a failure (see `note_failed`).
    fn deliver(&self, orchestrator: &str, delivery: Delivery) {
        let me = self.clone();
        let id = orchestrator.to_string();
        let number = match &delivery {
            Delivery::Note(note) => {
                let mut st = self.inner.orchestration.lock();
                st.next_delivery += 1;
                let number = st.next_delivery;
                st.unacked.insert(
                    id.clone(),
                    Pending {
                        delivery: number,
                        note: note.clone(),
                        echoed: None,
                    },
                );
                Some(number)
            }
            Delivery::Report(_) => None,
        };
        tokio::spawn(async move {
            let text = match &delivery {
                Delivery::Report(text) => text.clone(),
                Delivery::Note(n) => n.text.clone(),
            };
            let Err(e) = me
                .send_from_aura(
                    &id,
                    Input {
                        text,
                        ..Default::default()
                    },
                )
                .await
            else {
                return;
            };
            {
                let mut st = me.inner.orchestration.lock();
                st.delivering.remove(&id);
                st.reporting.remove(&id);
            }
            match delivery {
                Delivery::Note(note) => {
                    let ours = {
                        let mut st = me.inner.orchestration.lock();
                        let ours = st.unacked.get(&id).map(|p| Some(p.delivery)) == Some(number);
                        if ours {
                            st.unacked.remove(&id);
                            // The turn it was to start never comes.
                            st.answer_next.remove(&id);
                        }
                        ours
                    };
                    if ours {
                        me.note_failed(&id, note, format!("{e:#}"));
                    }
                }
                Delivery::Report(_) => me.publish(Event::Notice {
                    session_id: id,
                    level: NoticeLevel::Warn,
                    message: format!("Could not deliver a worker report: {e:#}"),
                }),
            }
        });
    }

    /// Whether the stored history of a session shows its agent took `text`
    /// in: its echo, then its own output in that turn or the turn ending well.
    pub(super) fn received_in_history(&self, id: &str, text: &str) -> bool {
        let Ok(events) = self.inner.store.events(id, 0, usize::MAX) else {
            return false;
        };
        let mut turns: Vec<Option<String>> = vec![];
        for e in events {
            match e.event {
                Event::ItemCompleted { item, .. }
                    if item.kind == ItemKind::UserMessage
                        && item.parent_id.is_none()
                        && item.text.trim() == text.trim() =>
                {
                    turns.push(item.turn_id);
                }
                Event::ItemStarted { item, .. } | Event::ItemCompleted { item, .. }
                    if agent_output(item.kind)
                        && turns.iter().any(|t| t.is_none() || *t == item.turn_id) =>
                {
                    return true;
                }
                Event::TurnCompleted { turn, .. }
                    if turn.status != TurnStatus::Failed
                        && turns
                            .iter()
                            .any(|t| t.is_none() || t.as_deref() == Some(turn.id.as_str())) =>
                {
                    return true;
                }
                _ => {}
            }
        }
        false
    }
}

/// Whether an item is the agent's own doing, which shows it took in the
/// message of its turn.
fn agent_output(kind: ItemKind) -> bool {
    !matches!(
        kind,
        ItemKind::UserMessage | ItemKind::System | ItemKind::Error
    )
}

/// Whether a worker's user message came from its orchestrator, not the user.
fn from_orchestrator(item: &Item) -> bool {
    item.data.get("from_orchestrator").is_some()
}

/// The message an orchestrator receives about workers that stopped.
pub fn report_message(reports: &[WorkerReport]) -> String {
    format!(
        "{}\n{}",
        crate::prompts::aura_header("Worker report"),
        describe_workers(reports)
    )
}

/// Workers as text for the orchestrator: status, what they wait on, last reply.
pub fn describe_workers(reports: &[WorkerReport]) -> String {
    let mut out = String::new();
    for r in reports {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!(
            "### {} (`{}`) · {} · {}\n",
            r.title,
            r.id,
            agent_line(&r.agent, r.model.as_deref(), r.effort.as_deref()),
            status_name(r.status)
        ));
        match &r.branch {
            Some(b) => out.push_str(&format!("In {} on branch `{b}`\n", r.cwd)),
            None => out.push_str(&format!("In {}\n", r.cwd)),
        }
        for w in &r.waiting_on_user {
            out.push_str(&format!("Waiting on the user: {w}\n"));
        }
        if let Some(e) = &r.last_error {
            out.push_str(&format!("Error: {e}\n"));
        }
        match &r.last_reply {
            Some(reply) => out.push_str(&format!("Last reply:\n{reply}\n")),
            None => out.push_str("No reply yet.\n"),
        }
    }
    out
}

/// Projects as text for the orchestrator.
pub fn describe_projects(projects: &[Project]) -> String {
    let mut out = String::new();
    for p in projects {
        out.push_str(&format!(
            "- `{}`{}{}{}\n",
            p.path,
            if p.repo { " (git repository)" } else { "" },
            match p.sessions {
                0 => String::new(),
                1 => " · 1 session".into(),
                n => format!(" · {n} sessions"),
            },
            if p.groups.is_empty() {
                String::new()
            } else {
                format!(" · group {}", p.groups.join(", "))
            },
        ));
    }
    out
}

/// An agent as tools and scheduled tasks name it (`claude`, `codex`, an ACP
/// agent's id or `acp:<id>`): its provider, and the ACP agent if it is one.
pub fn parse_agent(agent: &str) -> Result<(ProviderKind, Option<String>)> {
    let a = agent.trim();
    match a.to_lowercase().as_str() {
        "" => bail!("name the agent: `claude`, `codex`, or an ACP agent id from list_agents"),
        "claude" | "claude-code" | "claude code" => Ok((ProviderKind::Claude, None)),
        "codex" => Ok((ProviderKind::Codex, None)),
        "terminal" => bail!("workers must be agents, not terminals"),
        _ => {
            let id = a.strip_prefix("acp:").unwrap_or(a).trim();
            if id.is_empty() {
                return Err(anyhow!("missing ACP agent id after `acp:`"));
            }
            Ok((ProviderKind::Acp, Some(id.to_string())))
        }
    }
}

fn resolve_dir(base: &str, dir: &str) -> String {
    let dir = match dir.strip_prefix("~/") {
        Some(rest) => dirs_home().join(rest),
        None => PathBuf::from(dir),
    };
    if dir.is_absolute() {
        dir
    } else {
        PathBuf::from(base).join(dir)
    }
    .to_string_lossy()
    .into_owned()
}

/// `p` with links and `..` resolved, also when only its parent exists yet.
fn canonical(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) => std::fs::canonicalize(parent)
            .map(|c| c.join(name))
            .unwrap_or_else(|_| p.to_path_buf()),
        _ => p.to_path_buf(),
    }
}

fn dirs_home() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// An agent with the model and effort it runs, `default` for those not set:
/// `codex · gpt-5 · low`.
pub fn agent_line(agent: &str, model: Option<&str>, effort: Option<&str>) -> String {
    format!(
        "{agent} · {} · {}",
        model.filter(|m| !m.is_empty()).unwrap_or("default"),
        effort.filter(|e| !e.is_empty()).unwrap_or("default")
    )
}

/// The agent a session runs, as `start_session` takes it: `claude`, `codex`
/// or an ACP agent id.
pub(super) fn agent_label(s: &Session) -> String {
    label(s)
}

fn label(s: &Session) -> String {
    match (s.provider, &s.agent) {
        (ProviderKind::Acp, Some(a)) => a.clone(),
        (p, _) => p.as_str().to_string(),
    }
}

fn short(id: &str) -> &str {
    &id[..id.len().min(8)]
}

fn status_name(s: SessionStatus) -> &'static str {
    match s {
        SessionStatus::Idle => "idle",
        SessionStatus::Running => "working",
        SessionStatus::WaitingApproval => "waiting for the user's approval",
        SessionStatus::WaitingInput => "waiting for the user's answer",
        SessionStatus::Error => "failed",
        SessionStatus::Exited => "exited",
    }
}

fn kind_name(k: ItemKind) -> &'static str {
    match k {
        ItemKind::ToolCall => "tool call",
        ItemKind::Plan => "plan",
        ItemKind::Subagent => "subagent",
        ItemKind::WebSearch => "web search",
        ItemKind::McpCall => "MCP call",
        _ => "step",
    }
}

/// The last `limit` bytes of `s`, cut at a character boundary.
pub(super) fn tail(s: &str, limit: usize) -> String {
    if s.len() <= limit {
        return s.to_string();
    }
    let mut start = s.len() - limit;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &s[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agents_parse_to_providers() {
        assert_eq!(parse_agent("Claude").unwrap(), (ProviderKind::Claude, None));
        assert_eq!(parse_agent("codex").unwrap(), (ProviderKind::Codex, None));
        assert_eq!(
            parse_agent("gemini").unwrap(),
            (ProviderKind::Acp, Some("gemini".into()))
        );
        assert_eq!(
            parse_agent("acp:goose").unwrap(),
            (ProviderKind::Acp, Some("goose".into()))
        );
        assert!(parse_agent("").is_err());
        assert!(parse_agent("terminal").is_err());
        assert!(parse_agent("acp:").is_err());
    }

    #[test]
    fn relative_directories_resolve_against_the_orchestrator() {
        assert_eq!(resolve_dir("/repo", "sub"), "/repo/sub");
        assert_eq!(resolve_dir("/repo", "/abs"), "/abs");
    }

    #[test]
    fn long_replies_keep_their_end() {
        let s = format!("{}END", "x".repeat(10));
        assert_eq!(tail(&s, 5), "…xxEND");
        assert_eq!(tail("short", 10), "short");
        assert_eq!(tail("ééé", 3), "…é");
    }
}
