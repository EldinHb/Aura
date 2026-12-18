//! Work states: whose move it is for a session (target-flow-spec §1-3).
//!
//! The daemon stores facts on [`Session`] (`review`, `acceptance`,
//! `blocker`, `later`, `prs`, …) and derives `work_state` and `work_reason`
//! from them and the runtime. Viewing a session never changes it.

pub mod proof;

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
    "npm run test",
    "pnpm test",
    "yarn test",
    "bun test",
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
        value
            .trim()
            .parse::<u32>()
            .map_err(|_| anyhow::anyhow!("expected a whole number of days (0 = never) for {key}"))?;
    } else if key == TEST_PATTERNS_KEY {
        let list: Vec<String> = serde_json::from_str(value)
            .map_err(|_| anyhow::anyhow!("expected a JSON array of commands for {key}"))?;
        if list.iter().any(|p| p.trim().is_empty() || p.len() > 200) {
            anyhow::bail!("each command in {key} must be 1 to 200 characters");
        }
    } else if BOOL_KEYS.iter().any(|(k, _)| *k == key) && !matches!(value, "true" | "false") {
        anyhow::bail!("expected true or false for {key}");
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
