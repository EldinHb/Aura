//! Work states: whose move it is for a session (target-flow-spec §1-3).
//!
//! The daemon stores facts on [`Session`] (`review`, `acceptance`,
//! `blocker`, `later`, `prs`, …) and derives `work_state` and `work_reason`
//! from them and the runtime. Viewing a session never changes it.

pub mod proof;

use crate::types::*;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Setting: days after which a `done` session is archived; 0 never.
pub const DONE_ARCHIVE_DAYS_KEY: &str = "work.done_archive_days";
/// [`DONE_ARCHIVE_DAYS_KEY`] when it is not set.
pub const DONE_ARCHIVE_DAYS_DEFAULT: u32 = 7;
/// Setting: commands that count as tests, a JSON array of strings. A
/// `command_exec` whose command starts with one of them (after `&&`, `;`
/// or `|` too) is a test run.
pub const TEST_PATTERNS_KEY: &str = "work.test_patterns";
/// [`TEST_PATTERNS_KEY`] when it is not set.
pub const TEST_PATTERNS_DEFAULT: &[&str] = &[
    "test",
    "pytest",
    "jest",
    "vitest",
    "cargo test",
    "cargo nextest",
    "go test",
    "dotnet test",
    "mvn test",
    "gradle test",
    "npm test",
    "npm run test",
    "pnpm test",
    "yarn test",
    "bun test",
    "deno test",
];
/// Boolean settings the desktop reads; the daemon validates them. Their
/// defaults: `notify.merged` false, `sidebar.jk_opens` false, the rest true.
pub const BOOL_KEYS: &[(&str, bool)] = &[
    ("notify.needs_you", true),
    ("notify.review", true),
    ("notify.failed", true),
    ("notify.merged", false),
    ("sidebar.jk_opens", false),
    // The Desk is the home view when it is not empty (target-flow-addendum §1).
    ("desk.home", true),
];
/// Setting: hours away after which the Handover screen shows; 0 never.
pub const HANDOVER_AFTER_HOURS_KEY: &str = "handover.after_hours";
pub const HANDOVER_AFTER_HOURS_DEFAULT: f64 = 3.0;
/// Setting: the sound for work that is ready for review. `"soft"` by default.
pub const SOUND_READY_KEY: &str = "sound.ready";
/// How long the work log keeps a change.
pub const WORK_LOG_DAYS: i64 = 30;

/// A work action that is not allowed now. `code` is stable; the RPC layer
/// sends it as the error's `data.code`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct WorkError {
    pub code: &'static str,
    pub message: String,
}

impl WorkError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Check a work setting before it is stored. Other keys pass.
pub fn validate_setting(key: &str, value: &str) -> anyhow::Result<()> {
    if key == DONE_ARCHIVE_DAYS_KEY {
        value.trim().parse::<u32>().map_err(|_| {
            anyhow::anyhow!("expected a whole number of days (0 = never) for {key}")
        })?;
    } else if key == TEST_PATTERNS_KEY {
        let list: Vec<String> = serde_json::from_str(value)
            .map_err(|_| anyhow::anyhow!("expected a JSON array of commands for {key}"))?;
        if list.iter().any(|p| p.trim().is_empty() || p.len() > 200) {
            anyhow::bail!("each command in {key} must be 1 to 200 characters");
        }
    } else if BOOL_KEYS.iter().any(|(k, _)| *k == key) && !matches!(value, "true" | "false") {
        anyhow::bail!("expected true or false for {key}");
    } else if key == SOUND_READY_KEY && (value.trim().is_empty() || value.len() > 100) {
        anyhow::bail!("expected a sound name for {key}");
    } else if key == HANDOVER_AFTER_HOURS_KEY
        && !value
            .trim()
            .parse::<f64>()
            .is_ok_and(|n| n.is_finite() && n >= 0.0)
    {
        anyhow::bail!("expected a number of hours (0 = never) for {key}");
    }
    proof::validate_setting(key, value)
}

/// The test commands from the setting's raw value; the default when unset
/// or unreadable.
pub fn test_patterns(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|r| serde_json::from_str::<Vec<String>>(r).ok())
        .unwrap_or_else(|| {
            TEST_PATTERNS_DEFAULT
                .iter()
                .map(|p| p.to_string())
                .collect()
        })
}

/// Shells whose `-c` script is read for the commands it runs.
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "ksh", "fish"];
/// Words before a program that only run it: `env`, `command`, …
const RUNNERS: &[&str] = &["env", "command", "exec", "time", "nohup"];

/// A shell command line split into simple commands (at unquoted `;`, `&`,
/// `|` and new lines), each as its words with quotes and escapes removed.
fn split_line(line: &str) -> Vec<Vec<String>> {
    let mut out = vec![];
    let mut words: Vec<String> = vec![];
    let mut word = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    let end_word = |words: &mut Vec<String>, word: &mut String, in_word: &mut bool| {
        if *in_word {
            words.push(std::mem::take(word));
            *in_word = false;
        }
    };
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some('\''), '\'') | (Some('"'), '"') => quote = None,
            (Some('"'), '\\') => {
                if let Some(n) = chars.next() {
                    word.push(n);
                }
            }
            (Some(_), c) => word.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                in_word = true;
            }
            (None, '\\') => {
                if let Some(n) = chars.next() {
                    word.push(n);
                    in_word = true;
                }
            }
            // `2>&1`, `>&2`, `&>log`: a redirection, not a separator.
            (None, '&') if word.ends_with(['>', '<']) || chars.peek() == Some(&'>') => {
                word.push('&');
                in_word = true;
            }
            (None, ';' | '&' | '|' | '\n') => {
                end_word(&mut words, &mut word, &mut in_word);
                if !words.is_empty() {
                    out.push(std::mem::take(&mut words));
                }
            }
            (None, c) if c.is_whitespace() => end_word(&mut words, &mut word, &mut in_word),
            (None, c) => {
                word.push(c);
                in_word = true;
            }
        }
    }
    end_word(&mut words, &mut word, &mut in_word);
    if !words.is_empty() {
        out.push(words);
    }
    out
}

/// The simple commands a command line runs: shell wrappers (`bash -lc
/// '…'`, `/bin/sh -c "…"`) are replaced by the commands of their script,
/// leading `VAR=value` assignments and runners (`env`, `command`, …) are
/// dropped, and the program is named without its directory.
fn simple_commands(command: &str) -> Vec<Vec<String>> {
    fn expand(line: &str, depth: u32, out: &mut Vec<Vec<String>>) {
        for words in split_line(line) {
            let mut words: Vec<String> = words
                .into_iter()
                .skip_while(|w| {
                    (w.contains('=') && !w.starts_with('-') && !w.starts_with('='))
                        || RUNNERS.contains(&w.rsplit('/').next().unwrap_or(w))
                })
                .collect();
            let Some(first) = words.first_mut() else {
                continue;
            };
            if let Some(base) = first.rsplit('/').next().map(str::to_string) {
                *first = base;
            }
            if depth < 4 && SHELLS.contains(&words[0].as_str()) {
                let script = words
                    .iter()
                    .position(|w| w.starts_with('-') && !w.starts_with("--") && w.contains('c'))
                    .and_then(|i| words.get(i + 1));
                if let Some(script) = script {
                    expand(&script.clone(), depth + 1, out);
                    continue;
                }
            }
            out.push(words);
        }
    }
    let mut out = vec![];
    expand(command, 0, &mut out);
    out
}

/// Whether one of `command`'s simple commands starts with the words of
/// `pattern`. The shell's own `test -f …` is not a test run.
fn runs(command: &str, pattern: &str) -> bool {
    let want: Vec<&str> = pattern.split_whitespace().collect();
    if want.is_empty() {
        return false;
    }
    simple_commands(command).iter().any(|words| {
        words.len() >= want.len()
            && words[..want.len()].iter().zip(&want).all(|(a, b)| a == b)
            && !(want == ["test"] && words.get(1).is_some_and(|w| w.starts_with('-')))
    })
}

/// Whether one of `command`'s simple commands is `program` (its words).
pub fn runs_command(command: &str, program: &str) -> bool {
    runs(command, program)
}

/// Whether `command` runs tests, by the patterns of `work.test_patterns`.
pub fn is_test_command(command: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| runs(command, p))
}

/// The test part of `command`: the first simple command that runs tests,
/// as its words, and whether the line runs other commands too (`;`, `&&`,
/// `||`, `|`), whose exit code is then not the test's.
pub fn test_part(command: &str, patterns: &[String]) -> Option<(String, bool)> {
    let commands = simple_commands(command);
    let test = commands.iter().find(|words| {
        let line = words.join(" ");
        patterns.iter().any(|p| runs(&line, p))
    })?;
    // Shown without its redirections (`2>&1`, `> log`).
    let mut shown: Vec<&str> = vec![];
    let mut skip = false;
    for w in test {
        if skip {
            skip = false;
            continue;
        }
        if matches!(w.as_str(), ">" | ">>" | "<" | "2>" | "2>>" | "&>") {
            skip = true;
            continue;
        }
        if w.contains(['>', '<']) {
            continue;
        }
        shown.push(w);
    }
    Some((shown.join(" "), commands.len() > 1))
}

/// Whether `command` changes something outside the working tree that the
/// user should see: a push, or a comment or review on a pull request.
pub fn is_outward_command(command: &str) -> bool {
    runs(command, "git push") || runs(command, "gh pr comment") || runs(command, "gh pr review")
}

/// At most `n` characters of `s`, with an ellipsis when cut.
pub fn clip(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    let mut out: String = s.chars().take(n.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// The first non-empty line of `s`, trimmed.
pub fn first_line(s: &str) -> String {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

/// The first paragraph of `s`: up to the first blank line.
pub fn first_paragraph(s: &str) -> String {
    let t = s.trim();
    let end = t.find("\n\n").unwrap_or(t.len());
    t[..end].trim().to_string()
}

// ------------------------------------------------------------- derivation

/// What a pull request asks of the user, if anything: rule 2's PR reasons.
pub fn pr_needs_you(pr: &PrFact) -> Option<WorkReason> {
    let pr_ = || pr.clone();
    match pr.state {
        PrState::Closed => Some(WorkReason::PrClosed { pr: pr_() }),
        PrState::Merged | PrState::Draft => None,
        PrState::Open => {
            if pr.review == ReviewState::ChangesRequested {
                Some(WorkReason::PrChangesRequested { pr: pr_() })
            } else if pr.checks == ChecksState::Failing {
                Some(WorkReason::PrChecksFailing { pr: pr_() })
            } else if pr.mergeable == Some(false) {
                Some(WorkReason::PrConflict { pr: pr_() })
            } else if !pr.merge_queued
                // Only when GitHub says it can be merged now: blocked,
                // behind or not yet worked out is not ready.
                && pr.mergeable == Some(true)
                && matches!(pr.checks, ChecksState::Passing | ChecksState::None)
                && matches!(pr.review, ReviewState::Approved | ReviewState::None)
            {
                Some(WorkReason::PrReadyToMerge { pr: pr_() })
            } else {
                None
            }
        }
    }
}

/// What a pull request waits on, when someone else's move: rule 5.
pub fn pr_waits(pr: &PrFact) -> Option<WorkReason> {
    if pr.state != PrState::Open && pr.state != PrState::Draft {
        return None;
    }
    let pr_ = || pr.clone();
    if pr.merge_queued {
        Some(WorkReason::MergeQueued { pr: pr_() })
    } else if pr.checks == ChecksState::Pending {
        Some(WorkReason::ChecksPending { pr: pr_() })
    } else if pr.review == ReviewState::Required {
        Some(WorkReason::ReviewersPending { pr: pr_() })
    } else if pr.state == PrState::Open && pr.mergeable.is_none() {
        // Open, not ready and nothing else to name (blocked by a rule,
        // behind its base, GitHub still working it out): someone else's move.
        Some(WorkReason::ReviewersPending { pr: pr_() })
    } else {
        None
    }
}

/// A pull request in a session's tree, and whether a turn runs on the
/// session that holds it.
#[derive(Debug, Clone)]
pub struct TreePr {
    pub pr: PrFact,
    pub busy: bool,
}

/// A direct worker as its leader sees it.
#[derive(Debug, Clone)]
pub struct WorkerView {
    pub id: SessionId,
    pub title: String,
    pub state: WorkState,
    pub reason: WorkReason,
    /// When it entered `state`.
    pub since: Option<DateTime<Utc>>,
}

/// Everything the derivation reads besides the session's own facts.
#[derive(Debug, Clone, Default)]
pub struct Inputs {
    /// The first approval or question waiting, as its reason.
    pub pending: Option<WorkReason>,
    /// A feature owner's open decision or checkpoint, as its reason.
    pub feature_ask: Option<WorkReason>,
    /// A turn runs, a message is on its way, or reports wait to go out.
    pub running: bool,
    /// The direct workers, not archived.
    pub workers: Vec<WorkerView>,
    /// The pull requests of the session and every worker under it.
    pub prs: Vec<TreePr>,
    /// Who the open approvals, questions and feature decisions are: their
    /// ids, to tell a new one from one already there.
    pub open_ids: Vec<String>,
}

/// Each fact that makes `s` need the user, by identity: an approval or a
/// question by id, the blocker as it is, a worker in one spell of needing
/// the user (by when it began), a pull request by URL and what it needs. A
/// parked session wakes when one appears that was not there (§2.3).
pub fn needs_keys(s: &Session, i: &Inputs) -> std::collections::BTreeSet<String> {
    let mut keys: std::collections::BTreeSet<String> =
        i.open_ids.iter().map(|id| format!("open:{id}")).collect();
    if let Some(b) = &s.blocker {
        keys.insert(format!(
            "blocker:{}",
            serde_json::to_string(b).unwrap_or_default()
        ));
    }
    for w in i.workers.iter().filter(|w| w.state == WorkState::NeedsYou) {
        keys.insert(format!(
            "worker:{}:{}",
            w.id,
            w.since.map(|t| t.timestamp_millis()).unwrap_or_default()
        ));
    }
    for p in i.prs.iter().filter(|p| !p.busy) {
        if let Some(r) = pr_needs_you(&p.pr) {
            keys.insert(format!("pr:{}:{}", p.pr.url.to_ascii_lowercase(), r.kind()));
        }
    }
    keys
}

/// The work state of `s`, rules 2 to 7 (target-flow-spec §1.3): everything
/// but Later, which [`with_later`] puts on top.
pub fn derive(s: &Session, i: &Inputs) -> (WorkState, WorkReason) {
    // 2: needs you, the most urgent reason first.
    if let Some(r) = &i.pending {
        return (WorkState::NeedsYou, r.clone());
    }
    if let Some(r) = &i.feature_ask {
        return (WorkState::NeedsYou, r.clone());
    }
    if let Some(b) = &s.blocker {
        return (WorkState::NeedsYou, blocker_reason(b));
    }
    let needy: Vec<&WorkerView> = i
        .workers
        .iter()
        .filter(|w| w.state == WorkState::NeedsYou)
        .collect();
    if let Some(first) = needy.first() {
        let worker_title = match &first.reason {
            WorkReason::WorkerNeedsYou { worker_title, .. } => worker_title.clone(),
            _ => first.title.clone(),
        };
        return (
            WorkState::NeedsYou,
            WorkReason::WorkerNeedsYou {
                worker_title,
                count: needy.len() as u32,
            },
        );
    }
    let accepted_closed = s.acceptance.is_some();
    if let Some(r) = i
        .prs
        .iter()
        .filter(|p| !p.busy)
        .filter(|p| !(accepted_closed && p.pr.state == PrState::Closed))
        .find_map(|p| pr_needs_you(&p.pr))
    {
        return (WorkState::NeedsYou, r);
    }
    // 3: working.
    let running = i
        .workers
        .iter()
        .filter(|w| w.state == WorkState::Working)
        .count() as u32;
    if i.running {
        return (WorkState::Working, WorkReason::Running);
    }
    if running > 0 {
        return (
            WorkState::Working,
            WorkReason::WorkersRunning { count: running },
        );
    }
    // 4: a result to review.
    if s.review.is_some() {
        let reason = if s.feature_owner {
            WorkReason::Delivered
        } else {
            WorkReason::ResultReady
        };
        return (WorkState::Review, reason);
    }
    if let Some(a) = &s.acceptance {
        // 5: accepted, someone else's move.
        if let Some(r) = i.prs.iter().find_map(|p| pr_waits(&p.pr)) {
            return (WorkState::Waiting, r);
        }
        // 6: done.
        let merged = i
            .prs
            .iter()
            .filter(|p| p.pr.state == PrState::Merged)
            .max_by_key(|p| p.pr.checked_at);
        let reason = match (merged, a.by) {
            (Some(p), _) => WorkReason::Merged { pr: p.pr.clone() },
            (None, AcceptedBy::Auto) => WorkReason::NothingToDo,
            (None, _) => WorkReason::Accepted,
        };
        return (WorkState::Done, reason);
    }
    // 7.
    (WorkState::Idle, WorkReason::None)
}

/// Rule 1: a parked session reads Later, whatever is under it.
pub fn with_later(s: &Session, under: (WorkState, WorkReason)) -> (WorkState, WorkReason) {
    match &s.later {
        Some(l) => (WorkState::Later, WorkReason::Later { until: l.until }),
        None => under,
    }
}

pub fn blocker_reason(b: &Blocker) -> WorkReason {
    match b {
        Blocker::Failed { message } => WorkReason::Failed {
            message: message.clone(),
        },
        Blocker::Crashed { message } => WorkReason::Crashed {
            message: message.clone(),
        },
        Blocker::UsageLimit {
            provider,
            resets_at,
        } => WorkReason::UsageLimit {
            provider: provider.clone(),
            resets_at: *resets_at,
        },
        Blocker::AgentStopped { stop_reason } => WorkReason::AgentStopped {
            stop_reason: stop_reason.clone(),
        },
        Blocker::StoppedOnRestart => WorkReason::StoppedOnRestart,
        Blocker::Envelope {
            measure, used, cap, ..
        } => WorkReason::EnvelopeReached {
            measure: *measure,
            used: *used,
            cap: *cap,
        },
    }
}

/// Which card a notification for `reason` opens.
pub fn card_for(reason: &WorkReason) -> WorkCard {
    match reason {
        WorkReason::Approval { .. }
        | WorkReason::Question { .. }
        | WorkReason::Decision { .. }
        | WorkReason::Checkpoint { .. } => WorkCard::Pending,
        WorkReason::Failed { .. }
        | WorkReason::Crashed { .. }
        | WorkReason::UsageLimit { .. }
        | WorkReason::AgentStopped { .. }
        | WorkReason::StoppedOnRestart
        | WorkReason::EnvelopeReached { .. } => WorkCard::Blocker,
        WorkReason::PrChangesRequested { .. }
        | WorkReason::PrChecksFailing { .. }
        | WorkReason::PrConflict { .. }
        | WorkReason::PrClosed { .. }
        | WorkReason::PrReadyToMerge { .. }
        | WorkReason::ChecksPending { .. }
        | WorkReason::ReviewersPending { .. }
        | WorkReason::MergeQueued { .. }
        | WorkReason::Merged { .. } => WorkCard::Pr,
        _ => WorkCard::Result,
    }
}

/// Whether a change from `(from, from_reason)` to `(to, reason)` is
/// announced as `WorkChanged`: a new state, a new reason kind within
/// `needs_you`, or a merge (once per pull request) within `done`.
pub fn announces(
    from: WorkState,
    from_reason: &WorkReason,
    to: WorkState,
    reason: &WorkReason,
) -> bool {
    if from != to {
        return true;
    }
    match (to, from_reason, reason) {
        (WorkState::NeedsYou, a, b) => a.kind() != b.kind(),
        (WorkState::Done, WorkReason::Merged { pr: a }, WorkReason::Merged { pr: b }) => {
            a.url != b.url
        }
        (WorkState::Done, _, WorkReason::Merged { .. }) => true,
        _ => false,
    }
}

/// Why a work state is being worked out again: it decides `notify`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    /// Something happened: an agent event, a mod's report, a feature change.
    Event,
    /// The user's own action (accept, later, bring back, dismiss…): they
    /// know, so no notification.
    User,
    /// A Later timer ran out.
    Timer,
    /// The daemon restored its sessions: nothing is announced as new.
    Restore,
}

/// Whether a change is shown as an OS notification (target-flow-spec §3.3).
pub fn notifies(cause: Cause, worker: bool, to: WorkState, reason: &WorkReason) -> bool {
    if worker || matches!(cause, Cause::User | Cause::Restore) {
        return false;
    }
    match to {
        WorkState::NeedsYou | WorkState::Review => true,
        WorkState::Done => matches!(reason, WorkReason::Merged { .. }),
        _ => false,
    }
}

/// One change kept in the work log, which feeds `work.recap`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkLogEntry {
    pub session_id: SessionId,
    pub leader_id: SessionId,
    pub at: DateTime<Utc>,
    pub from: WorkState,
    pub to: WorkState,
    pub reason: WorkReason,
}

/// The recap of `entries` (the log since `since`): leaders only, the latest
/// change per session, with the sessions' current titles; sessions that
/// are gone are left out.
pub fn recap(
    since: DateTime<Utc>,
    entries: Vec<WorkLogEntry>,
    title_of: impl Fn(&str) -> Option<String>,
) -> Recap {
    let mut latest: std::collections::BTreeMap<SessionId, WorkLogEntry> = Default::default();
    for e in entries
        .into_iter()
        .filter(|e| e.at >= since && e.session_id == e.leader_id)
    {
        match latest.get(&e.session_id) {
            Some(old) if old.at > e.at => {}
            _ => {
                latest.insert(e.session_id.clone(), e);
            }
        }
    }
    let mut out = Recap {
        since,
        needs_you: 0,
        review: 0,
        done: 0,
        merged: 0,
        failed: 0,
        entries: vec![],
        spend_usd: None,
        active_minutes: 0.0,
        running: vec![],
        airlock_staged: 0,
        envelopes_warned: vec![],
        spend_by_session: vec![],
    };
    for (id, e) in latest {
        let Some(title) = title_of(&id) else { continue };
        match e.to {
            WorkState::NeedsYou => out.needs_you += 1,
            WorkState::Review => out.review += 1,
            WorkState::Done => out.done += 1,
            _ => {}
        }
        match e.reason {
            WorkReason::Merged { .. } => out.merged += 1,
            WorkReason::Failed { .. } | WorkReason::Crashed { .. } => out.failed += 1,
            _ => {}
        }
        out.entries.push(RecapEntry {
            session_id: id,
            title,
            to: e.to,
            reason: e.reason,
            at: e.at,
        });
    }
    out.entries.sort_by_key(|e| std::cmp::Reverse(e.at));
    out
}

// ------------------------------------------------------------- turns

/// Who started a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    /// The user (for a worker: its orchestrator).
    User,
    /// Aura or a mod: a worker report, a note, an answer, a follow-up.
    Aura,
    /// A scheduled task's run.
    Scheduled,
}

/// The command of a `command_exec` item, as one line.
pub fn command_of(item: &Item) -> Option<String> {
    match item.data.get("command")? {
        serde_json::Value::String(c) => Some(c.clone()),
        // An argv: quoted, so a shell's `-c` script stays one word.
        serde_json::Value::Array(parts) => Some(
            parts
                .iter()
                .filter_map(|p| p.as_str())
                .map(shell_quote)
                .collect::<Vec<_>>()
                .join(" "),
        ),
        _ => None,
    }
}

/// `word` as one shell word.
fn shell_quote(word: &str) -> String {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c))
    {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// The exit code of a `command_exec` item, if it reported one.
pub fn exit_code_of(item: &Item) -> Option<i32> {
    item.data
        .get("exit_code")
        .and_then(|c| c.as_i64())
        .map(|c| c as i32)
}

/// Whether a completed item changed something the user should review: a
/// file, or a push or pull request comment that succeeded.
pub fn changes_something(item: &Item) -> bool {
    match item.kind {
        ItemKind::FileChange => item.status == ItemStatus::Completed,
        ItemKind::CommandExec => {
            exit_code_of(item) == Some(0)
                && command_of(item).is_some_and(|c| is_outward_command(&c))
        }
        _ => false,
    }
}

/// A GitHub pull request's identity: `owner/repo` (lower case) and number,
/// from a URL that is exactly `https://github.com/<owner>/<repo>/pull/<n>`
/// (a trailing `/`, `#…` or `?…` allowed). Anything else is none.
pub fn pr_identity(url: &str) -> Option<(String, u64)> {
    let rest = url.trim().strip_prefix("https://github.com/")?;
    let mut parts = rest.splitn(4, '/');
    let (owner, repo, pull, tail) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let ok = |p: &str| {
        !p.is_empty()
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    if !ok(owner) || !ok(repo) || pull != "pull" {
        return None;
    }
    let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
    let after = &tail[digits.len()..];
    if digits.is_empty() || !(after.is_empty() || after.starts_with(['/', '#', '?'])) {
        return None;
    }
    let number: u64 = digits.parse().ok().filter(|n| *n > 0)?;
    Some((format!("{owner}/{repo}").to_ascii_lowercase(), number))
}

/// The pull requests a `gh pr create` printed: each output line that is
/// only a PR URL.
pub fn created_prs(output: &str) -> Vec<(String, u64)> {
    output
        .lines()
        .filter_map(|l| pr_identity(l.trim()))
        .collect()
}

/// A merge Aura verified as a session's own (see the manager's `owns_pr`):
/// what cleaning up its worktree may rely on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VerifiedMerge {
    pub repo: String,
    pub number: u64,
    /// The PR's head commit when it merged.
    pub head_sha: Option<String>,
    /// The branch it merged into.
    pub base_ref: Option<String>,
}

/// What a folder's working tree had changed against HEAD at some moment,
/// by path: lines added and deleted, and the file's modification time.
pub type Baseline = std::collections::HashMap<String, (u32, u32, Option<std::time::SystemTime>)>;

/// What the working tree had at a turn's start: its changed files, and the
/// test-weakening marks of its diff (see `proof::weakening_marks`), so a
/// result counts only what the turn itself changed.
#[derive(Debug, Clone, Default)]
pub struct TurnBaseline {
    pub files: Baseline,
    pub weakening: std::collections::HashSet<String>,
}

/// Leave out of `stats` what was changed already at the `baseline`: a file
/// changed (or untracked) then and untouched since (same counts and time).
pub fn changed_since_baseline(
    stats: Vec<FileStat>,
    baseline: &Baseline,
    mtime: impl Fn(&str) -> Option<std::time::SystemTime>,
) -> Vec<FileStat> {
    stats
        .into_iter()
        .filter(|f| match baseline.get(&f.path) {
            Some((a, d, t)) => !(*a == f.added && *d == f.deleted && *t == mtime(&f.path)),
            None => true,
        })
        .collect()
}

/// The stop reasons with which an agent stopped without finishing.
pub const STOPPED_REASONS: &[&str] = &["max_tokens", "refusal", "max_turn_requests"];

/// The facts an agent event sets or clears on its session (§2.1), except
/// what needs more than the event: a turn end that qualifies for review,
/// and a usage limit (see the manager). `requested`: the user (or Aura)
/// stopped the process, so its exit is no failure.
pub fn event_facts(
    s: &mut Session,
    ev: &crate::event::Event,
    origin: Option<Origin>,
    requested: bool,
) {
    use crate::event::Event;
    match ev {
        Event::TurnStarted { .. } => match origin.unwrap_or(Origin::User) {
            Origin::User => {
                if s.review.is_some() || s.acceptance.is_some() {
                    s.iteration += 1;
                }
                s.review = None;
                s.acceptance = None;
                s.blocker = None;
                s.done_at = None;
                // The user works on it again: it is no longer parked.
                s.later = None;
            }
            Origin::Aura | Origin::Scheduled => s.blocker = None,
        },
        Event::TurnCompleted { turn, .. } => match turn.status {
            // The usage limit that ended this turn says more than its failure
            // (a turn's start clears blockers, so one set now is this turn's).
            TurnStatus::Failed if matches!(s.blocker, Some(Blocker::UsageLimit { .. })) => {}
            TurnStatus::Failed => {
                let message = turn
                    .error
                    .as_deref()
                    .map(first_line)
                    .filter(|m| !m.is_empty())
                    .unwrap_or_else(|| "the turn failed".into());
                s.blocker = Some(Blocker::Failed {
                    message: clip(&message, 300),
                });
            }
            TurnStatus::Completed => {
                if let Some(r) = turn
                    .stop_reason
                    .as_deref()
                    .filter(|r| STOPPED_REASONS.contains(r))
                {
                    s.blocker = Some(Blocker::AgentStopped {
                        stop_reason: r.to_string(),
                    });
                }
            }
            _ => {}
        },
        Event::ProcessExited {
            exit_code, message, ..
        } if !requested => match s.mode {
            // A terminal never has a result to review; a command that
            // failed needs the user.
            SessionMode::Terminal => {
                if let Some(code) = exit_code.filter(|c| *c != 0) {
                    s.blocker = Some(Blocker::Failed {
                        message: format!("exit {code}"),
                    });
                }
            }
            SessionMode::Structured => {
                if let Some(m) = message {
                    s.blocker = Some(Blocker::Crashed {
                        message: clip(&first_line(m), 300),
                    });
                }
            }
        },
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_matched_inside_shell_wrappers_and_quotes() {
        let patterns = test_patterns(None);
        for test in [
            "cargo test -p x",
            "bash -lc 'cd crates && cargo test'",
            "/bin/sh -c \"RUST_LOG=1 cargo   test\"",
            "zsh -lc \"env CI=1 pnpm test\"",
            "/usr/bin/env pytest -q",
        ] {
            assert!(is_test_command(test, &patterns), "{test}");
        }
        for not in [
            "test -f Cargo.toml",
            "echo 'cargo test'",
            "grep -r \"go test\" .",
        ] {
            assert!(!is_test_command(not, &patterns), "{not}");
        }
        assert!(is_outward_command(
            "bash -lc 'git add -A && git push -u origin x'"
        ));
        assert!(!is_outward_command("echo git push"));
        let argv = Item::new("s", None, ItemKind::CommandExec).with_data(
            serde_json::json!({"command": ["/bin/zsh", "-lc", "gh pr comment 7 --body 'ok'"]}),
        );
        assert!(is_outward_command(&command_of(&argv).unwrap()));
    }

    #[test]
    fn pr_identities_are_exact() {
        assert_eq!(
            pr_identity("https://github.com/Acme/API/pull/7"),
            Some(("acme/api".into(), 7))
        );
        assert_eq!(
            pr_identity("https://github.com/acme/api/pull/7/files").map(|p| p.1),
            Some(7)
        );
        for not in [
            "https://github.com/acme/api/pull/77x",
            "https://github.com/acme/api/issues/7",
            "see https://github.com/acme/api/pull/7",
            "https://github.com.evil/acme/api/pull/7",
        ] {
            assert_eq!(pr_identity(not), None, "{not}");
        }
        assert_eq!(
            created_prs("Creating pull request\nhttps://github.com/acme/api/pull/77\n"),
            vec![("acme/api".into(), 77)]
        );
    }
}
