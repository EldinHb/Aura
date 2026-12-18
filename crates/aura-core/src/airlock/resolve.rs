//! From an agent's command to the exact payload Aura shows and runs
//! (target-flow-addendum §3.3). Resolved again on confirm: a different
//! fingerprint means the action changed since it was staged.

use super::git;
use super::parse::{self, Flags, ValueFlag};
use super::{AirlockKind, AirlockPayload, AirlockWarning, CommitLine, PushRef};
use crate::types::{ChecksState, DiffTotals, PrFact, PrState};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// The all-zeros sha of a deleted ref.
pub const ZERO_SHA: &str = "0000000000000000000000000000000000000000";
/// Commits listed per pushed ref.
const MAX_COMMITS: usize = 50;

/// What staging resolved.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub kind: AirlockKind,
    pub payload: AirlockPayload,
    pub summary: String,
    pub warnings: Vec<AirlockWarning>,
    /// What Aura runs on confirm: the payload, spelled out (no `--fill`, no
    /// `--body-file`, pushes by sha with a lease on the remote's sha).
    pub run: Vec<String>,
    /// Files the action carries (a push's changed files), for warnings.
    pub paths: Vec<String>,
    /// For a push: the remote refs it updates (`refs/heads/x`).
    pub push_refs: Vec<String>,
    pub fingerprint: String,
}

/// What resolving may look at besides the repository.
#[derive(Debug, Clone, Default)]
pub struct ResolveContext {
    /// The session's pull requests, for a merge's checks.
    pub prs: Vec<PrFact>,
}

/// Resolve a gated command run in `cwd`.
pub async fn resolve(argv: &[String], cwd: &Path, ctx: &ResolveContext) -> Result<Resolved> {
    let kind = parse::gated(argv).context("not a gated command")?;
    let mut r = match kind {
        AirlockKind::Push => push(argv, cwd).await?,
        AirlockKind::PrCreate => pr_create(argv, cwd).await?,
        _ => gh_other(kind, argv, cwd, ctx).await?,
    };
    r.fingerprint = fingerprint(&r.payload, &r.run, cwd);
    Ok(r)
}

/// A GitHub MCP tool call: Aura cannot run it, only let it through once.
pub fn mcp(server: &str, tool: &str, arguments: &Value) -> Resolved {
    let payload = AirlockPayload::McpWrite {
        server: server.into(),
        tool: tool.into(),
        arguments: arguments.clone(),
    };
    let fingerprint = fingerprint(&payload, &[], Path::new(""));
    Resolved {
        kind: AirlockKind::McpWrite,
        summary: format!("{server}: {}", tool.replace('_', " ")),
        payload,
        warnings: vec![],
        run: vec![],
        paths: vec![],
        push_refs: vec![],
        fingerprint,
    }
}

/// sha256 of the canonical payload, the command run and the folder.
pub fn fingerprint(payload: &AirlockPayload, run: &[String], cwd: &Path) -> String {
    let canonical = json!({"payload": payload, "run": run, "cwd": cwd.to_string_lossy()});
    let digest = Sha256::digest(canonical.to_string().as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

// --------------------------------------------------------------------- push

const PUSH_VALUE_FLAGS: &[ValueFlag] = &[
    ("push-option", Some('o')),
    ("repo", None),
    ("receive-pack", None),
    ("exec", None),
];

async fn push(argv: &[String], cwd: &Path) -> Result<Resolved> {
    let (i, _) = parse::git_subcommand(argv).context("no git subcommand")?;
    let dir = git_dir_of(argv, i, cwd);
    let f = Flags::parse(&argv[i + 1..], PUSH_VALUE_FLAGS);
    let force_all = f.flag("force", Some('f'))
        || f.bools.iter().any(|b| b == "force-with-lease")
        || f.has("force-with-lease")
        || f.flag("mirror", None);
    let delete = f.flag("delete", Some('d'));
    if f.flag("dry-run", Some('n')) {
        bail!("a dry run changes nothing");
    }
    let branch = git::opt(&dir, &["symbolic-ref", "-q", "--short", "HEAD"]).await;
    let mut pos = f.positional.iter();
    let remote = match f
        .one("repo")
        .map(String::from)
        .or_else(|| pos.next().cloned())
    {
        Some(r) => r,
        None => default_remote(&dir, branch.as_deref()).await,
    };
    let is_url = remote.contains('/') || remote.contains(':');
    let remote_url = if is_url {
        remote.clone()
    } else {
        git::text(&dir, &["remote", "get-url", "--push", &remote])
            .await
            .with_context(|| format!("no remote {remote}"))?
    };
    // [+]src[:dst], as given, with defaults filled in.
    let mut specs: Vec<(bool, String, String)> = vec![];
    for spec in pos {
        let (plus, rest) = match spec.strip_prefix('+') {
            Some(r) => (true, r),
            None => (false, spec.as_str()),
        };
        if delete {
            specs.push((false, String::new(), qualify(rest, false)));
            continue;
        }
        let (src, dst) = match rest.split_once(':') {
            Some((s, d)) => (s.to_string(), d.to_string()),
            None => (rest.to_string(), String::new()),
        };
        specs.push((plus, src, dst));
    }
    if specs.is_empty() {
        if f.flag("all", None) || f.flag("branches", None) || f.flag("mirror", None) {
            for b in lines(
                &git::text(&dir, &["for-each-ref", "--format=%(refname)", "refs/heads"]).await?,
            ) {
                specs.push((false, b.clone(), b));
            }
        }
        if f.flag("tags", None) || f.flag("mirror", None) {
            for t in lines(
                &git::text(&dir, &["for-each-ref", "--format=%(refname)", "refs/tags"]).await?,
            ) {
                specs.push((false, t.clone(), t));
            }
        }
        if specs.is_empty() {
            let b = branch
                .clone()
                .context("nothing to push: HEAD is detached and no ref was named")?;
            let upstream = git::opt(&dir, &["config", &format!("branch.{b}.merge")]).await;
            specs.push((
                false,
                format!("refs/heads/{b}"),
                upstream.unwrap_or(format!("refs/heads/{b}")),
            ));
        }
    }
    let mut refs: Vec<PushRef> = vec![];
    let mut paths: Vec<String> = vec![];
    for (plus, src, dst) in specs {
        let (local_ref, new_sha, dst) = if src.is_empty() {
            (String::new(), ZERO_SHA.to_string(), qualify(&dst, false))
        } else {
            let sha = git::text(&dir, &["rev-parse", "--verify", "--quiet", &src])
                .await
                .with_context(|| format!("{src} is not a local ref or commit"))?;
            let full = git::opt(&dir, &["rev-parse", "--symbolic-full-name", &src]).await;
            let full = match full.as_deref() {
                Some("HEAD") | None if src == "HEAD" => {
                    branch.as_ref().map(|b| format!("refs/heads/{b}"))
                }
                Some(f) if f.starts_with("refs/") => Some(f.to_string()),
                _ => None,
            };
            let dst = if dst.is_empty() {
                full.clone()
                    .with_context(|| format!("name where {src} goes: {src}:<branch>"))?
            } else {
                qualify(
                    &dst,
                    full.as_deref().is_some_and(|f| f.starts_with("refs/tags/")),
                )
            };
            (full.unwrap_or(src.clone()), sha, dst)
        };
        refs.push(PushRef {
            local_ref,
            remote_ref: dst,
            old_sha: None,
            new_sha,
            force: plus || force_all,
            commits: vec![],
            diff: DiffTotals::default(),
        });
    }
    // The remote's side; unknown when it cannot be asked within 5 s.
    let mut ls_args = vec!["ls-remote", remote_url.as_str()];
    let dsts: Vec<String> = refs.iter().map(|r| r.remote_ref.clone()).collect();
    ls_args.extend(dsts.iter().map(String::as_str));
    let remote_known = match git::run(&dir, &ls_args, git::TIMEOUT).await {
        Ok(out) if out.ok() => {
            for line in out.stdout.lines() {
                if let Some((sha, name)) = line.split_once('\t') {
                    if let Some(r) = refs.iter_mut().find(|r| r.remote_ref == name) {
                        r.old_sha = Some(sha.to_string());
                    }
                }
            }
            true
        }
        _ => false,
    };
    for r in refs.iter_mut() {
        if r.new_sha == ZERO_SHA {
            continue;
        }
        let old_local = match &r.old_sha {
            Some(old) => git::run(
                &dir,
                &["cat-file", "-e", &format!("{old}^{{commit}}")],
                git::TIMEOUT,
            )
            .await
            .is_ok_and(|o| o.ok())
            .then(|| old.clone()),
            None => None,
        };
        let range: Vec<String> = match &old_local {
            Some(old) => vec![format!("{old}..{}", r.new_sha)],
            None if !is_url => vec![
                r.new_sha.clone(),
                "--not".into(),
                format!("--remotes={remote}"),
            ],
            None => vec![r.new_sha.clone()],
        };
        let mut log = vec![
            "log".to_string(),
            format!("-n{MAX_COMMITS}"),
            "--format=%H%x09%s".into(),
        ];
        log.extend(range);
        let log: Vec<&str> = log.iter().map(String::as_str).collect();
        r.commits = git::opt(&dir, &log)
            .await
            .map(|t| {
                lines(&t)
                    .into_iter()
                    .filter_map(|l| {
                        l.split_once('\t').map(|(sha, s)| CommitLine {
                            sha: sha.into(),
                            subject: s.into(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        // The diff of what the remote gains: from its sha, or from the
        // parent of the oldest commit it does not have.
        let base = match old_local {
            Some(old) => Some(old),
            None => match r.commits.last() {
                Some(oldest) => {
                    git::opt(
                        &dir,
                        &[
                            "rev-parse",
                            "--verify",
                            "--quiet",
                            &format!("{}^", oldest.sha),
                        ],
                    )
                    .await
                }
                None => None,
            },
        };
        if let Some(base) = base {
            if let Some(numstat) = git::opt(
                &dir,
                &["diff", "--numstat", "--no-renames", &base, &r.new_sha],
            )
            .await
            {
                for line in numstat.lines() {
                    let mut parts = line.splitn(3, '\t');
                    let (a, d, p) = (parts.next(), parts.next(), parts.next());
                    r.diff.files += 1;
                    r.diff.added += a.and_then(|a| a.parse::<u64>().ok()).unwrap_or(0);
                    r.diff.deleted += d.and_then(|d| d.parse::<u64>().ok()).unwrap_or(0);
                    if let Some(p) = p {
                        paths.push(p.to_string());
                    }
                }
            }
        }
    }
    let mut warnings = vec![];
    let overwrites = overwrites_remote(&dir, &refs).await;
    if refs.iter().any(|r| r.force) && (overwrites || !remote_known) {
        warnings.push(AirlockWarning::ForcePush);
    }
    if !remote_known {
        warnings.push(AirlockWarning::OldShaUnknown);
    }
    if let Some(default) = default_branch(&dir, if is_url { "origin" } else { &remote }).await {
        let default_ref = format!("refs/heads/{default}");
        if refs.iter().any(|r| r.remote_ref == default_ref) {
            warnings.push(AirlockWarning::DefaultBranch);
        }
    }
    // What runs: the shas resolved now, with a lease on the remote's sha
    // for a force or a delete, so nothing lands that the user did not see.
    let mut run: Vec<String> = vec!["git".into(), "push".into()];
    if f.flag("no-verify", None) {
        run.push("--no-verify".into());
    }
    if f.flag("set-upstream", Some('u')) {
        run.push("--set-upstream".into());
    }
    if f.flag("atomic", None) {
        run.push("--atomic".into());
    }
    for o in f.all("push-option") {
        run.push(format!("--push-option={o}"));
    }
    let mut specs_run = vec![];
    for r in &refs {
        let deleting = r.new_sha == ZERO_SHA;
        if (r.force || deleting) && remote_known {
            run.push(format!(
                "--force-with-lease={}:{}",
                r.remote_ref,
                r.old_sha.as_deref().unwrap_or("")
            ));
        }
        specs_run.push(match (deleting, r.force && !remote_known) {
            (true, _) => format!(":{}", r.remote_ref),
            (false, true) => format!("+{}:{}", r.new_sha, r.remote_ref),
            (false, false) => format!("{}:{}", r.new_sha, r.remote_ref),
        });
    }
    run.push(remote.clone());
    run.extend(specs_run);
    let short = |r: &str| {
        r.trim_start_matches("refs/heads/")
            .trim_start_matches("refs/tags/")
            .to_string()
    };
    let summary = match refs.as_slice() {
        [r] if r.new_sha == ZERO_SHA => format!("Delete {} on {remote}", short(&r.remote_ref)),
        [r] if r.force => format!("Force-push {} → {remote}", short(&r.remote_ref)),
        [r] => format!("Push {} → {remote}", short(&r.remote_ref)),
        refs => format!("Push {} refs → {remote}", refs.len()),
    };
    paths.sort();
    paths.dedup();
    Ok(Resolved {
        kind: AirlockKind::Push,
        push_refs: refs.iter().map(|r| r.remote_ref.clone()).collect(),
        payload: AirlockPayload::Push {
            remote,
            remote_url,
            refs,
        },
        summary,
        warnings,
        run,
        paths,
        fingerprint: String::new(),
    })
}

/// Whether a ref's remote sha is known here and not an ancestor of what is
/// pushed: the push overwrites remote commits.
async fn overwrites_remote(dir: &Path, refs: &[PushRef]) -> bool {
    for r in refs {
        let Some(old) = &r.old_sha else { continue };
        if r.new_sha == ZERO_SHA {
            return true;
        }
        match git::run(
            dir,
            &["merge-base", "--is-ancestor", old, &r.new_sha],
            git::TIMEOUT,
        )
        .await
        {
            Ok(out) if out.ok() => {}
            _ => return true,
        }
    }
    false
}

/// `git -C <dir> push`: the folder the push runs in.
fn git_dir_of(argv: &[String], sub: usize, cwd: &Path) -> PathBuf {
    let mut dir = cwd.to_path_buf();
    let mut i = 1;
    while i < sub {
        if argv[i] == "-C" {
            if let Some(d) = argv.get(i + 1) {
                dir = dir.join(d);
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    dir
}

/// `main` → `refs/heads/main` (`refs/tags/…` when the source is a tag).
fn qualify(name: &str, tag: bool) -> String {
    if name.starts_with("refs/") {
        name.to_string()
    } else if tag {
        format!("refs/tags/{name}")
    } else {
        format!("refs/heads/{name}")
    }
}

async fn default_remote(dir: &Path, branch: Option<&str>) -> String {
    if let Some(b) = branch {
        for key in [
            format!("branch.{b}.pushRemote"),
            "remote.pushDefault".into(),
            format!("branch.{b}.remote"),
        ] {
            if let Some(r) = git::opt(dir, &["config", &key]).await {
                return r;
            }
        }
    }
    "origin".into()
}

/// The repository's default branch, as the remote's HEAD says, else `main`
/// or `master` when one exists.
pub async fn default_branch(dir: &Path, remote: &str) -> Option<String> {
    if let Some(head) = git::opt(
        dir,
        &[
            "symbolic-ref",
            "--short",
            &format!("refs/remotes/{remote}/HEAD"),
        ],
    )
    .await
    {
        return Some(head.trim_start_matches(&format!("{remote}/")).to_string());
    }
    for b in ["main", "master"] {
        if git::opt(
            dir,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/heads/{b}"),
            ],
        )
        .await
        .is_some()
        {
            return Some(b.into());
        }
    }
    None
}

fn lines(s: &str) -> Vec<String> {
    s.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

// ---------------------------------------------------------------- pr create

async fn pr_create(argv: &[String], cwd: &Path) -> Result<Resolved> {
    let (_, rest) = parse::gh_split(argv);
    let f = Flags::parse(&rest, parse::GH_PR_CREATE_VALUE_FLAGS);
    let repo = match f.one("repo") {
        Some(r) => r.to_string(),
        None => origin_repo(cwd).await.unwrap_or_default(),
    };
    let branch = git::opt(cwd, &["symbolic-ref", "-q", "--short", "HEAD"]).await;
    let head = f
        .one("head")
        .map(String::from)
        .or(branch)
        .unwrap_or_default();
    let base = match f.one("base") {
        Some(b) => b.to_string(),
        None => default_branch(cwd, "origin")
            .await
            .unwrap_or_else(|| "main".into()),
    };
    let mut title = f.one("title").unwrap_or("").to_string();
    let mut body = match f.one("body-file") {
        Some("-") | None => f.one("body").unwrap_or("").to_string(),
        Some(file) => {
            std::fs::read_to_string(cwd.join(file)).with_context(|| format!("read {file}"))?
        }
    };
    let fill_first = f.flag("fill-first", None);
    let fill_verbose = f.flag("fill-verbose", None);
    if f.flag("fill", Some('f')) || fill_first || fill_verbose {
        // As gh does: one commit (or --fill-first) gives the title and body;
        // more give the branch name and a list of the commits.
        let base_ref = match git::opt(
            cwd,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/remotes/origin/{base}"),
            ],
        )
        .await
        {
            Some(_) => format!("origin/{base}"),
            None => base.clone(),
        };
        let log = git::opt(
            cwd,
            &[
                "log",
                "--reverse",
                "--format=%s%x00%b%x1e",
                &format!("{base_ref}..{head}"),
            ],
        )
        .await
        .unwrap_or_default();
        let commits: Vec<(String, String)> = log
            .split('\x1e')
            .map(str::trim)
            .filter(|c| !c.is_empty())
            .map(|c| {
                let (s, b) = c.split_once('\0').unwrap_or((c, ""));
                (s.trim().to_string(), b.trim().to_string())
            })
            .collect();
        let (t, b) = match commits.as_slice() {
            [] => (head.replace(['-', '_'], " "), String::new()),
            [(s, b)] => (s.clone(), b.clone()),
            [(s, b), ..] if fill_first => (s.clone(), b.clone()),
            all => (
                head.replace(['-', '_'], " "),
                all.iter()
                    .map(|(s, b)| {
                        if fill_verbose && !b.is_empty() {
                            format!("- **{s}**\n\n{b}\n")
                        } else {
                            format!("- {s}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
        };
        if title.is_empty() {
            title = t;
        }
        if body.is_empty() {
            body = b;
        }
    }
    let draft = f.flag("draft", Some('d'));
    let reviewers = f.list("reviewer");
    let labels = f.list("label");
    let mut run: Vec<String> = [
        "gh", "pr", "create", "--title", &title, "--body", &body, "--base", &base, "--head", &head,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if draft {
        run.push("--draft".into());
    }
    for (flag, values) in [
        ("--reviewer", &reviewers),
        ("--label", &labels),
        ("--assignee", &f.list("assignee")),
    ] {
        for v in values {
            run.extend([flag.to_string(), v.clone()]);
        }
    }
    for flag in ["milestone", "project"] {
        for v in f.all(flag) {
            run.extend([format!("--{flag}"), v.to_string()]);
        }
    }
    if let Some(r) = f.one("repo") {
        run.extend(["--repo".into(), r.to_string()]);
    }
    Ok(Resolved {
        kind: AirlockKind::PrCreate,
        summary: format!("Create PR “{title}” ({head} → {base})"),
        payload: AirlockPayload::PrCreate {
            repo,
            base,
            head,
            title,
            body,
            draft,
            reviewers,
            labels,
        },
        warnings: vec![],
        run,
        paths: vec![],
        push_refs: vec![],
        fingerprint: String::new(),
    })
}

/// `owner/name` of the `origin` remote, when it is on a known host.
async fn origin_repo(cwd: &Path) -> Option<String> {
    let url = git::opt(cwd, &["remote", "get-url", "origin"]).await?;
    repo_of_url(&url)
}

/// `https://github.com/o/r.git`, `git@github.com:o/r` → `o/r`.
pub fn repo_of_url(url: &str) -> Option<String> {
    let path = if let Some((_, rest)) = url.split_once("://") {
        rest.split_once('/')?.1
    } else {
        url.split_once(':')?.1
    };
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = path.rsplitn(3, '/');
    let name = parts.next()?;
    let owner = parts.next()?;
    Some(format!("{owner}/{name}"))
}

// ------------------------------------------------------------- other gh writes

const GH_REVIEW_VALUE_FLAGS: &[ValueFlag] = &[
    ("body", Some('b')),
    ("body-file", Some('F')),
    ("repo", Some('R')),
];
const GH_MERGE_VALUE_FLAGS: &[ValueFlag] = &[
    ("body", Some('b')),
    ("body-file", Some('F')),
    ("subject", Some('t')),
    ("match-head-commit", None),
    ("author-email", Some('A')),
    ("repo", Some('R')),
];

async fn gh_other(
    kind: AirlockKind,
    argv: &[String],
    cwd: &Path,
    ctx: &ResolveContext,
) -> Result<Resolved> {
    let (words, rest) = parse::gh_split(argv);
    let table = match (
        words.first().map(String::as_str),
        words.get(1).map(String::as_str),
    ) {
        (Some("pr"), Some("review")) => GH_REVIEW_VALUE_FLAGS,
        (Some("pr"), Some("merge")) => GH_MERGE_VALUE_FLAGS,
        (Some("api"), _) => parse::GH_API_VALUE_FLAGS,
        _ => parse::GH_COMMON_VALUE_FLAGS,
    };
    let f = Flags::parse(&rest, table);
    let repo = match f.one("repo") {
        Some(r) => r.to_string(),
        None => origin_repo(cwd).await.unwrap_or_default(),
    };
    let number = f.positional.first().and_then(|p| number_of(p)).unwrap_or(0);
    // A body from a file is read now and run inline, so what runs is what was seen.
    let mut run = argv.to_vec();
    let mut body = f.one("body").map(String::from);
    if kind != AirlockKind::ApiWrite {
        if let Some(file) = f.one("body-file").filter(|f| *f != "-") {
            let text =
                std::fs::read_to_string(cwd.join(file)).with_context(|| format!("read {file}"))?;
            run = inline_body_file(&run, &text);
            body = Some(text);
        }
    }
    let words_text = format!("gh {}", words.join(" "));
    let mut warnings = vec![];
    let (payload, summary) = match kind {
        AirlockKind::PrMerge => {
            let method = if f.flag("squash", Some('s')) {
                "squash"
            } else if f.flag("rebase", Some('r')) {
                "rebase"
            } else if f.flag("merge", Some('m')) {
                "merge"
            } else {
                ""
            };
            let pr = ctx
                .prs
                .iter()
                .find(|p| {
                    (number == 0 || p.number == number)
                        && matches!(p.state, PrState::Open | PrState::Draft)
                })
                .cloned();
            if pr
                .as_ref()
                .is_some_and(|p| p.checks == ChecksState::Failing)
            {
                warnings.push(AirlockWarning::FailingChecks);
            }
            let n = if number == 0 {
                pr.as_ref().map(|p| p.number).unwrap_or(0)
            } else {
                number
            };
            (
                AirlockPayload::PrMerge {
                    repo,
                    number: n,
                    method: method.into(),
                    delete_branch: f.flag("delete-branch", Some('d')),
                    pr,
                },
                format!(
                    "Merge PR #{n}{}",
                    if method.is_empty() {
                        String::new()
                    } else {
                        format!(" ({method})")
                    }
                ),
            )
        }
        AirlockKind::Comment => {
            let target = if words.first().map(String::as_str) == Some("issue") {
                "issue"
            } else {
                "pr"
            };
            let review_event = (words.get(1).map(String::as_str) == Some("review")).then(|| {
                if f.flag("approve", Some('a')) {
                    "approve"
                } else if f.flag("request-changes", Some('r')) {
                    "request_changes"
                } else {
                    "comment"
                }
                .to_string()
            });
            let summary = match &review_event {
                Some(e) => format!("Review PR #{number}: {}", e.replace('_', " ")),
                None => format!("Comment on {target} #{number}"),
            };
            (
                AirlockPayload::Comment {
                    repo,
                    target: target.into(),
                    number,
                    body: body.unwrap_or_default(),
                    path: None,
                    line: None,
                    review_event,
                },
                summary,
            )
        }
        AirlockKind::PrEdit => {
            let mut changes = serde_json::Map::new();
            changes.insert("action".into(), json!(words.get(1)));
            for (k, v) in &f.values {
                if k != "repo" && k != "body-file" {
                    changes.insert(k.clone(), json!(v));
                }
            }
            if let Some(b) = &body {
                changes.insert("body".into(), json!([b]));
            }
            for b in &f.bools {
                changes.insert(b.clone(), json!(true));
            }
            (
                AirlockPayload::PrEdit {
                    repo,
                    number,
                    changes: Value::Object(changes),
                },
                format!(
                    "{} PR #{number}",
                    capitalize(words.get(1).map(String::as_str).unwrap_or("edit"))
                ),
            )
        }
        AirlockKind::ApiWrite => {
            let endpoint = f.positional.first().cloned().unwrap_or_default();
            let method = f
                .one("method")
                .map(|m| m.to_ascii_uppercase())
                .unwrap_or_else(|| "POST".into());
            let mut fields = serde_json::Map::new();
            for v in f.all("field").chain(f.all("raw-field")) {
                let (k, val) = v.split_once('=').unwrap_or((v, ""));
                fields.insert(k.into(), json!(val));
            }
            if let Some(file) = f.one("input").filter(|f| *f != "-") {
                let text = std::fs::read_to_string(cwd.join(file))
                    .with_context(|| format!("read {file}"))?;
                let input = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
                fields.insert("@input".into(), input);
            }
            (
                AirlockPayload::ApiWrite {
                    method: method.clone(),
                    endpoint: endpoint.clone(),
                    fields: Value::Object(fields),
                },
                format!("GitHub API {method} {endpoint}"),
            )
        }
        _ => {
            let mut fields = serde_json::Map::new();
            for (k, v) in &f.values {
                fields.insert(k.clone(), json!(v));
            }
            if let Some(b) = &body {
                fields.insert("body".into(), json!(b));
            }
            if !f.positional.is_empty() {
                fields.insert("args".into(), json!(f.positional));
            }
            for b in &f.bools {
                fields.insert(b.clone(), json!(true));
            }
            (
                AirlockPayload::IssueWrite {
                    argv_summary: words_text.clone(),
                    fields: Value::Object(fields),
                },
                capitalize(words_text.trim_start_matches("gh ")),
            )
        }
    };
    Ok(Resolved {
        kind,
        payload,
        summary,
        warnings,
        run,
        paths: vec![],
        push_refs: vec![],
        fingerprint: String::new(),
    })
}

/// `--body-file x` / `-F x` / `--body-file=x` → `--body <text>`.
fn inline_body_file(argv: &[String], text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--body-file" || a == "-F" {
            out.extend(["--body".to_string(), text.to_string()]);
            i += 2;
            continue;
        }
        if a.starts_with("--body-file=") || (a.starts_with("-F") && a.len() > 2) {
            out.extend(["--body".to_string(), text.to_string()]);
            i += 1;
            continue;
        }
        out.push(a.clone());
        i += 1;
    }
    out
}

/// `12`, `#12`, `https://github.com/o/r/pull/12` → 12.
fn number_of(s: &str) -> Option<u64> {
    let s = s.trim_start_matches('#');
    s.parse()
        .ok()
        .or_else(|| s.rsplit('/').next()?.parse().ok())
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// Whether `path` matches the glob `pattern` (`**`, `*`, `?`), as in
/// `proof.sensitive_patterns`.
pub fn glob_match(pattern: &str, path: &str) -> bool {
    let mut re = String::from("^");
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' if chars.peek() == Some(&'*') => {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    re.push_str("(?:.*/)?");
                } else {
                    re.push_str(".*");
                }
            }
            '*' => re.push_str("[^/]*"),
            '?' => re.push_str("[^/]"),
            c => re.push_str(&regex::escape(&c.to_string())),
        }
    }
    re.push('$');
    regex::Regex::new(&re).is_ok_and(|r| r.is_match(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs_and_urls() {
        assert!(glob_match("**/auth/**", "src/auth/login.ts"));
        assert!(glob_match("**/auth/**", "auth/x"));
        assert!(glob_match(
            ".github/workflows/**",
            ".github/workflows/ci.yml"
        ));
        assert!(glob_match("**/*secret*", "config/my_secret.json"));
        assert!(!glob_match("infra/**", "src/infra.rs"));
        assert_eq!(
            repo_of_url("https://github.com/acme/api.git").as_deref(),
            Some("acme/api")
        );
        assert_eq!(
            repo_of_url("git@github.com:acme/api").as_deref(),
            Some("acme/api")
        );
    }

    #[test]
    fn body_files_run_inline() {
        let argv: Vec<String> = ["gh", "pr", "comment", "3", "-F", "c.md"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            inline_body_file(&argv, "hi"),
            ["gh", "pr", "comment", "3", "--body", "hi"]
        );
    }
}
