//! Proof v1: the criteria, evidence and gaps on a Result card
//! (target-flow-addendum §2). Built by the work-states track; the settings
//! and their defaults are part of the shared contract.

/// Setting: globs of paths a change to which is a `sensitive_path` gap (and
/// an Airlock warning), a JSON array. A repository may add its own in
/// `.aura/sensitive`, one glob per line.
pub const SENSITIVE_PATTERNS_KEY: &str = "proof.sensitive_patterns";
/// [`SENSITIVE_PATTERNS_KEY`] when it is not set.
pub const SENSITIVE_PATTERNS_DEFAULT: &[&str] = &[
    "**/auth/**",
    "**/*secret*",
    "**/*credential*",
    "**/.env*",
    "**/migrations/**",
    ".github/workflows/**",
    "**/Dockerfile*",
    "**/*.tf",
    "infra/**",
    "**/payment*/**",
    "**/security/**",
];
/// The per-repository file of extra sensitive globs.
pub const SENSITIVE_FILE: &str = ".aura/sensitive";
/// Setting: added + deleted lines above which a change is `large_change`.
pub const LARGE_CHANGE_LINES_KEY: &str = "proof.large_change_lines";
pub const LARGE_CHANGE_LINES_DEFAULT: u64 = 800;
/// Setting: new sessions review their results with a critic. Default false.
pub const CRITIC_DEFAULT_KEY: &str = "proof.critic_default";
/// Setting: the critic's model when the session names none.
pub const CRITIC_MODEL_KEY: &str = "proof.critic_model";

/// Check a Proof setting before it is stored. Other keys pass.
pub fn validate_setting(key: &str, value: &str) -> anyhow::Result<()> {
    match key {
        SENSITIVE_PATTERNS_KEY => {
            let list: Vec<String> = serde_json::from_str(value)
                .map_err(|_| anyhow::anyhow!("expected a JSON array of globs for {key}"))?;
            if list.iter().any(|p| p.trim().is_empty() || p.len() > 200) {
                anyhow::bail!("each glob in {key} must be 1 to 200 characters");
            }
        }
        LARGE_CHANGE_LINES_KEY => {
            if !value.trim().parse::<u64>().is_ok_and(|n| n > 0) {
                anyhow::bail!("expected a positive whole number of lines for {key}");
            }
        }
        CRITIC_DEFAULT_KEY if !matches!(value, "true" | "false") => {
            anyhow::bail!("expected true or false for {key}")
        }
        _ => {}
    }
    Ok(())
}
