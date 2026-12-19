//! From an agent's command to the exact payload Aura shows and runs
//! (target-flow-addendum §3.3), resolved again on confirm: a different
//! fingerprint means the action changed since it was staged.
//!
//! What runs is built from the resolved payload only ([`Exec`]): the
//! executable is a [`Tool`], never the command's own; a push goes to one
//! pinned URL from a shadow repository; a gh call names its repository, PR
//! number and (for a merge) head commit, with file inputs read once here.
//! Whatever cannot be pinned is refused.

use super::git::{self, Shadow, Tool};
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
/// The largest file a command may hand Aura (a body, an API input).
pub const MAX_FILE: u64 = 256 * 1024;
/// The largest command line Aura stages.
pub const MAX_ARGV: usize = 256 * 1024;
/// How long a gh lookup at staging may take.
const GH_LOOKUP: std::time::Duration = std::time::Duration::from_secs(10);

/// What Aura runs on confirm.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Exec {
    /// `git push` from a shadow of `repo`, to `url` only; once it
    /// succeeds, the `upstream` of each branch is set as `-u` would.
    Push {
        repo: PathBuf,
        url: String,
        args: Vec<String>,
        #[serde(default)]
        upstream: Vec<Upstream>,
    },
    /// The trusted gh with `args`, in an empty folder; `input` is the
    /// `--input` body, written to a file of Aura's.
    Gh {
        args: Vec<String>,
        input: Option<String>,
    },
    /// A GitHub MCP tool call Aura lets through once.
    Allow,
    /// A command Aura does not run (an unmodelled gh command, an alias, an
    /// extension): the user declines it or runs it themselves.
    Manual,
}

impl Exec {
    pub fn tool(&self) -> Option<Tool> {
        match self {
            Exec::Push { .. } => Some(Tool::Git),
            Exec::Gh { .. } => Some(Tool::Gh),
            Exec::Allow | Exec::Manual => None,
        }
    }
}

/// What `git push --set-upstream` records for a branch it pushed.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Upstream {
    /// The local branch, without `refs/heads/`.
    pub branch: String,
    /// `branch.<b>.remote`: the remote's name, or the URL when one was given.
    pub remote: String,
    /// `branch.<b>.merge`: the remote ref.
    pub merge: String,
}

/// A plain push of one branch, for `airlock.allow_own_branch_push`.
#[derive(Debug, Clone, PartialEq)]
pub struct OwnPush {
    /// The remote's name as given; None when a URL was.
    pub remote: Option<String>,
    pub url: String,
    pub local_ref: String,
    pub new_sha: String,
}

/// What staging resolved.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub kind: AirlockKind,
    pub payload: AirlockPayload,
    pub summary: String,
    pub warnings: Vec<AirlockWarning>,
    pub exec: Exec,
    /// Files the action carries (a push's changed files), for warnings.
    pub paths: Vec<String>,
    /// For a push: the remote refs it updates.
    pub push_refs: Vec<String>,
    /// For a plain push of one branch: what it is, for the own-branch rule.
    pub own: Option<OwnPush>,
    /// What Aura keeps of the command instead of its argv, when that holds
    /// what must not be kept (a secret's value).
    pub shown_argv: Option<Vec<String>>,
    pub fingerprint: String,
}

/// What resolving may look at besides the command.
#[derive(Debug, Clone, Default)]
pub struct ResolveContext {
    /// The session's pull requests, for a merge's checks and number.
    pub prs: Vec<PrFact>,
    /// The session's folder (its repository's top), canonical: commands and
    /// the files they read stay inside it.
    pub root: PathBuf,
    /// The request came from an output marker: an untrusted proposal.
    pub marker: bool,
}

/// Resolve a gated command run in `cwd`.
pub async fn resolve(argv: &[String], cwd: &Path, ctx: &ResolveContext) -> Result<Resolved> {
    if argv.iter().map(String::len).sum::<usize>() > MAX_ARGV {
        bail!("the command is longer than {MAX_ARGV} bytes");
    }
    if argv.iter().any(|a| super::has_credential(a)) {
        bail!("the command holds a credential (a token, password or Authorization header); Aura's airlock does not stage credentials");
    }
    let kind = parse::gated(argv).context("not a gated command")?;
    let cwd = inside(cwd, &ctx.root)?;
    let mut r = match kind {
        AirlockKind::Push => push(argv, &cwd, ctx).await?,
        AirlockKind::PrCreate => pr_create(argv, &cwd, ctx).await?,
        AirlockKind::ApiWrite => api(argv, &cwd, ctx).await?,
        _ => gh_other(kind, argv, &cwd, ctx).await?,
    };
    let payload = serde_json::to_string(&r.payload).unwrap_or_default();
    if super::has_credential(&payload) {
        bail!("what this would send holds a credential; Aura's airlock does not stage credentials");
    }
    r.fingerprint = fingerprint(&r.payload, &r.exec, &ctx.root);
    Ok(r)
}

/// A GitHub MCP tool call: Aura cannot run it, only let it through once.
pub fn mcp(server: &str, tool: &str, arguments: &Value) -> Resolved {
    let payload = AirlockPayload::McpWrite {
        server: server.into(),
        tool: tool.into(),
        arguments: arguments.clone(),
    };
    let exec = Exec::Allow;
    let fingerprint = fingerprint(&payload, &exec, Path::new(""));
    Resolved {
        kind: AirlockKind::McpWrite,
        summary: format!("{server}: {}", tool.replace('_', " ")),
        payload,
        warnings: vec![],
        exec,
        paths: vec![],
        push_refs: vec![],
        own: None,
        shown_argv: None,
        fingerprint,
    }
}

/// sha256 of the canonical payload, what runs and the session's folder.
pub fn fingerprint(payload: &AirlockPayload, exec: &Exec, root: &Path) -> String {
    let canonical = json!({"payload": payload, "exec": exec, "root": root.to_string_lossy()});
    let digest = Sha256::digest(canonical.to_string().as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// `dir`, canonical, when it is `root` or inside it.
fn inside(dir: &Path, root: &Path) -> Result<PathBuf> {
    let dir = std::fs::canonicalize(dir).with_context(|| format!("no folder {}", dir.display()))?;
    if !root.as_os_str().is_empty() && !dir.starts_with(root) {
        bail!(
            "{} is outside this session's folder {}",
            dir.display(),
            root.display()
        );
    }
    Ok(dir)
}

/// A file a command names, read once: inside the session's folder (no link
/// out of it), a regular file, at most [`MAX_FILE`] bytes.
pub fn read_inside(base: &Path, root: &Path, name: &str) -> Result<String> {
    use std::io::Read;
    if name == "-" {
        bail!("Aura's airlock cannot stage input from stdin; write it to a file in this folder");
    }
    let path = std::fs::canonicalize(base.join(name)).with_context(|| format!("no file {name}"))?;
    if !root.as_os_str().is_empty() && !path.starts_with(root) {
        bail!("{name} is outside this session's folder");
    }
    // Opened without following a link, and checked as opened.
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(&path).with_context(|| format!("open {name}"))?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        bail!("{name} is not a regular file");
    }
    if meta.len() > MAX_FILE {
        bail!("{name} is larger than {MAX_FILE} bytes");
    }
    #[cfg(unix)]
    {
        // The path still names this very file, inside the folder.
        use std::os::unix::fs::MetadataExt;
        let again = std::fs::canonicalize(base.join(name))?;
        let now = std::fs::metadata(&again)?;
        if !(root.as_os_str().is_empty() || again.starts_with(root))
            || (now.dev(), now.ino()) != (meta.dev(), meta.ino())
        {
            bail!("{name} changed while Aura read it");
        }
    }
    let mut text = String::new();
    file.take(MAX_FILE + 1).read_to_string(&mut text)?;
    if text.len() as u64 > MAX_FILE {
        bail!("{name} is larger than {MAX_FILE} bytes");
    }
    Ok(text)
}

/// `--flag=value`, so a value starting with `-` stays a value.
fn kv(flag: &str, value: &str) -> String {
    format!("--{flag}={value}")
}

/// Refuse flags outside `allowed` (long names; bools and values alike).
fn only(f: &Flags, allowed: &[&str], what: &str) -> Result<()> {
    for name in f
        .values
        .keys()
        .chain(f.bools.iter().filter(|b| b.len() > 1))
    {
        if !allowed.contains(&name.as_str()) {
            bail!(
                "Aura's airlock cannot stage {what} with --{name}; leave it out or do it in Aura"
            );
        }
    }
    Ok(())
}

/// A repository as gh is told it: the host always explicit, so neither
/// `GH_HOST` nor a default host can send a command elsewhere.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhRepo {
    pub host: String,
    pub owner: String,
    pub name: String,
}

impl GhRepo {
    /// `-R`'s value: `host/owner/name`, also for github.com.
    pub fn arg(&self) -> String {
        format!("{}/{}/{}", self.host, self.owner, self.name)
    }

    /// For the card: `owner/name` on github.com, `host/owner/name` elsewhere.
    pub fn display(&self) -> String {
        if self.host == "github.com" {
            format!("{}/{}", self.owner, self.name)
        } else {
            self.arg()
        }
    }

    /// `owner/name`, `host/owner/name` or a repository URL.
    pub fn parse(text: &str) -> Result<GhRepo> {
        let t = text.trim().trim_end_matches('/').trim_end_matches(".git");
        let t = t.split_once("://").map(|(_, r)| r).unwrap_or(t);
        let parts: Vec<&str> = t.split('/').collect();
        let (host, owner, name) = match parts.as_slice() {
            [o, n] => ("github.com", *o, *n),
            [h, o, n] => (*h, *o, *n),
            _ => bail!("{text} is not a repository (owner/name or host/owner/name)"),
        };
        let part_ok = |p: &str| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        };
        let host_ok = !host.is_empty()
            && host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c));
        if !(host_ok && part_ok(owner) && part_ok(name)) {
            bail!("{text} is not a repository (owner/name or host/owner/name)");
        }
        Ok(GhRepo {
            host: host.to_ascii_lowercase(),
            owner: owner.into(),
            name: name.into(),
        })
    }
}

// --------------------------------------------------------------------- push

const PUSH_VALUE_FLAGS: &[ValueFlag] = &[
    ("push-option", Some('o')),
    ("repo", None),
    ("receive-pack", None),
    ("exec", None),
    ("recurse-submodules", None),
    ("signed", None),
];
const PUSH_FLAGS: &[&str] = &[
    "force",
    "force-with-lease",
    "force-if-includes",
    "delete",
    "tags",
    "all",
    "branches",
    "set-upstream",
    "no-verify",
    "verify",
    "atomic",
    "push-option",
    "repo",
    "porcelain",
    "quiet",
    "verbose",
    "progress",
    "no-progress",
];
/// git's own options before `push` that change nothing Aura runs.
const GIT_HARMLESS: &[&str] = &[
    "--no-pager",
    "-P",
    "--no-optional-locks",
    "--literal-pathspecs",
    "--no-replace-objects",
];

async fn push(argv: &[String], cwd: &Path, ctx: &ResolveContext) -> Result<Resolved> {
    let (sub, _) = parse::git_subcommand(argv).context("no git subcommand")?;
    // `-C` moves the folder; anything else before `push` that could point git
    // elsewhere (`--git-dir`, `-c`, `--work-tree`) cannot be pinned.
    let mut dir = cwd.to_path_buf();
    let mut i = 1;
    while i < sub {
        match argv[i].as_str() {
            "-C" => {
                dir = dir.join(argv.get(i + 1).context("-C needs a folder")?);
                i += 2;
            }
            a if GIT_HARMLESS.contains(&a) => i += 1,
            a => bail!("Aura's airlock cannot stage `git {a} … push`; push without it"),
        }
    }
    let dir = inside(&dir, &ctx.root)?;
    let top = git::text(&dir, &["rev-parse", "--show-toplevel"]).await?;
    let top = std::fs::canonicalize(&top)?;
    // The repository holding the session's folder, not one inside it.
    if !ctx.root.as_os_str().is_empty() && !ctx.root.starts_with(&top) {
        bail!(
            "{} is another repository than this session's",
            top.display()
        );
    }
    let f = Flags::parse(&argv[sub + 1..], PUSH_VALUE_FLAGS);
    for b in f.bools.iter().filter(|b| b.len() == 1) {
        if !"fdqvun".contains(b.as_str()) {
            bail!("Aura's airlock cannot stage git push with -{b}");
        }
    }
    if f.flag("mirror", None) {
        bail!("Aura's airlock does not stage `git push --mirror`; push the refs you mean");
    }
    if f.flag("dry-run", Some('n')) {
        bail!("a dry run changes nothing; nothing was staged");
    }
    only(&f, PUSH_FLAGS, "git push")?;
    let force_all = f.flag("force", Some('f'));
    let leases: Vec<&str> = f.all("force-with-lease").collect();
    let bare_lease = f.bools.iter().any(|b| b == "force-with-lease");
    let delete = f.flag("delete", Some('d'));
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
    if is_url && ctx.marker {
        bail!("a push Aura reads from a command's output may only name a configured remote");
    }
    // Where git would push: every push URL of the remote. More than one is
    // more than the card can show as one action.
    let url = if is_url {
        remote.clone()
    } else {
        let urls = git::text(&dir, &["remote", "get-url", "--push", "--all", &remote])
            .await
            .with_context(|| format!("no remote {remote}"))?;
        let urls: Vec<&str> = urls
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        match urls.as_slice() {
            [one] => one.to_string(),
            [] => bail!("remote {remote} has no URL"),
            many => bail!(
                "remote {remote} pushes to {} URLs ({}); push to one URL explicitly",
                many.len(),
                many.join(", ")
            ),
        }
    };
    git::check_url(&url)?;
    // [+]src[:dst], with defaults filled in.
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
        if f.flag("all", None) || f.flag("branches", None) {
            for b in lines(
                &git::text(&dir, &["for-each-ref", "--format=%(refname)", "refs/heads"]).await?,
            ) {
                specs.push((false, b.clone(), b));
            }
        }
        if f.flag("tags", None) {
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
    let shadow = Shadow::of(&dir).await?;
    let mut refs: Vec<PushRef> = vec![];
    for (plus, src, dst) in specs {
        if src.starts_with('-') || dst.starts_with('-') {
            bail!("{src}:{dst} is not a ref");
        }
        let (local_ref, new_sha, dst) = if src.is_empty() {
            (String::new(), ZERO_SHA.to_string(), qualify(&dst, false))
        } else {
            let sha = git::text(
                &dir,
                &["rev-parse", "--verify", "--quiet", "--end-of-options", &src],
            )
            .await
            .with_context(|| format!("{src} is not a local ref or commit"))?;
            let full = git::opt(
                &dir,
                // `src` cannot start with `-` (refused above).
                &["rev-parse", "--symbolic-full-name", &src],
            )
            .await;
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
        let ok_ref = (dst.starts_with("refs/heads/") || dst.starts_with("refs/tags/"))
            && shadow
                .run(&["check-ref-format", &dst])
                .await
                .is_ok_and(|o| o.ok());
        if !ok_ref {
            bail!("{dst} is not a branch or tag Aura's airlock pushes");
        }
        if !is_hex(&new_sha) {
            bail!("{src} did not resolve to a commit");
        }
        let leased = lease_names(&leases, &dst);
        refs.push(PushRef {
            local_ref,
            remote_ref: dst,
            old_sha: None,
            new_sha,
            // An explicit lease forces its own ref only; other refs stay
            // fast-forward unless forced themselves.
            force: plus || force_all || bare_lease || leased,
            commits: vec![],
            diff: None,
        });
    }
    // The remote's side, from the pinned URL with Aura's own config.
    let empty = Shadow::empty().await?;
    let mut ls: Vec<String> = vec!["ls-remote".into(), url.clone()];
    ls.extend(refs.iter().map(|r| r.remote_ref.clone()));
    let remote_known = match empty.network(&ls, git::TIMEOUT).await {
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
    // Force and delete need the remote's state, and keep the user's lease.
    let mut lease_args = vec![];
    for r in &refs {
        if !(r.force || r.new_sha == ZERO_SHA) {
            continue;
        }
        if !remote_known {
            bail!(
                "Aura's airlock could not read {} from {url}, so it cannot vouch for a force push or delete there; nothing was staged",
                r.remote_ref
            );
        }
        let short = r
            .remote_ref
            .trim_start_matches("refs/heads/")
            .trim_start_matches("refs/tags/");
        let explicit = leases.iter().find_map(|l| match l.split_once(':') {
            Some((name, expect)) if name == r.remote_ref || name == short => {
                Some(Some(expect.to_string()))
            }
            None if *l == r.remote_ref || *l == short => Some(None),
            _ => None,
        });
        let expect = match (explicit, bare_lease) {
            (Some(Some(e)), _) if e.is_empty() => Some(String::new()),
            (Some(Some(e)), _) => Some(
                git::text(
                    &dir,
                    &["rev-parse", "--verify", "--quiet", "--end-of-options", &e],
                )
                .await
                .unwrap_or(e),
            ),
            (Some(None), _) | (None, true) => {
                if is_url {
                    bail!(
                        "a lease needs a remote-tracking ref; name the expected sha: --force-with-lease={}:<sha>",
                        r.remote_ref
                    );
                }
                let tracking = format!("refs/remotes/{remote}/{short}");
                Some(
                    git::text(&dir, &["rev-parse", "--verify", "--quiet", &tracking])
                        .await
                        .with_context(|| format!("no {tracking} to lease against"))?,
                )
            }
            (None, false) => None,
        };
        let actual = r.old_sha.clone().unwrap_or_default();
        if let Some(e) = expect {
            if e != actual {
                bail!(
                    "the remote's {} is {}, not {} as the lease expects; nothing was staged",
                    r.remote_ref,
                    if actual.is_empty() { "absent" } else { &actual },
                    if e.is_empty() { "absent" } else { &e },
                );
            }
        }
        lease_args.push(format!("--force-with-lease={}:{actual}", r.remote_ref));
    }
    // Commits and diff totals, in the shadow (no filters, drivers or signing).
    // What any remote already has (every remote-tracking ref, of every
    // remote) is not listed as a commit the push brings.
    let mut not: Vec<String> = vec![];
    if let Some(t) = git::opt(
        &dir,
        &["for-each-ref", "--format=%(objectname)", "refs/remotes/"],
    )
    .await
    {
        not = lines(&t)
            .into_iter()
            .filter(|s| is_hex(s))
            .take(1000)
            .collect();
        not.sort();
        not.dedup();
    }
    let mut paths: Vec<String> = vec![];
    for r in refs.iter_mut() {
        if r.new_sha == ZERO_SHA {
            continue;
        }
        let old_local = match &r.old_sha {
            Some(old) => shadow
                .run(&["cat-file", "-e", &format!("{old}^{{commit}}")])
                .await
                .is_ok_and(|o| o.ok())
                .then(|| old.clone()),
            None => None,
        };
        let mut log = vec![
            "log".to_string(),
            format!("-n{MAX_COMMITS}"),
            "--format=%H%x09%s".into(),
        ];
        match &old_local {
            Some(old) => log.push(format!("{old}..{}", r.new_sha)),
            None => {
                log.push(r.new_sha.clone());
                if !not.is_empty() {
                    log.push("--not".into());
                    log.extend(not.iter().cloned());
                }
            }
        }
        let log: Vec<&str> = log.iter().map(String::as_str).collect();
        r.commits = shadow
            .text(&log)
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
        // Without the remote's state there is no base to diff against: the
        // card says the diff is unknown rather than showing a guess.
        let base = match old_local {
            Some(old) => Some(old),
            None if !remote_known => None,
            None => match r.commits.last() {
                Some(oldest) => shadow
                    .text(&[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        &format!("{}^", oldest.sha),
                    ])
                    .await
                    .ok(),
                None => None,
            },
        };
        // A known remote with nothing new to diff: no change.
        if base.is_none() && remote_known {
            r.diff = Some(DiffTotals::default());
        }
        if let Some(base) = base {
            if let Ok(numstat) = shadow
                .text(&[
                    "diff",
                    "--numstat",
                    "--no-renames",
                    "--no-textconv",
                    "--no-ext-diff",
                    &base,
                    &r.new_sha,
                ])
                .await
            {
                let diff = r.diff.get_or_insert_with(DiffTotals::default);
                for line in numstat.lines() {
                    let mut parts = line.splitn(3, '\t');
                    let (a, d, p) = (parts.next(), parts.next(), parts.next());
                    diff.files += 1;
                    diff.added += a.and_then(|a| a.parse::<u64>().ok()).unwrap_or(0);
                    diff.deleted += d.and_then(|d| d.parse::<u64>().ok()).unwrap_or(0);
                    if let Some(p) = p {
                        paths.push(p.to_string());
                    }
                }
            }
        }
    }
    let mut warnings = vec![];
    let overwrites = refs.iter().any(|r| {
        r.old_sha.is_some()
            && (r.new_sha == ZERO_SHA
                || (r.force && r.commits.iter().all(|c| Some(&c.sha) != r.old_sha.as_ref())))
    });
    if refs.iter().any(|r| r.force) && overwrites {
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
    // `-u`: the branches pushed to branches, as git records them.
    let upstream: Vec<Upstream> = if f.flag("set-upstream", Some('u')) {
        refs.iter()
            .filter(|r| r.new_sha != ZERO_SHA && r.remote_ref.starts_with("refs/heads/"))
            .filter_map(|r| {
                let branch = r.local_ref.strip_prefix("refs/heads/")?;
                Some(Upstream {
                    branch: branch.to_string(),
                    remote: remote.clone(),
                    merge: r.remote_ref.clone(),
                })
            })
            .collect()
    } else {
        vec![]
    };
    let mut args: Vec<String> = vec!["push".into(), "--porcelain".into()];
    if f.flag("atomic", None) {
        args.push("--atomic".into());
    }
    for o in f.all("push-option") {
        if o.contains('\n') {
            bail!("a push option holds a newline");
        }
        args.push(format!("--push-option={o}"));
    }
    args.extend(lease_args);
    args.push("--".into());
    args.push(url.clone());
    for r in &refs {
        args.push(if r.new_sha == ZERO_SHA {
            format!(":{}", r.remote_ref)
        } else {
            format!("{}:{}", r.new_sha, r.remote_ref)
        });
    }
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
    let own = match refs.as_slice() {
        [r] if !r.force && r.new_sha != ZERO_SHA && r.local_ref.starts_with("refs/heads/") => {
            Some(OwnPush {
                remote: (!is_url).then(|| remote.clone()),
                url: url.clone(),
                local_ref: r.local_ref.clone(),
                new_sha: r.new_sha.clone(),
            })
        }
        _ => None,
    };
    paths.sort();
    paths.dedup();
    Ok(Resolved {
        kind: AirlockKind::Push,
        push_refs: refs.iter().map(|r| r.remote_ref.clone()).collect(),
        payload: AirlockPayload::Push {
            remote,
            remote_url: url.clone(),
            refs,
        },
        summary,
        warnings,
        exec: Exec::Push {
            repo: top,
            url,
            args,
            upstream,
        },
        paths,
        own,
        shown_argv: None,
        fingerprint: String::new(),
    })
}

/// Whether one of `--force-with-lease=<ref>[:<expect>]` names `dst`.
fn lease_names(leases: &[&str], dst: &str) -> bool {
    let short = dst
        .trim_start_matches("refs/heads/")
        .trim_start_matches("refs/tags/");
    leases.iter().any(|l| {
        let name = l.split_once(':').map(|(n, _)| n).unwrap_or(l);
        name == dst || name == short
    })
}

fn is_hex(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.chars().all(|c| c.is_ascii_hexdigit())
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
    let head = format!("refs/remotes/{remote}/HEAD");
    if let Some(head) = git::opt(dir, &["symbolic-ref", "--short", &head]).await {
        return Some(head.trim_start_matches(&format!("{remote}/")).to_string());
    }
    for b in ["main", "master"] {
        let r = format!("refs/heads/{b}");
        if git::opt(dir, &["rev-parse", "--verify", "--quiet", &r])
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

/// The repository of the session's `origin`.
async fn origin_repo(dir: &Path) -> Option<GhRepo> {
    let url = git::opt(dir, &["remote", "get-url", "origin"]).await?;
    GhRepo::parse(&repo_of_url(&url)?).ok()
}

/// The repository a gh command acts on: `--repo`, else the session's origin.
async fn repo_for(f: &Flags, dir: &Path) -> Result<GhRepo> {
    match f.one("repo") {
        Some(r) => GhRepo::parse(r),
        None => origin_repo(dir)
            .await
            .context("name the repository with --repo owner/name"),
    }
}

/// Whether an API endpoint has gh's repository placeholders.
fn endpoint_needs_repo(endpoint: &str) -> bool {
    endpoint.contains("{owner}") || endpoint.contains("{repo}") || endpoint.contains("{branch}")
}

/// The repository of a remote URL as gh names it: `owner/name` on
/// github.com, `host/owner/name` elsewhere (so gh never mistakes another
/// host's repository for a github.com one).
pub fn repo_of_url(url: &str) -> Option<String> {
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        let rest = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
        rest.split_once('/')?
    } else {
        let (host, path) = url.split_once(':')?;
        (host.rsplit_once('@').map(|(_, h)| h).unwrap_or(host), path)
    };
    let host = host.split(':').next().unwrap_or(host).to_ascii_lowercase();
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let mut parts = path.rsplitn(3, '/');
    let name = parts.next()?;
    let owner = parts.next()?;
    Some(if host == "github.com" {
        format!("{owner}/{name}")
    } else {
        format!("{host}/{owner}/{name}")
    })
}

/// The body a command gives: `--body`, or `--body-file` read once.
fn body_of(f: &Flags, dir: &Path, root: &Path) -> Result<Option<String>> {
    match f.one("body-file") {
        Some(file) => Ok(Some(read_inside(dir, root, file)?)),
        None => Ok(f.one("body").map(String::from)),
    }
}

// ---------------------------------------------------------------- pr create

async fn pr_create(argv: &[String], dir: &Path, ctx: &ResolveContext) -> Result<Resolved> {
    let (_, rest) = parse::gh_split(argv);
    let f = Flags::parse(&rest, parse::GH_PR_CREATE_VALUE_FLAGS);
    only(
        &f,
        &[
            "title",
            "body",
            "body-file",
            "base",
            "head",
            "reviewer",
            "label",
            "repo",
            "draft",
            "fill",
            "fill-first",
            "fill-verbose",
        ],
        "gh pr create",
    )?;
    let repo = repo_for(&f, dir).await?;
    let branch = git::opt(dir, &["symbolic-ref", "-q", "--short", "HEAD"]).await;
    let head = f
        .one("head")
        .map(String::from)
        .or(branch)
        .context("name the branch with --head")?;
    let base = match f.one("base") {
        Some(b) => b.to_string(),
        None => default_branch(dir, "origin")
            .await
            .unwrap_or_else(|| "main".into()),
    };
    let mut title = f.one("title").unwrap_or("").to_string();
    let mut body = body_of(&f, dir, &ctx.root)?.unwrap_or_default();
    let fill_first = f.flag("fill-first", None);
    let fill_verbose = f.flag("fill-verbose", None);
    if f.flag("fill", Some('f')) || fill_first || fill_verbose {
        // As gh does: one commit (or --fill-first) gives the title and body;
        // more give the branch name and a list of the commits.
        let tracking = format!("refs/remotes/origin/{base}");
        let base_sha = match git::opt(dir, &["rev-parse", "--verify", "--quiet", &tracking]).await {
            Some(s) => Some(s),
            None => {
                git::opt(
                    dir,
                    &[
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        "--end-of-options",
                        &base,
                    ],
                )
                .await
            }
        };
        let head_sha = git::opt(
            dir,
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &head,
            ],
        )
        .await;
        let log = match (base_sha, head_sha) {
            (Some(b), Some(h)) => Shadow::of(dir)
                .await?
                .text(&[
                    "log",
                    "--reverse",
                    "--format=%s%x00%b%x1e",
                    &format!("{b}..{h}"),
                ])
                .await
                .unwrap_or_default(),
            _ => String::new(),
        };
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
    let mut args: Vec<String> = vec![
        "pr".into(),
        "create".into(),
        kv("repo", &repo.arg()),
        kv("title", &title),
        kv("body", &body),
        kv("base", &base),
        kv("head", &head),
    ];
    if draft {
        args.push("--draft".into());
    }
    args.extend(reviewers.iter().map(|r| kv("reviewer", r)));
    args.extend(labels.iter().map(|l| kv("label", l)));
    Ok(Resolved {
        kind: AirlockKind::PrCreate,
        summary: format!("Create PR “{title}” ({head} → {base})"),
        payload: AirlockPayload::PrCreate {
            repo: repo.display(),
            base,
            head,
            title,
            body,
            draft,
            reviewers,
            labels,
        },
        warnings: vec![],
        exec: Exec::Gh { args, input: None },
        paths: vec![],
        push_refs: vec![],
        own: None,
        shown_argv: None,
        fingerprint: String::new(),
    })
}

// ----------------------------------------------------------------- gh api

async fn api(argv: &[String], dir: &Path, ctx: &ResolveContext) -> Result<Resolved> {
    let (_, rest) = parse::gh_split(argv);
    let f = Flags::parse(&rest, parse::GH_API_VALUE_FLAGS);
    only(
        &f,
        &[
            "method",
            "field",
            "raw-field",
            "header",
            "input",
            "hostname",
            "preview",
            "jq",
            "template",
            "silent",
            "include",
            "verbose",
        ],
        "gh api",
    )?;
    let raw_endpoint = f
        .positional
        .first()
        .cloned()
        .context("gh api needs an endpoint")?;
    if f.positional.len() > 1 {
        bail!("gh api takes one endpoint");
    }
    // The host is pinned on every request; placeholders gh would fill from
    // the folder are filled now with the owner and repository only.
    let repo = if endpoint_needs_repo(&raw_endpoint) || f.one("hostname").is_none() {
        repo_for(&f, dir).await.ok()
    } else {
        None
    };
    let host = match (f.one("hostname"), &repo) {
        (Some(h), Some(r))
            if !h.eq_ignore_ascii_case(&r.host) && endpoint_needs_repo(&raw_endpoint) =>
        {
            bail!("--hostname {h} is not the repository's host {}", r.host)
        }
        (Some(h), _) => h.to_ascii_lowercase(),
        (None, Some(r)) => r.host.clone(),
        (None, None) => "github.com".into(),
    };
    if !host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
    {
        bail!("{host} is not a host name");
    }
    let mut endpoint = raw_endpoint.clone();
    if endpoint_needs_repo(&endpoint) {
        let repo =
            repo.context("name the repository with --repo for the {owner}/{repo} placeholders")?;
        let branch = git::opt(dir, &["symbolic-ref", "-q", "--short", "HEAD"])
            .await
            .unwrap_or_default();
        endpoint = endpoint
            .replace("{owner}", &repo.owner)
            .replace("{repo}", &repo.name)
            .replace("{branch}", &branch);
    }
    if endpoint.contains('{') {
        bail!("{raw_endpoint} has a placeholder Aura cannot pin");
    }
    let method = f
        .one("method")
        .map(|m| m.to_ascii_uppercase())
        .unwrap_or_else(|| "POST".into());
    if method.is_empty() || !method.chars().all(|c| c.is_ascii_uppercase()) {
        bail!("{method} is not an HTTP method");
    }
    let mut fields = serde_json::Map::new();
    let mut args: Vec<String> = vec!["api".into(), kv("method", &method), endpoint.clone()];
    for v in f.all("raw-field") {
        let (k, val) = v.split_once('=').unwrap_or((v, ""));
        fields.insert(k.into(), json!(val));
        args.push(format!("--raw-field={k}={val}"));
    }
    for v in f.all("field") {
        let (k, val) = v.split_once('=').unwrap_or((v, ""));
        // `@file` is read now and sent as the string it held.
        if let Some(file) = val.strip_prefix('@') {
            let text = read_inside(dir, &ctx.root, file)?;
            fields.insert(k.into(), json!(text));
            args.push(format!("--raw-field={k}={text}"));
        } else {
            fields.insert(k.into(), json!(val));
            args.push(format!("--field={k}={val}"));
        }
    }
    for h in f.all("header") {
        let name = h
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "authorization" | "cookie" | "proxy-authorization"
        ) {
            bail!("gh api with an {name} header: Aura's airlock does not stage credentials");
        }
        args.push(kv("header", h));
    }
    args.push(kv("hostname", &host));
    if let Some(v) = f.one("preview") {
        args.push(kv("preview", v));
    }
    let input = match f.one("input") {
        Some(file) => {
            let text = read_inside(dir, &ctx.root, file)?;
            let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text.clone()));
            fields.insert("@input".into(), value);
            Some(text)
        }
        None => None,
    };
    Ok(Resolved {
        kind: AirlockKind::ApiWrite,
        summary: format!("GitHub API {method} {endpoint}"),
        payload: AirlockPayload::ApiWrite {
            method,
            endpoint,
            fields: Value::Object(fields),
        },
        warnings: vec![],
        exec: Exec::Gh { args, input },
        paths: vec![],
        push_refs: vec![],
        own: None,
        shown_argv: None,
        fingerprint: String::new(),
    })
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
    dir: &Path,
    ctx: &ResolveContext,
) -> Result<Resolved> {
    let (words, rest) = parse::gh_split(argv);
    let w = |i: usize| words.get(i).map(String::as_str).unwrap_or("");
    let (family, action) = (w(0), w(1));
    let table = match (family, action) {
        ("pr", "review") => GH_REVIEW_VALUE_FLAGS,
        ("pr", "merge") => GH_MERGE_VALUE_FLAGS,
        _ => parse::GH_COMMON_VALUE_FLAGS,
    };
    let f = Flags::parse(&rest, table);
    let number = |what: &str| -> Result<u64> {
        f.positional
            .first()
            .and_then(|p| number_of(p))
            .with_context(|| format!("name the {what} by number"))
    };
    let mut warnings = vec![];
    // Set for a command Aura will not run: what it keeps of it.
    let mut manual: Option<Vec<String>> = None;
    let (payload, summary, args) = match kind {
        AirlockKind::PrMerge => {
            only(
                &f,
                &[
                    "squash",
                    "merge",
                    "rebase",
                    "delete-branch",
                    "subject",
                    "body",
                    "body-file",
                    "match-head-commit",
                    "repo",
                    "auto",
                ],
                "gh pr merge",
            )?;
            let repo = repo_for(&f, dir).await?;
            let n = match f.positional.first() {
                Some(p) => number_of(p).context("name the pull request by number")?,
                None => {
                    let open: Vec<&PrFact> = ctx
                        .prs
                        .iter()
                        .filter(|p| matches!(p.state, PrState::Open | PrState::Draft))
                        .collect();
                    match open.as_slice() {
                        [one] => one.number,
                        _ => bail!("name the pull request to merge by number"),
                    }
                }
            };
            let pr = ctx
                .prs
                .iter()
                .find(|p| p.number == n && p.repo.eq_ignore_ascii_case(&repo.display()))
                .cloned();
            if pr
                .as_ref()
                .is_some_and(|p| p.checks == ChecksState::Failing)
            {
                warnings.push(AirlockWarning::FailingChecks);
            }
            // The head the user approves is the head that merges.
            let view = [
                "pr".to_string(),
                "view".into(),
                n.to_string(),
                kv("repo", &repo.arg()),
                "--json=headRefOid".into(),
                "--jq=.headRefOid".into(),
            ];
            let head = match git::gh(&view, GH_LOOKUP).await {
                Ok(o) if o.ok() && is_hex(o.stdout.trim()) => o.stdout.trim().to_string(),
                _ => pr
                    .as_ref()
                    .and_then(|p| p.head_sha.clone())
                    .filter(|s| is_hex(s))
                    .context("Aura could not read the pull request's head commit, so it cannot pin what merges")?,
            };
            if let Some(m) = f.one("match-head-commit") {
                if m != head {
                    bail!("the pull request's head is {head}, not {m}");
                }
            }
            let method = if f.flag("squash", Some('s')) {
                "squash"
            } else if f.flag("rebase", Some('r')) {
                "rebase"
            } else if f.flag("merge", Some('m')) {
                "merge"
            } else {
                ""
            };
            let mut args = vec![
                "pr".into(),
                "merge".into(),
                n.to_string(),
                kv("repo", &repo.arg()),
                kv("match-head-commit", &head),
            ];
            if !method.is_empty() {
                args.push(format!("--{method}"));
            }
            let delete_branch = f.flag("delete-branch", Some('d'));
            if delete_branch {
                args.push("--delete-branch".into());
            }
            if f.flag("auto", None) {
                args.push("--auto".into());
            }
            if let Some(s) = f.one("subject") {
                args.push(kv("subject", s));
            }
            if let Some(b) = body_of(&f, dir, &ctx.root)? {
                args.push(kv("body", &b));
            }
            let summary = format!(
                "Merge PR #{n}{}",
                if method.is_empty() {
                    String::new()
                } else {
                    format!(" ({method})")
                }
            );
            (
                AirlockPayload::PrMerge {
                    repo: repo.display(),
                    number: n,
                    method: method.into(),
                    delete_branch,
                    pr,
                },
                summary,
                args,
            )
        }
        AirlockKind::Comment => {
            let review = action == "review";
            let allowed: &[&str] = if review {
                &[
                    "approve",
                    "request-changes",
                    "comment",
                    "body",
                    "body-file",
                    "repo",
                ]
            } else {
                &["body", "body-file", "repo"]
            };
            only(&f, allowed, &format!("gh {family} {action}"))?;
            let repo = repo_for(&f, dir).await?;
            let n = number(family)?;
            let body = body_of(&f, dir, &ctx.root)?.unwrap_or_default();
            let target = if family == "issue" { "issue" } else { "pr" };
            let review_event = review.then(|| {
                if f.flag("approve", Some('a')) {
                    "approve"
                } else if f.flag("request-changes", Some('r')) {
                    "request_changes"
                } else {
                    "comment"
                }
                .to_string()
            });
            let mut args = vec![
                target.to_string(),
                action.to_string(),
                n.to_string(),
                kv("repo", &repo.arg()),
            ];
            if let Some(e) = &review_event {
                args.push(format!("--{}", e.replace('_', "-")));
            }
            if !body.is_empty() || !review {
                args.push(kv("body", &body));
            }
            let summary = match &review_event {
                Some(e) => format!("Review PR #{n}: {}", e.replace('_', " ")),
                None => format!("Comment on {target} #{n}"),
            };
            (
                AirlockPayload::Comment {
                    repo: repo.display(),
                    target: target.into(),
                    number: n,
                    body,
                    path: None,
                    line: None,
                    review_event,
                },
                summary,
                args,
            )
        }
        AirlockKind::PrEdit => {
            let allowed: &[&str] = match action {
                "edit" => &[
                    "title",
                    "body",
                    "body-file",
                    "base",
                    "add-reviewer",
                    "remove-reviewer",
                    "add-label",
                    "remove-label",
                    "add-assignee",
                    "remove-assignee",
                    "milestone",
                    "remove-milestone",
                    "repo",
                ],
                "ready" => &["undo", "repo"],
                "close" => &["comment", "delete-branch", "repo"],
                _ => &["comment", "repo"],
            };
            only(&f, allowed, &format!("gh pr {action}"))?;
            let repo = repo_for(&f, dir).await?;
            let n = number("pull request")?;
            let mut args = vec![
                "pr".to_string(),
                action.to_string(),
                n.to_string(),
                kv("repo", &repo.arg()),
            ];
            let mut values = serde_json::Map::new();
            for (k, vs) in &f.values {
                if k == "repo" || k == "body-file" {
                    continue;
                }
                values.insert(k.clone(), json!(vs));
                args.extend(vs.iter().map(|v| kv(k, v)));
            }
            if f.has("body-file") {
                let b = body_of(&f, dir, &ctx.root)?.unwrap_or_default();
                values.insert("body".into(), json!([b]));
                args.push(kv("body", &b));
            }
            let mut flags: Vec<String> = vec![];
            for b in f.bools.iter().filter(|b| b.len() > 1) {
                flags.push(b.clone());
                args.push(format!("--{b}"));
            }
            if f.flag("delete-branch", Some('d')) && !flags.iter().any(|b| b == "delete-branch") {
                flags.push("delete-branch".into());
                args.push("--delete-branch".into());
            }
            let changes = json!({"action": action, "values": values, "flags": flags});
            let mut cap = action.chars();
            let verb = cap
                .next()
                .map(|c| c.to_uppercase().collect::<String>() + cap.as_str())
                .unwrap_or_default();
            (
                AirlockPayload::PrEdit {
                    repo: repo.display(),
                    number: n,
                    changes,
                },
                format!("{verb} PR #{n}"),
                args,
            )
        }
        _ if family == "issue" && matches!(action, "create" | "edit" | "close" | "reopen") => {
            let allowed: &[&str] = match action {
                "create" => &[
                    "title",
                    "body",
                    "body-file",
                    "label",
                    "assignee",
                    "milestone",
                    "repo",
                ],
                "edit" => &[
                    "title",
                    "body",
                    "body-file",
                    "add-label",
                    "remove-label",
                    "add-assignee",
                    "remove-assignee",
                    "milestone",
                    "remove-milestone",
                    "repo",
                ],
                "close" => &["comment", "reason", "repo"],
                _ => &["comment", "repo"],
            };
            only(&f, allowed, &format!("gh issue {action}"))?;
            let repo = repo_for(&f, dir).await?;
            let n = if action == "create" {
                None
            } else {
                Some(number("issue")?)
            };
            let mut args = vec!["issue".to_string(), action.to_string()];
            args.extend(n.map(|n| n.to_string()));
            args.push(kv("repo", &repo.arg()));
            let mut values = serde_json::Map::new();
            for (k, vs) in &f.values {
                if k == "repo" || k == "body-file" {
                    continue;
                }
                values.insert(k.clone(), json!(vs));
                args.extend(vs.iter().map(|v| kv(k, v)));
            }
            if f.has("body-file") {
                let b = body_of(&f, dir, &ctx.root)?.unwrap_or_default();
                values.insert("body".into(), json!([b]));
                args.push(kv("body", &b));
            }
            for b in f.bools.iter().filter(|b| b.len() > 1) {
                args.push(format!("--{b}"));
            }
            let what = match n {
                Some(n) => format!("gh issue {action} #{n}"),
                None => format!("gh issue {action}"),
            };
            let title = f
                .one("title")
                .map(|t| format!(" “{t}”"))
                .unwrap_or_default();
            (
                AirlockPayload::IssueWrite {
                    argv_summary: what.clone(),
                    fields: json!({"action": action, "number": n, "repo": repo.display(), "values": values}),
                },
                format!("{}{title}", what.trim_start_matches("gh ")),
                args,
            )
        }
        _ => {
            // Anything else (other gh writes, unknown subcommands, aliases,
            // extensions) is not run by Aura: it cannot pin what they do or
            // read. The card says so; the user declines it or runs it.
            // Secrets and variables are kept without their values.
            let sensitive = matches!(family, "secret" | "variable" | "auth");
            let mut shown: Vec<String> = words.clone();
            if sensitive {
                shown.extend(f.positional.first().cloned());
            } else {
                shown.extend(rest.iter().cloned());
            }
            let text = format!("gh {}", shown.join(" "));
            manual = Some(shown.clone());
            (
                AirlockPayload::IssueWrite {
                    argv_summary: text.clone(),
                    fields: json!({ "args": shown, "runnable": false }),
                },
                format!(
                    "{} (Aura cannot run this)",
                    text.chars().take(100).collect::<String>()
                ),
                vec![],
            )
        }
    };
    let exec = match manual.as_ref() {
        Some(_) => Exec::Manual,
        None => Exec::Gh { args, input: None },
    };
    Ok(Resolved {
        kind,
        payload,
        summary,
        warnings,
        exec,
        shown_argv: manual.map(|m| std::iter::once("gh".to_string()).chain(m).collect()),
        paths: vec![],
        push_refs: vec![],
        own: None,
        fingerprint: String::new(),
    })
}

/// `12`, `#12`, `https://github.com/o/r/pull/12` → 12.
fn number_of(s: &str) -> Option<u64> {
    let s = s.trim_start_matches('#');
    s.parse()
        .ok()
        .or_else(|| s.trim_end_matches('/').rsplit('/').next()?.parse().ok())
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
        assert!(glob_match(
            ".github/workflows/**",
            ".github/workflows/ci.yml"
        ));
        assert!(!glob_match("infra/**", "src/infra.rs"));
        assert_eq!(
            repo_of_url("https://github.com/acme/api.git").as_deref(),
            Some("acme/api")
        );
        assert_eq!(
            repo_of_url("git@github.com:acme/api").as_deref(),
            Some("acme/api")
        );
        assert!(git::check_url("https://github.com/a/b").is_ok());
        assert!(git::check_url("git@github.com:a/b").is_ok());
        assert!(git::check_url("https://u:p@github.com/a/b").is_err());
        assert!(git::check_url("ext::sh -c x").is_err());
        assert!(git::check_url("/tmp/x.git").is_err());
    }
}
