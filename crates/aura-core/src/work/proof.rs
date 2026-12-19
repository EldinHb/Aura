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

use crate::types::*;

/// Gap kinds that make Accept ask first (`force`): failing or weakened
/// tests, or a sensitive path touched.
pub const SERIOUS_GAPS: &[&str] = &["tests_failing", "tests_weakened", "sensitive_path"];
/// The critic's diff, at most.
pub const CRITIC_DIFF_BYTES: usize = 60 * 1024;

// ---------------------------------------------------------------- criteria

/// The lines of `prompt` as list items: (indent, text) when the line is one.
fn list_item(line: &str) -> Option<(usize, String)> {
    let indent = line.len() - line.trim_start().len();
    let t = line.trim_start();
    let rest = if let Some(r) = t
        .strip_prefix("- ")
        .or_else(|| t.strip_prefix("* "))
        .or_else(|| t.strip_prefix("+ "))
    {
        r
    } else {
        let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
        let after = &t[digits..];
        if digits == 0 || !(after.starts_with(". ") || after.starts_with(") ")) {
            return None;
        }
        &after[2..]
    };
    // A task box counts as its text.
    let rest = rest
        .strip_prefix("[ ] ")
        .or_else(|| rest.strip_prefix("[x] "))
        .unwrap_or(rest)
        .trim();
    (!rest.is_empty()).then(|| (indent, rest.to_string()))
}

/// A heading or label naming a criteria section.
fn criteria_heading(line: &str) -> bool {
    let t = line.trim();
    let text = if let Some(h) = t.strip_prefix('#') {
        let h = h.trim_start_matches('#').trim();
        h.strip_suffix(':').unwrap_or(h).trim()
    } else if let Some(l) = t.strip_suffix(':') {
        l.trim()
    } else {
        return false;
    };
    let text = text
        .trim_matches(|c: char| c == '*' || c == '_')
        .trim()
        .to_ascii_lowercase();
    matches!(
        text.as_str(),
        "acceptance criteria" | "criteria" | "done when" | "requirements"
    )
}

/// Criteria from a session's first prompt (target-flow-addendum §2.1), the
/// first rule that finds any: a criteria section's list items; else the
/// top-level list items when there are 2 to 12; else up to 8 sentences
/// that say what must be so; else none.
pub fn extract_criteria(prompt: &str) -> Vec<String> {
    let lines: Vec<&str> = prompt.lines().collect();
    // 1. A section headed as criteria: its list items, to the next heading
    //    or the first non-list line after them.
    if let Some(at) = lines.iter().position(|l| criteria_heading(l)) {
        let mut out = vec![];
        for l in &lines[at + 1..] {
            if l.trim().is_empty() {
                if out.is_empty() {
                    continue;
                }
                continue;
            }
            if l.trim_start().starts_with('#') || criteria_heading(l) {
                break;
            }
            match list_item(l) {
                Some((_, text)) => out.push(text),
                None if out.is_empty() => continue,
                None => break,
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    // 2. The top-level list items, when there are 2 to 12.
    let top: Vec<String> = lines
        .iter()
        .filter_map(|l| {
            list_item(l)
                .filter(|(indent, _)| *indent == 0)
                .map(|(_, t)| t)
        })
        .collect();
    if (2..=12).contains(&top.len()) {
        return top;
    }
    // 3. Sentences that say what must be so.
    const WORDS: &[&str] = &[
        "must",
        "should",
        "make sure",
        "ensure",
        "add a test",
        "return",
        "don't",
        "do not",
    ];
    let mut out = vec![];
    for sentence in prompt
        .split(['.', '!', '?', '\n'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lower = sentence.to_ascii_lowercase();
        let says = WORDS.iter().any(|w| {
            lower.match_indices(w).any(|(i, _)| {
                let before = lower[..i].chars().last();
                let after = lower[i + w.len()..].chars().next();
                !before.is_some_and(|c| c.is_alphanumeric())
                    && !after.is_some_and(|c| c.is_alphanumeric())
            })
        });
        if says {
            out.push(sentence.to_string());
            if out.len() == 8 {
                break;
            }
        }
    }
    out
}

// ---------------------------------------------------------------- evidence

/// A test command as it is compared: whitespace collapsed, watch and colour
/// flags left out.
pub fn normalise_test(command: &str) -> String {
    command
        .split_whitespace()
        .filter(|w| {
            !matches!(
                *w,
                "--watch" | "--colour" | "--no-colour" | "--color" | "--no-color"
            ) && !w.starts_with("--color=")
                && !w.starts_with("--colour=")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Evidence lines from test runs in order (oldest first): earlier runs (the
/// previous iteration's result) and this result's. Commands that last ran
/// before this result only show when they never ran in it.
pub fn evidence(earlier: &[TestRun], now: &[TestRun]) -> Vec<Evidence> {
    let mut commands: Vec<String> = vec![];
    for t in now {
        let c = normalise_test(&t.command);
        if !commands.contains(&c) {
            commands.push(c);
        }
    }
    commands
        .into_iter()
        .filter_map(|c| {
            let runs: Vec<&TestRun> = earlier
                .iter()
                .chain(now)
                .filter(|t| normalise_test(&t.command) == c)
                .collect();
            let last = *runs.last()?;
            let failed_before = runs[..runs.len() - 1]
                .iter()
                .rev()
                .find(|t| t.exit_code.is_some_and(|e| e != 0));
            // Only an exit of 0 passes; no exit code is its own outcome.
            let (kind, before) = match last.exit_code {
                Some(0) => match failed_before {
                    Some(f) => (EvidenceKind::FailedThenPassed, Some(f.item_id.clone())),
                    None => (EvidenceKind::Passes, None),
                },
                Some(_) => (EvidenceKind::Fails, None),
                None => (EvidenceKind::Unknown, None),
            };
            Some(Evidence {
                kind,
                command: c,
                exit_code: last.exit_code,
                item_id: last.item_id.clone(),
                before_item_id: before,
            })
        })
        .collect()
}

// ---------------------------------------------------------------- gaps

/// Whether `path` matches the glob `pattern`: `**` any directories, `*` and
/// `?` within one name. A pattern without `/` may match anywhere.
pub fn glob_match(pattern: &str, path: &str) -> bool {
    fn go(p: &[u8], s: &[u8]) -> bool {
        match (p.first(), s.first()) {
            (None, None) => true,
            (Some(b'*'), _) if p.get(1) == Some(&b'*') => {
                let rest = p[2..].strip_prefix(b"/").unwrap_or(&p[2..]);
                // A trailing `**` takes everything below.
                rest.is_empty()
                    || (0..=s.len()).any(|i| (i == 0 || s[i - 1] == b'/') && go(rest, &s[i..]))
            }
            (Some(b'*'), _) => (0..=s.len())
                .take_while(|i| *i == 0 || s[i - 1] != b'/')
                .any(|i| go(&p[1..], &s[i..])),
            (Some(b'?'), Some(c)) if *c != b'/' => go(&p[1..], &s[1..]),
            (Some(a), Some(b)) if a == b => go(&p[1..], &s[1..]),
            _ => false,
        }
    }
    let path = path.trim_start_matches("./");
    let pattern = pattern.trim();
    if pattern.contains('/') {
        go(pattern.as_bytes(), path.as_bytes())
    } else {
        go(format!("**/{pattern}").as_bytes(), path.as_bytes())
    }
}

/// Whether `path` is a lockfile or a dependency manifest.
pub fn is_dependency_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    matches!(
        name,
        "package.json" | "pnpm-lock.yaml" | "Cargo.toml" | "go.mod" | "pyproject.toml"
    ) || name.ends_with(".lock")
        || name.ends_with(".csproj")
        || (name.starts_with("requirements") && name.ends_with(".txt"))
}

/// Whether `path` looks like a test file.
fn is_test_file(path: &str) -> bool {
    let p = path.to_ascii_lowercase();
    let name = p.rsplit('/').next().unwrap_or(&p);
    p.split('/')
        .any(|d| matches!(d, "test" | "tests" | "__tests__" | "spec"))
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.starts_with("test_")
        || name.ends_with("_test.go")
        || name.ends_with("_test.py")
        || name.ends_with("_spec.rb")
}

/// What turns tests off, as added in a diff.
const WEAKENING: &[&str] = &[
    ".skip(",
    ".only(",
    "xit(",
    "#[ignore]",
    "@Disabled",
    "t.Skip(",
];

/// Files whose tests a unified diff weakens: a line it adds that skips or
/// focuses tests, or a test file it deletes.
pub fn weakened_tests(diff: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut file = String::new();
    let mut deleting = false;
    for line in diff.lines() {
        if let Some(rest) = line.strip_prefix("diff --git a/") {
            file = rest.split(" b/").next().unwrap_or(rest).to_string();
            deleting = false;
        } else if line.starts_with("deleted file mode") {
            deleting = true;
            if is_test_file(&file) && !out.contains(&file) {
                out.push(file.clone());
            }
        } else if !deleting
            && line.starts_with('+')
            && !line.starts_with("+++")
            && WEAKENING.iter().any(|w| line.contains(w))
            && !out.contains(&file)
        {
            out.push(file.clone());
        }
    }
    out
}

/// Everything a result's gaps are worked out from.
#[derive(Debug, Clone, Default)]
pub struct GapInputs {
    /// This iteration's test runs.
    pub tests: Vec<TestRun>,
    pub evidence: Vec<Evidence>,
    /// The diff of the result, as far as it was read.
    pub diff: String,
    pub files: Vec<FileStat>,
    pub added: u64,
    pub deleted: u64,
    pub sensitive_patterns: Vec<String>,
    pub large_change_lines: u64,
    /// The worktree has uncommitted changes at turn end.
    pub dirty: bool,
    /// The session has a PR, or pushed before.
    pub published: bool,
    /// Commits ahead of the upstream, when a PR is open.
    pub unpushed_with_open_pr: Option<u32>,
    /// Commits behind the base, and the base's name.
    pub behind_base: Option<(u32, String)>,
    /// Criteria not checked, when there are criteria and the critic is off.
    pub criteria_unchecked: Option<u32>,
    /// The session this one overlaps with most, and in how many files.
    pub collision: Option<(SessionId, u32)>,
    pub airlock_pending: u32,
}

/// The gaps of a result (target-flow-addendum §2.3), in the table's order.
pub fn gaps(i: &GapInputs) -> Vec<Gap> {
    let mut out = vec![];
    if i.tests.is_empty() {
        out.push(Gap::NoTestsRan);
    }
    let failing = i
        .evidence
        .iter()
        .filter(|e| e.kind == EvidenceKind::Fails)
        .count() as u32;
    if failing > 0 {
        out.push(Gap::TestsFailing { count: failing });
    }
    let weakened = weakened_tests(&i.diff);
    if !weakened.is_empty() {
        out.push(Gap::TestsWeakened { files: weakened });
    }
    let sensitive: Vec<String> = i
        .files
        .iter()
        .filter(|f| i.sensitive_patterns.iter().any(|p| glob_match(p, &f.path)))
        .map(|f| f.path.clone())
        .collect();
    if !sensitive.is_empty() {
        out.push(Gap::SensitivePath { paths: sensitive });
    }
    let deps: Vec<String> = i
        .files
        .iter()
        .filter(|f| is_dependency_file(&f.path))
        .map(|f| f.path.clone())
        .collect();
    if !deps.is_empty() {
        out.push(Gap::DependencyChanged { files: deps });
    }
    if i.added + i.deleted > i.large_change_lines {
        out.push(Gap::LargeChange {
            added: i.added,
            deleted: i.deleted,
        });
    }
    if i.dirty && i.published {
        out.push(Gap::Uncommitted);
    }
    if let Some(n) = i.unpushed_with_open_pr.filter(|n| *n > 0) {
        out.push(Gap::NotPushed { commits: n });
    }
    if let Some((n, base)) = i.behind_base.clone().filter(|(n, _)| *n > 0) {
        out.push(Gap::BaseBehind { commits: n, base });
    }
    if let Some(n) = i.criteria_unchecked.filter(|n| *n > 0) {
        out.push(Gap::CriteriaUnchecked { count: n });
    }
    if let Some((with_session, files)) = i.collision.clone() {
        out.push(Gap::Collision {
            with_session,
            files,
        });
    }
    if i.airlock_pending > 0 {
        out.push(Gap::AirlockPending {
            count: i.airlock_pending,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn criteria_come_from_a_section_then_a_list_then_sentences() {
        let section = "Add rate limiting.\n\nSome context:\n- not this\n\n## Acceptance criteria\n- 429 after 100 requests\n- [ ] Retry-After header\n1. a test for it\n\n## Notes\n- not this either";
        assert_eq!(
            extract_criteria(section),
            vec![
                "429 after 100 requests",
                "Retry-After header",
                "a test for it"
            ]
        );
        let colon = "## Requirements:\n- one\n- two";
        assert_eq!(extract_criteria(colon), vec!["one", "two"]);
        let labelled = "Done when:\n* it builds\n* docs updated";
        assert_eq!(
            extract_criteria(labelled),
            vec!["it builds", "docs updated"]
        );
        let list = "Please:\n- rename foo\n- delete bar\n  - nested, not counted\n- update docs";
        assert_eq!(
            extract_criteria(list),
            vec!["rename foo", "delete bar", "update docs"]
        );
        let one = "- only one item";
        assert!(extract_criteria(one).is_empty());
        let prose = "Fix the login bug. It must not log the password! Make sure the session expires. The rest is musty.";
        assert_eq!(
            extract_criteria(prose),
            vec![
                "It must not log the password",
                "Make sure the session expires"
            ]
        );
        assert!(extract_criteria("Rename the button.").is_empty());
    }

    #[test]
    fn gaps_are_raised_from_tests_diff_files_and_state() {
        let run = |cmd: &str, exit: i32, id: &str| TestRun {
            command: cmd.into(),
            exit_code: Some(exit),
            item_id: id.into(),
        };
        // A test that failed in the previous result and passes now; one that fails.
        let earlier = [run("cargo  test --color=always", 101, "a")];
        let now = [run("cargo test", 0, "b"), run("pnpm test --watch", 1, "c")];
        let ev = evidence(&earlier, &now);
        assert_eq!(ev[0].kind, EvidenceKind::FailedThenPassed);
        assert_eq!(ev[0].before_item_id.as_deref(), Some("a"));
        assert_eq!(
            (ev[1].kind, ev[1].command.as_str()),
            (EvidenceKind::Fails, "pnpm test")
        );
        // No exit code after a failure is not "passes now".
        let unknown = TestRun {
            exit_code: None,
            ..run("cargo test", 0, "d")
        };
        assert_eq!(
            evidence(&earlier, &[unknown])[0].kind,
            EvidenceKind::Unknown
        );
        let stat = |p: &str| FileStat {
            path: p.into(),
            added: 1,
            deleted: 0,
        };
        let diff = "diff --git a/src/a.test.ts b/src/a.test.ts\n+  it.skip('x', () => {})\ndiff --git a/tests/old_test.py b/tests/old_test.py\ndeleted file mode 100644\n-def test_x(): pass\n";
        let all = GapInputs {
            tests: now.to_vec(),
            evidence: ev,
            diff: diff.into(),
            files: vec![
                stat("src/auth/login.rs"),
                stat("Cargo.lock"),
                stat("src/main.rs"),
            ],
            added: 700,
            deleted: 200,
            sensitive_patterns: SENSITIVE_PATTERNS_DEFAULT
                .iter()
                .map(|s| s.to_string())
                .collect(),
            large_change_lines: 800,
            dirty: true,
            published: true,
            unpushed_with_open_pr: Some(2),
            behind_base: Some((3, "origin/main".into())),
            criteria_unchecked: Some(1),
            collision: Some(("other".into(), 2)),
            airlock_pending: 1,
        };
        let kinds: Vec<&str> = gaps(&all).iter().map(|g| g.kind()).collect();
        assert_eq!(
            kinds,
            vec![
                "tests_failing",
                "tests_weakened",
                "sensitive_path",
                "dependency_changed",
                "large_change",
                "uncommitted",
                "not_pushed",
                "base_behind",
                "criteria_unchecked",
                "collision",
                "airlock_pending"
            ]
        );
        assert!(gaps(&all).contains(&Gap::TestsWeakened {
            files: vec!["src/a.test.ts".into(), "tests/old_test.py".into()]
        }));
        assert!(gaps(&all).contains(&Gap::SensitivePath {
            paths: vec!["src/auth/login.rs".into()]
        }));
        // Nothing ran, nothing risky: only that.
        let quiet = GapInputs {
            large_change_lines: 800,
            ..Default::default()
        };
        assert_eq!(gaps(&quiet), vec![Gap::NoTestsRan]);
        assert!(
            glob_match("**/.env*", ".env.local")
                && glob_match(".github/workflows/**", ".github/workflows/ci.yml")
        );
        assert!(!glob_match("infra/**", "src/infra.rs"));
    }
}
