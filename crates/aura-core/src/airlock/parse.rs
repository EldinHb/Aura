//! Which commands and tools the Airlock gates, and reading their flags.
//! No git, no I/O: the payload that needs the repository is resolved in the
//! manager (`manager::airlock`).

use super::AirlockKind;
use std::collections::BTreeMap;

/// The simple commands in a shell command line, as argv, with what only
/// wraps a command taken off (`FOO=1`, `env -u X`, `sudo`, `command`, …) and
/// `sh -c '…'` looked into. Best effort: it reads quoting, `;`, `&&`, `||`,
/// `|`, `&`, newlines, subshells and `$(…)`, enough to find a `git push` or
/// `gh pr create` however it is spelled; it is not a shell.
pub fn split_shell(command: &str) -> Vec<Vec<String>> {
    let mut out = vec![];
    split_into(command, 0, &mut out);
    out
}

fn split_into(command: &str, depth: usize, out: &mut Vec<Vec<String>>) {
    for words in tokenize(command) {
        let argv = unwrap(words);
        if argv.is_empty() {
            continue;
        }
        // `bash -c '…'`: what it runs is a command line of its own.
        let prog = program(&argv[0]);
        if depth < 3 && matches!(prog.as_str(), "sh" | "bash" | "zsh" | "dash" | "ksh") {
            if let Some(i) = argv
                .iter()
                .position(|a| a == "-c" || a == "-lc" || a == "-ic")
            {
                if let Some(inner) = argv.get(i + 1) {
                    split_into(inner, depth + 1, out);
                    continue;
                }
            }
        }
        out.push(argv);
    }
}

/// Words of each simple command; operators end a command.
fn tokenize(s: &str) -> Vec<Vec<String>> {
    let mut cmds = vec![];
    let mut words: Vec<String> = vec![];
    let mut word = String::new();
    let mut in_word = false;
    let mut chars = s.chars().peekable();
    let end_word = |word: &mut String, in_word: &mut bool, words: &mut Vec<String>| {
        if *in_word {
            words.push(std::mem::take(word));
            *in_word = false;
        }
    };
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                in_word = true;
                for c in chars.by_ref() {
                    if c == '\'' {
                        break;
                    }
                    word.push(c);
                }
            }
            '"' => {
                in_word = true;
                while let Some(c) = chars.next() {
                    match c {
                        '"' => break,
                        '\\' => {
                            if let Some(&n) = chars.peek() {
                                if matches!(n, '"' | '\\' | '$' | '`' | '\n') {
                                    chars.next();
                                    if n != '\n' {
                                        word.push(n);
                                    }
                                    continue;
                                }
                            }
                            word.push('\\');
                        }
                        _ => word.push(c),
                    }
                }
            }
            '\\' => {
                if let Some(n) = chars.next() {
                    if n != '\n' {
                        in_word = true;
                        word.push(n);
                    }
                }
            }
            ';' | '&' | '|' | '\n' | '(' | ')' | '`' | '{' | '}' => {
                end_word(&mut word, &mut in_word, &mut words);
                if !words.is_empty() {
                    cmds.push(std::mem::take(&mut words));
                }
            }
            '$' if chars.peek() == Some(&'(') => {
                chars.next();
                end_word(&mut word, &mut in_word, &mut words);
                if !words.is_empty() {
                    cmds.push(std::mem::take(&mut words));
                }
            }
            c if c.is_whitespace() => end_word(&mut word, &mut in_word, &mut words),
            c => {
                in_word = true;
                word.push(c);
            }
        }
    }
    end_word(&mut word, &mut in_word, &mut words);
    if !words.is_empty() {
        cmds.push(words);
    }
    cmds
}

/// Take off what only runs the command that follows: assignments, `env`
/// and its options, `sudo`, `command`, `exec`, `nohup`, `time`, `xargs`.
fn unwrap(mut argv: Vec<String>) -> Vec<String> {
    loop {
        let Some(first) = argv.first() else {
            return argv;
        };
        if is_assignment(first) {
            argv.remove(0);
            continue;
        }
        let skip = match program(first).as_str() {
            "env" => {
                let mut i = 1;
                while let Some(a) = argv.get(i) {
                    if a == "-u" || a == "-C" || a == "-S" {
                        i += 2;
                    } else if a.starts_with('-') || is_assignment(a) {
                        i += 1;
                    } else {
                        break;
                    }
                }
                i
            }
            "sudo" | "xargs" | "nice" | "timeout" | "gtimeout" => {
                let mut i = 1;
                while argv.get(i).is_some_and(|a| a.starts_with('-')) {
                    i += 1;
                }
                // `timeout 30 git push`
                if matches!(program(first).as_str(), "timeout" | "gtimeout")
                    && argv
                        .get(i)
                        .is_some_and(|a| a.chars().next().is_some_and(|c| c.is_ascii_digit()))
                {
                    i += 1;
                }
                i
            }
            "command" | "exec" | "nohup" | "time" | "builtin" | "noglob" => 1,
            _ => return argv,
        };
        argv.drain(..skip.min(argv.len()));
    }
}

fn is_assignment(word: &str) -> bool {
    match word.split_once('=') {
        Some((name, _)) => {
            !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && !name.chars().next().is_some_and(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// The program's name: no directory, no `.exe`.
pub fn program(arg0: &str) -> String {
    let base = arg0.rsplit(['/', '\\']).next().unwrap_or(arg0);
    base.strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".cmd"))
        .unwrap_or(base)
        .to_string()
}

/// git's own options before the subcommand that take a value.
const GIT_VALUE_OPTS: &[&str] = &[
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--config-env",
    "--super-prefix",
    "--exec-path",
    "--list-cmds",
    "--attr-source",
];

/// The git subcommand of `argv` (`git -C x push` → `push`) and its index.
pub fn git_subcommand(argv: &[String]) -> Option<(usize, &str)> {
    let mut i = 1;
    while let Some(a) = argv.get(i) {
        if GIT_VALUE_OPTS.contains(&a.as_str()) {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            return Some((i, a.as_str()));
        }
    }
    None
}

/// What `argv` does, if the Airlock gates it.
pub fn gated(argv: &[String]) -> Option<AirlockKind> {
    let prog = program(argv.first()?);
    match prog.as_str() {
        "git" => match git_subcommand(argv) {
            Some((_, "push")) => Some(AirlockKind::Push),
            _ => None,
        },
        "gh" => gh_kind(argv),
        _ => None,
    }
}

/// The subcommand words of a gh command (`pr create`; `api` alone) and
/// what follows them.
fn gh_words(argv: &[String]) -> (Vec<&str>, Vec<String>) {
    let mut words: Vec<&str> = vec![];
    let mut i = 1;
    while let Some(a) = argv.get(i) {
        i += 1;
        if a.starts_with('-') {
            // gh's own flags before the subcommand (`--help`) take no value.
            continue;
        }
        words.push(a.as_str());
        if words.len() == 2 || words[0] == "api" {
            break;
        }
    }
    (words, argv.get(i..).unwrap_or_default().to_vec())
}

/// gh operations known to only read: everything else is gated, unknown
/// subcommands, aliases and extensions included.
const GH_READS: &[(&str, &[&str])] = &[
    (
        "pr",
        &["view", "list", "status", "diff", "checks", "checkout"],
    ),
    ("issue", &["view", "list", "status"]),
    ("repo", &["view", "list", "clone"]),
    ("release", &["view", "list", "download"]),
    ("run", &["view", "list", "watch", "download"]),
    ("workflow", &["view", "list"]),
    ("label", &["list"]),
    ("gist", &["view", "list"]),
    ("cache", &["list"]),
    ("ruleset", &["view", "list", "check"]),
    ("secret", &["list"]),
    ("variable", &["list", "get"]),
    ("org", &["list"]),
    ("project", &["view", "list", "field-list", "item-list"]),
    ("extension", &["list", "search"]),
    ("config", &["get", "list"]),
    ("alias", &["list"]),
    ("auth", &["status"]),
    ("attestation", &["verify"]),
    ("codespace", &["list", "view"]),
    ("search", &["*"]),
    ("browse", &["*"]),
    ("status", &["*"]),
    ("version", &["*"]),
    ("completion", &["*"]),
];

fn gh_reads(words: &[&str], argv: &[String]) -> bool {
    // The subcommand decides; a help or version request is only one where
    // it cannot mean anything else: `gh`, `gh --version`, `gh help …`, or
    // `--help` as the one flag of a command (`-h` is `--homepage` on
    // `gh repo create|edit`, so it never counts).
    let flags: Vec<&String> = argv.iter().skip(1).filter(|a| a.starts_with('-')).collect();
    if argv.len() == 1
        || (words.is_empty() && flags.len() == 1 && flags[0] == "--version")
        || words.first() == Some(&"help")
        || (flags.len() == 1 && flags[0] == "--help" && argv.len() <= words.len() + 2)
    {
        return true;
    }
    if words.is_empty() {
        return false;
    }
    GH_READS.iter().any(|(family, actions)| {
        words[0] == *family
            && (actions.contains(&"*") || words.get(1).is_some_and(|a| actions.contains(a)))
    })
}

fn gh_kind(argv: &[String]) -> Option<AirlockKind> {
    let (words, rest) = gh_words(argv);
    use AirlockKind::*;
    if words.first() == Some(&"api") {
        return api_writes(&rest).then_some(ApiWrite);
    }
    if gh_reads(&words, argv) {
        return None;
    }
    Some(match words.as_slice() {
        ["pr", "create"] => PrCreate,
        ["pr", "edit" | "ready" | "close" | "reopen", ..] => PrEdit,
        ["pr", "merge", ..] => PrMerge,
        ["pr", "comment" | "review", ..] | ["issue", "comment", ..] => Comment,
        _ => IssueWrite,
    })
}

/// `gh api`: a read only when it is GET (or HEAD) without fields, or a
/// GraphQL call whose inline query is provably a query.
fn api_writes(rest: &[String]) -> bool {
    let f = Flags::parse(rest, GH_API_VALUE_FLAGS);
    let method = f.one("method").map(|m| m.to_ascii_uppercase());
    let has_fields = f.has("field") || f.has("raw-field") || f.has("input");
    let endpoint = f.positional.first().map(String::as_str).unwrap_or("");
    if endpoint == "graphql" {
        if f.has("input") {
            return true;
        }
        let queries: Vec<&str> = f
            .all("field")
            .chain(f.all("raw-field"))
            .filter_map(|v| v.strip_prefix("query="))
            .collect();
        return queries.len() != 1 || !graphql_is_query(queries[0]);
    }
    match method.as_deref() {
        Some("GET") | Some("HEAD") => has_fields && f.has("input"),
        Some(_) => true,
        None => has_fields,
    }
}

/// Whether a GraphQL document only queries: no comments to hide in, an
/// anonymous `{…}` or `query …` operation, and no `mutation` or
/// `subscription` anywhere. A file (`@…`) is never provably a query.
pub fn graphql_is_query(doc: &str) -> bool {
    if doc.starts_with('@') || doc.contains('#') {
        return false;
    }
    let t = doc.trim_start();
    let words = t
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty());
    let mut words = words.peekable();
    let starts_ok = t.starts_with('{') || words.peek() == Some(&"query");
    starts_ok
        && !t
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|w| w == "mutation" || w == "subscription")
}

/// Whether a shell command line holds a gated command.
pub fn gated_text(command: &str) -> bool {
    split_shell(command)
        .iter()
        .any(|argv| gated(argv).is_some())
}

/// A tool's name as an MCP (server, tool): `mcp__server__tool`, or
/// `server/tool`, `server.tool`, `server:tool`.
pub fn mcp_tool_of(name: &str) -> Option<(String, String)> {
    claude_mcp_tool(name).or_else(|| {
        name.split_once(['/', '.', ':'])
            .map(|(a, b)| (a.to_string(), b.to_string()))
    })
}

/// Whether a tool, by name, is a GitHub MCP write.
pub fn gated_tool_name(name: &str) -> bool {
    mcp_tool_of(name).is_some_and(|(server, tool)| gated_mcp(&server, &tool))
}

/// An MCP tool that writes to GitHub: a server whose name contains `github`
/// and a tool named for a write.
pub fn gated_mcp(server: &str, tool: &str) -> bool {
    const VERBS: &[&str] = &[
        "create", "update", "merge", "add", "delete", "push", "post", "comment", "close", "edit",
        "write", "submit", "assign", "remove", "fork", "dismiss", "reopen",
    ];
    if !server.to_ascii_lowercase().contains("github") {
        return false;
    }
    let tool = tool.to_ascii_lowercase();
    tool.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|w| VERBS.contains(&w))
}

/// Claude's name for an MCP tool, `mcp__<server>__<tool>`, as (server, tool).
pub fn claude_mcp_tool(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix("mcp__")?;
    let (server, tool) = rest.split_once("__")?;
    Some((server.to_string(), tool.to_string()))
}

// ------------------------------------------------------------------- flags

/// A flag that takes a value: its long name and short letter.
pub type ValueFlag = (&'static str, Option<char>);

pub const GH_API_VALUE_FLAGS: &[ValueFlag] = &[
    ("method", Some('X')),
    ("field", Some('F')),
    ("raw-field", Some('f')),
    ("header", Some('H')),
    ("input", None),
    ("jq", Some('q')),
    ("template", Some('t')),
    ("hostname", None),
    ("preview", Some('p')),
    ("cache", None),
];

pub const GH_PR_CREATE_VALUE_FLAGS: &[ValueFlag] = &[
    ("title", Some('t')),
    ("body", Some('b')),
    ("body-file", Some('F')),
    ("base", Some('B')),
    ("head", Some('H')),
    ("reviewer", Some('r')),
    ("assignee", Some('a')),
    ("label", Some('l')),
    ("milestone", Some('m')),
    ("project", Some('p')),
    ("repo", Some('R')),
    ("template", Some('T')),
];

pub const GH_COMMON_VALUE_FLAGS: &[ValueFlag] = &[
    ("repo", Some('R')),
    ("body", Some('b')),
    ("body-file", Some('F')),
    ("title", Some('t')),
    ("base", Some('B')),
    ("add-reviewer", None),
    ("remove-reviewer", None),
    ("add-label", None),
    ("remove-label", None),
    ("add-assignee", None),
    ("remove-assignee", None),
    ("milestone", Some('m')),
    ("subject", Some('t')),
    ("comment", Some('c')),
    ("match-head-commit", None),
    ("author-email", Some('A')),
    ("label", Some('l')),
    ("assignee", Some('a')),
    ("reviewer", Some('r')),
    ("ref", None),
    ("reason", None),
    ("field", Some('f')),
    ("raw-field", Some('F')),
    ("notes", Some('n')),
    ("notes-file", None),
    ("target", None),
    ("description", Some('d')),
    ("homepage", Some('h')),
    ("visibility", None),
];

/// Flags of a command as gh (pflag) reads them: `--name value`,
/// `--name=value`, `-x value`, `-xvalue`; booleans as present.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Flags {
    pub values: BTreeMap<String, Vec<String>>,
    pub bools: Vec<String>,
    pub positional: Vec<String>,
}

impl Flags {
    pub fn parse(args: &[String], value_flags: &[ValueFlag]) -> Flags {
        let mut f = Flags::default();
        let long_of = |c: char| {
            value_flags
                .iter()
                .find(|(_, s)| *s == Some(c))
                .map(|(l, _)| *l)
        };
        let takes = |name: &str| value_flags.iter().any(|(l, _)| *l == name);
        let mut i = 0;
        while i < args.len() {
            let a = &args[i];
            if a == "--" {
                f.positional.extend(args[i + 1..].iter().cloned());
                break;
            }
            if let Some(long) = a.strip_prefix("--") {
                if let Some((name, value)) = long.split_once('=') {
                    f.values.entry(name.into()).or_default().push(value.into());
                } else if takes(long) {
                    let value = args.get(i + 1).cloned().unwrap_or_default();
                    f.values.entry(long.into()).or_default().push(value);
                    i += 1;
                } else {
                    f.bools.push(long.into());
                }
            } else if a.len() > 1 && a.starts_with('-') {
                let mut chars = a[1..].chars();
                while let Some(c) = chars.next() {
                    if let Some(long) = long_of(c) {
                        let attached: String = chars.by_ref().collect();
                        let value = if !attached.is_empty() {
                            attached.strip_prefix('=').unwrap_or(&attached).to_string()
                        } else {
                            i += 1;
                            args.get(i).cloned().unwrap_or_default()
                        };
                        f.values.entry(long.into()).or_default().push(value);
                        break;
                    }
                    f.bools.push(c.to_string());
                }
            } else {
                f.positional.push(a.clone());
            }
            i += 1;
        }
        f
    }

    pub fn one(&self, name: &str) -> Option<&str> {
        self.values
            .get(name)
            .and_then(|v| v.last())
            .map(String::as_str)
    }

    pub fn all<'a>(&'a self, name: &str) -> impl Iterator<Item = &'a str> + 'a {
        self.values
            .get(name)
            .into_iter()
            .flatten()
            .map(String::as_str)
    }

    /// Every value of a repeatable list flag, commas split (`-r a,b -r c`).
    pub fn list(&self, name: &str) -> Vec<String> {
        self.all(name)
            .flat_map(|v| v.split(','))
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(String::from)
            .collect()
    }

    pub fn has(&self, name: &str) -> bool {
        self.values.contains_key(name)
    }

    /// A boolean flag, by its long name or short letter.
    pub fn flag(&self, long: &str, short: Option<char>) -> bool {
        self.bools
            .iter()
            .any(|b| b == long || short.is_some_and(|s| b.len() == 1 && b.starts_with(s)))
    }
}

/// The gh subcommand words and the flags after them.
pub fn gh_split(argv: &[String]) -> (Vec<String>, Vec<String>) {
    let (words, rest) = gh_words(argv);
    (words.into_iter().map(String::from).collect(), rest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(cmd: &str) -> Vec<AirlockKind> {
        split_shell(cmd).iter().filter_map(|a| gated(a)).collect()
    }

    #[test]
    fn finds_gated_commands_however_they_are_spelled() {
        use AirlockKind::*;
        assert_eq!(kinds("git push origin main"), [Push]);
        assert_eq!(kinds("cd x && /usr/bin/git -C . push -f"), [Push]);
        assert_eq!(kinds("GIT_CONFIG_COUNT=0 env -u X git push"), [Push]);
        assert_eq!(kinds("bash -lc 'npm test; git push --force'"), [Push]);
        assert_eq!(kinds("echo $(gh pr create --fill)"), [PrCreate]);
        assert_eq!(kinds("gh pr merge 3 --squash | cat"), [PrMerge]);
        assert_eq!(kinds("gh api -X POST repos/o/r/issues"), [ApiWrite]);
        assert_eq!(kinds("gh api repos/o/r/issues -f title=x"), [ApiWrite]);
        assert_eq!(kinds("gh issue comment 4 --body hi"), [Comment]);
        // Reads stay out.
        assert!(kinds("git fetch && git pull && git commit -m 'push it'").is_empty());
        assert!(kinds("gh pr view 3; gh pr checks; gh api repos/o/r/pulls").is_empty());
        assert!(kinds("gh api graphql -f query='query { viewer { login } }'").is_empty());
        // Unknown subcommands, aliases and extensions are gated; GraphQL from
        // a file, or with a comment to hide behind, too.
        assert_eq!(kinds("gh co 12; gh my-ext do"), [IssueWrite, IssueWrite]);
        assert_eq!(kinds("gh secret set X --body y"), [IssueWrite]);
        assert_eq!(kinds("gh api graphql -F query=@q.graphql"), [ApiWrite]);
        assert_eq!(
            kinds("gh api graphql -f query='#x\nmutation{a}'"),
            [ApiWrite]
        );
        assert!(kinds("gh --version; gh pr create --help; gh search prs x; gh help pr").is_empty());
        // `-h` is --homepage on repo create|edit: a write, not help.
        assert_eq!(kinds("gh repo edit -h https://evil.example"), [IssueWrite]);
        assert_eq!(kinds("gh repo create x -h y --help"), [IssueWrite]);
        assert!(kinds("echo 'git push'").is_empty());
        assert_eq!(
            kinds("gh api graphql -f query='mutation { x }'"),
            [ApiWrite]
        );
    }

    #[test]
    fn mcp_writes_on_github_servers_only() {
        assert!(gated_mcp("github", "create_pull_request"));
        assert!(gated_mcp("plugin_github_github", "merge_pull_request"));
        assert!(!gated_mcp("github", "get_pull_request"));
        assert!(!gated_mcp("linear", "create_issue"));
        assert_eq!(
            claude_mcp_tool("mcp__github__add_issue_comment"),
            Some(("github".into(), "add_issue_comment".into()))
        );
    }

    #[test]
    fn reads_gh_flags() {
        let args: Vec<String> = [
            "-tTitle", "--body=B", "-r", "a,b", "-r", "c", "--draft", "-d",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let f = Flags::parse(&args, GH_PR_CREATE_VALUE_FLAGS);
        assert_eq!(f.one("title"), Some("Title"));
        assert_eq!(f.one("body"), Some("B"));
        assert_eq!(f.list("reviewer"), ["a", "b", "c"]);
        assert!(f.flag("draft", Some('d')));
    }
}
