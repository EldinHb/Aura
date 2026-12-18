//! Conditional blocks in the prompts the user writes:
//! `{{#if orchestrator}}…{{/if}}` keeps its text only for an orchestrator,
//! `{{#unless load_balancer}}…{{/unless}}` only while the load balancer is
//! off. `{{else}}` inside a block starts the text kept when it does not
//! hold. Blocks nest, up to [`MAX_DEPTH`] deep. A tag alone on its line takes
//! the line with it, and a block that drops out takes a blank line with it,
//! so it leaves no gap behind. Fenced code blocks are left alone.
//!
//! A tag sits on one line and holds no `{{`. Anything that looks like a tag
//! but is not one, a block with a condition Aura does not know or cannot
//! read, a tag that opens or closes nothing, an `{{else}}` outside a block
//! or a second one in it, and blocks nested too deep all
//! stay in the prompt as written, and [`evaluate`] names them.
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ops::Range;
use ts_rs::TS;

/// How deep blocks may nest; deeper ones are left as written.
pub const MAX_DEPTH: usize = 16;

/// What the conditions of a prompt are evaluated against: the session the
/// agent starts for.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct PromptContext {
    /// `orchestrator`: the session orchestrates workers (feature owners too).
    pub orchestrator: bool,
    /// `worker`: an orchestrator started the session.
    pub worker: bool,
    /// `feature_owner`: the session owns a feature.
    pub feature_owner: bool,
    /// `load_balancer`: Aura's load balancer is on.
    pub load_balancer: bool,
    /// `agent=<key>`: the agent's key, `claude`, `codex` or `acp:<agent id>`
    /// (see [`super::agent_key`]). An ACP agent matches its id alone too.
    pub agent: String,
}

/// What Aura makes of a block's condition.
enum Cond {
    Known,
    /// Reads like a condition, but not one Aura knows.
    Unknown,
    /// Not a condition at all, such as an empty or odd agent key.
    Malformed,
}

fn is_ident(s: &str) -> bool {
    s.chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn classify(cond: &str) -> Cond {
    match cond {
        "orchestrator" | "worker" | "feature_owner" | "load_balancer" => Cond::Known,
        c => match c.strip_prefix("agent=") {
            Some(key)
                if key
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
                    && key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c)) =>
            {
                Cond::Known
            }
            Some(_) => Cond::Malformed,
            None if is_ident(c) => Cond::Unknown,
            None => Cond::Malformed,
        },
    }
}

impl PromptContext {
    /// Whether `cond` holds; `None` when it is no condition Aura knows.
    fn holds(&self, cond: &str) -> Option<bool> {
        if !matches!(classify(cond), Cond::Known) {
            return None;
        }
        Some(match cond {
            "orchestrator" => self.orchestrator,
            "worker" => self.worker,
            "feature_owner" => self.feature_owner,
            "load_balancer" => self.load_balancer,
            c => {
                let key = c.strip_prefix("agent=").unwrap_or_default();
                key == self.agent || self.agent.strip_prefix("acp:") == Some(key)
            }
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    If,
    Unless,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::If => "if",
            Kind::Unless => "unless",
        }
    }
}

enum Node {
    Text(Range<usize>),
    Block {
        kind: Kind,
        cond: String,
        /// The whole block, tags included, as written.
        span: Range<usize>,
        body: Vec<Node>,
        /// After `{{else}}`: kept when the condition does not hold.
        otherwise: Option<Vec<Node>>,
    },
}

enum Tag {
    Open(Kind, String),
    Else,
    Close(Kind),
}

/// The tag between `{{` and `}}`, if `inner` is one.
fn tag(inner: &str) -> Option<Tag> {
    if inner.contains("{{") {
        return None;
    }
    let open = |rest: &str, kind| {
        let cond = rest.trim();
        (rest.starts_with(' ') && !cond.is_empty()).then(|| Tag::Open(kind, cond.to_string()))
    };
    if let Some(rest) = inner.strip_prefix("#if") {
        open(rest, Kind::If)
    } else if let Some(rest) = inner.strip_prefix("#unless") {
        open(rest, Kind::Unless)
    } else {
        match inner.trim_end() {
            "else" => Some(Tag::Else),
            "/if" => Some(Tag::Close(Kind::If)),
            "/unless" => Some(Tag::Close(Kind::Unless)),
            _ => None,
        }
    }
}

/// The fence a line opens or closes, as (character, length), when it is one.
fn fence(line: &str) -> Option<(char, usize)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    let rest = &line[indent..];
    let c = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let n = rest.chars().take_while(|x| *x == c).count();
    (indent <= 3 && n >= 3).then_some((c, n))
}

struct Frame {
    kind: Kind,
    cond: String,
    start: usize,
    body_start: usize,
    nodes: Vec<Node>,
    /// The nodes before `{{else}}`, once the block has one.
    before_else: Option<Vec<Node>>,
}

struct Parser {
    root: Vec<Node>,
    stack: Vec<Frame>,
    warnings: Vec<String>,
    seen: HashSet<String>,
    /// Opening tags past [`MAX_DEPTH`] not yet closed: their blocks are text.
    too_deep: usize,
    /// Where the text not yet in a node starts.
    cursor: usize,
}

impl Parser {
    fn warn(&mut self, w: String) {
        if self.seen.insert(w.clone()) {
            self.warnings.push(w);
        }
    }

    fn nodes(&mut self) -> &mut Vec<Node> {
        self.stack
            .last_mut()
            .map_or(&mut self.root, |f| &mut f.nodes)
    }

    fn text_to(&mut self, end: usize) {
        if end > self.cursor {
            let r = self.cursor..end;
            self.nodes().push(Node::Text(r));
        }
        self.cursor = end;
    }

    fn tag(&mut self, span: Range<usize>, tag: Tag) {
        self.text_to(span.start);
        let deep = self.too_deep > 0 || self.stack.len() >= MAX_DEPTH;
        match tag {
            Tag::Open(..) if deep => {
                self.warn(format!(
                    "blocks nested deeper than {MAX_DEPTH} are left as written"
                ));
                self.too_deep += 1;
                return;
            }
            Tag::Close(_) if self.too_deep > 0 => {
                self.too_deep -= 1;
                return;
            }
            Tag::Else if deep => return,
            Tag::Else => match self.stack.last_mut() {
                Some(f) if f.before_else.is_none() => {
                    f.before_else = Some(std::mem::take(&mut f.nodes));
                }
                Some(f) => {
                    let w = format!(
                        "`{{{{#{} {}}}}}` has more than one `{{{{else}}}}`: the extra one is left as written",
                        f.kind.name(),
                        f.cond
                    );
                    self.warn(w);
                    return;
                }
                None => {
                    self.warn("`{{else}}` is outside any block: left as written".into());
                    return;
                }
            },
            Tag::Open(kind, cond) => {
                match classify(&cond) {
                    Cond::Known => {}
                    Cond::Unknown => self.warn(format!(
                        "unknown condition `{cond}`: the block is left as written"
                    )),
                    Cond::Malformed => self.warn(format!(
                        "`{cond}` is not a condition: the block is left as written"
                    )),
                }
                self.stack.push(Frame {
                    kind,
                    cond,
                    start: span.start,
                    body_start: span.end,
                    nodes: vec![],
                    before_else: None,
                });
            }
            Tag::Close(kind) if self.stack.last().is_some_and(|f| f.kind == kind) => {
                let f = self.stack.pop().expect("checked above");
                let (body, otherwise) = match f.before_else {
                    Some(before) => (before, Some(f.nodes)),
                    None => (f.nodes, None),
                };
                self.nodes().push(Node::Block {
                    kind,
                    cond: f.cond,
                    span: f.start..span.end,
                    body,
                    otherwise,
                });
            }
            Tag::Close(kind) => {
                self.warn(format!("`{{{{/{}}}}}` closes no block", kind.name()));
                return;
            }
        }
        self.cursor = span.end;
    }

    /// The tags on one line starting at `at`, outside fenced code.
    fn line(&mut self, at: usize, line: &str) {
        let content = line.trim_end_matches(['\n', '\r']);
        let mut i = 0;
        // The next `}}` at or after where it was last looked for; `Some(None)`
        // when the line has none left.
        let mut close: Option<Option<usize>> = None;
        // Only blanks so far on the line: a tag may still be alone on it.
        let mut blank_before = true;
        while let Some(k) = content[i..].find("{{") {
            let open = i + k;
            blank_before = blank_before && content[i..open].trim().is_empty();
            let after = &content[open + 2..];
            if !["#if", "#unless", "/if", "/unless", "else"]
                .iter()
                .any(|t| after.starts_with(t))
            {
                blank_before = false;
                i = open + 2;
                continue;
            }
            // Once a line has no `}}` left, the rest of it is not searched again.
            let end = match close {
                Some(None) => None,
                Some(Some(c)) if c >= open + 2 => Some(c),
                _ => content[open + 2..].find("}}").map(|c| c + open + 2),
            };
            close = Some(end);
            let parsed = end.and_then(|e| tag(&content[open + 2..e]).map(|t| (e, t)));
            let Some((end, t)) = parsed else {
                let excerpt: String = content[open..].chars().take(40).collect();
                self.warn(format!("`{excerpt}` is not a valid tag: left as written"));
                blank_before = false;
                i = open + 2;
                continue;
            };
            let standalone = blank_before && content[end + 2..].trim().is_empty();
            blank_before = false;
            let span = if standalone {
                at..at + line.len()
            } else {
                at + open..at + end + 2
            };
            self.tag(span, t);
            i = end + 2;
        }
    }
}

fn parse(src: &str) -> (Vec<Node>, Vec<String>) {
    let mut p = Parser {
        root: vec![],
        stack: vec![],
        warnings: vec![],
        seen: HashSet::new(),
        too_deep: 0,
        cursor: 0,
    };
    let mut fenced: Option<(char, usize)> = None;
    let mut at = 0;
    for line in src.split_inclusive('\n') {
        match (fenced, fence(line)) {
            (None, Some(f)) => fenced = Some(f),
            (Some((c, n)), Some((c2, n2)))
                if c == c2 && n2 >= n && line.trim().chars().all(|x| x == c) =>
            {
                fenced = None
            }
            (None, None) if line.contains("{{") => p.line(at, line),
            _ => {}
        }
        at += line.len();
    }
    p.text_to(src.len());
    // Unclosed blocks stay as written: their opening tag is text.
    while let Some(f) = p.stack.pop() {
        p.warn(format!(
            "`{{{{#{} {}}}}}` is not closed with `{{{{/{}}}}}`",
            f.kind.name(),
            f.cond,
            f.kind.name()
        ));
        let parent = p.nodes();
        parent.push(Node::Text(f.start..f.body_start));
        // Its `{{else}}` was consumed as a tag; what came after still shows.
        parent.extend(f.before_else.into_iter().flatten());
        parent.extend(f.nodes);
    }
    (p.root, p.warnings)
}

struct Out {
    text: String,
    /// A block just dropped out: the blank line it leaves goes too.
    dropped: bool,
}

impl Out {
    fn push(&mut self, s: &str) {
        let s = if self.dropped && (self.text.is_empty() || self.text.ends_with("\n\n")) {
            s.trim_start_matches('\n')
        } else {
            s
        };
        if !s.is_empty() {
            self.dropped = false;
        }
        self.text.push_str(s);
    }
}

fn render(nodes: &[Node], src: &str, ctx: &PromptContext, out: &mut Out) {
    for n in nodes {
        match n {
            Node::Text(r) => out.push(&src[r.clone()]),
            Node::Block {
                kind,
                cond,
                span,
                body,
                otherwise,
            } => match ctx.holds(cond) {
                None => out.push(&src[span.clone()]),
                Some(holds) if holds == (*kind == Kind::If) => render(body, src, ctx, out),
                Some(_) => match otherwise {
                    Some(other) if !other.is_empty() => render(other, src, ctx, out),
                    _ => out.dropped = true,
                },
            },
        }
    }
}

/// `text` with its conditional blocks evaluated for `ctx`, and what was left
/// as written and why. Text without blocks comes back unchanged.
pub fn evaluate(text: &str, ctx: &PromptContext) -> (String, Vec<String>) {
    if !text.contains("{{") {
        return (text.to_string(), vec![]);
    }
    let (nodes, warnings) = parse(text);
    let mut out = Out {
        text: String::with_capacity(text.len()),
        dropped: false,
    };
    render(&nodes, text, ctx, &mut out);
    (out.text, warnings)
}

/// `text` with its conditional blocks evaluated for `ctx`.
pub fn apply(text: &str, ctx: &PromptContext) -> String {
    evaluate(text, ctx).0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(text: &str) -> Vec<String> {
        evaluate(text, &PromptContext::default()).1
    }

    fn ctx(orchestrator: bool, load_balancer: bool) -> PromptContext {
        PromptContext {
            orchestrator,
            load_balancer,
            agent: "claude".into(),
            ..Default::default()
        }
    }

    #[test]
    fn text_without_blocks_is_left_alone() {
        for text in [
            "",
            "Plain rule.\n\n\n\nWith blank lines.",
            "Started as {{agent}} with `{{model}}`.",
            "Braces {{ but no tag }} and {{#each x}}.",
        ] {
            assert_eq!(apply(text, &ctx(true, true)), text);
            assert!(check(text).is_empty(), "{text}");
        }
    }

    #[test]
    fn if_and_unless_keep_their_text_when_they_hold() {
        let text = "A {{#if orchestrator}}orch{{/if}} {{#unless orchestrator}}plain{{/unless}} B";
        assert_eq!(apply(text, &ctx(true, false)), "A orch  B");
        assert_eq!(apply(text, &ctx(false, false)), "A  plain B");
    }

    #[test]
    fn blocks_nest() {
        let text = "Rule A.\n\n{{#if orchestrator}}\nWhen orchestrating:\n{{#unless load_balancer}}\nAsk the user which model to use.\n{{/unless}}\nReport back.\n{{/if}}\n\nRule C.";
        assert_eq!(
            apply(text, &ctx(true, false)),
            "Rule A.\n\nWhen orchestrating:\nAsk the user which model to use.\nReport back.\n\nRule C."
        );
        assert_eq!(
            apply(text, &ctx(true, true)),
            "Rule A.\n\nWhen orchestrating:\nReport back.\n\nRule C."
        );
        // A dropped block leaves one blank line, not three.
        assert_eq!(apply(text, &ctx(false, false)), "Rule A.\n\nRule C.");
        assert!(check(text).is_empty());
    }

    #[test]
    fn else_keeps_its_text_when_the_condition_does_not_hold() {
        let text = "{{#if orchestrator}}\nOrchestrate.\n{{else}}\nDo the work.\n{{/if}}\n{{#unless load_balancer}}ask{{else}}pick{{/unless}}";
        assert_eq!(apply(text, &ctx(true, false)), "Orchestrate.\nask");
        assert_eq!(apply(text, &ctx(false, true)), "Do the work.\npick");
        assert!(check(text).is_empty());
        let stray = "A {{else}} B {{#if worker}}x{{else}}y{{else}}z{{/if}}";
        assert_eq!(apply(stray, &ctx(false, false)), "A {{else}} B y{{else}}z");
        assert_eq!(check(stray).len(), 2, "{:?}", check(stray));
    }

    #[test]
    fn agent_conditions_match_the_key_or_an_acp_agents_id() {
        let text = "{{#if agent=codex}}C{{/if}}{{#if agent=gemini}}G{{/if}}{{#if agent=acp:gemini}}g{{/if}}";
        let as_agent = |agent: &str| PromptContext {
            agent: agent.into(),
            ..Default::default()
        };
        assert_eq!(apply(text, &as_agent("codex")), "C");
        assert_eq!(apply(text, &as_agent("acp:gemini")), "Gg");
        assert_eq!(apply(text, &as_agent("claude")), "");
    }

    #[test]
    fn unknown_conditions_and_unclosed_tags_stay_as_written() {
        let text = "A {{#if sunny}}out {{#if orchestrator}}x{{/if}}{{/if}} B";
        assert_eq!(apply(text, &ctx(true, false)), text);
        assert_eq!(
            check(text),
            vec!["unknown condition `sunny`: the block is left as written"]
        );
        let text = "A {{#if agent=}}x{{/if}}";
        assert_eq!(apply(text, &ctx(true, false)), text);
        assert_eq!(check(text).len(), 1);

        let unclosed = "A {{#if orchestrator}}x {{#if worker}}y{{/if}}";
        assert_eq!(
            apply(unclosed, &ctx(false, false)),
            "A {{#if orchestrator}}x "
        );
        assert_eq!(
            check(unclosed),
            vec!["`{{#if orchestrator}}` is not closed with `{{/if}}`"]
        );
        let stray = "A{{/unless}} {{#if worker}}w{{/unless}}{{/if}}";
        assert_eq!(apply(stray, &ctx(false, false)), "A{{/unless}} ");
        assert_eq!(check(stray), vec!["`{{/unless}}` closes no block"]);
    }

    #[test]
    fn blocks_nested_too_deep_stay_as_written_without_overflowing() {
        let n = 50_000;
        let text = format!(
            "{}x{}",
            "{{#if orchestrator}}".repeat(n),
            "{{/if}}".repeat(n)
        );
        let (out, warnings) = evaluate(&text, &ctx(true, false));
        let deep = n - MAX_DEPTH;
        assert_eq!(
            out,
            format!(
                "{}x{}",
                "{{#if orchestrator}}".repeat(deep),
                "{{/if}}".repeat(deep)
            )
        );
        assert_eq!(
            warnings,
            vec!["blocks nested deeper than 16 are left as written"]
        );
    }

    #[test]
    fn malformed_tags_and_fenced_code_stay_as_written() {
        for (text, warned) in [
            // A tag never spans lines, so it cannot swallow the text after it.
            ("A {{#if orchestrator\nB}} C {{/if}}", true),
            ("A {{#if {{x}}}} B", true),
            ("A {{#if agent=bad key}}B{{/if}} C", true),
            ("A {{#if}}B", true),
            ("```\n{{#if orchestrator}}x{{/if}}\n```\nB", false),
        ] {
            let (out, warnings) = evaluate(text, &ctx(false, false));
            assert_eq!(out, text);
            assert_eq!(!warnings.is_empty(), warned, "{text}: {warnings:?}");
        }
    }
}
