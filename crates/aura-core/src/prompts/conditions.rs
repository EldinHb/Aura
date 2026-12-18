//! Conditional blocks in the prompts the user writes:
//! `{{#if orchestrator}}…{{/if}}` keeps its text only for an orchestrator,
//! `{{#unless load_balancer}}…{{/unless}}` only while the load balancer is
//! off. Blocks nest. A tag alone on its line takes the line with it, so a
//! block that drops out leaves no empty line behind.
//!
//! A block with a condition Aura does not know, and a tag that is not closed,
//! stay in the prompt as written; [`check`] names them for the Prompts tab.
use serde::{Deserialize, Serialize};
use std::ops::Range;
use ts_rs::TS;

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

impl PromptContext {
    /// Whether `cond` holds; `None` when Aura does not know the condition.
    fn holds(&self, cond: &str) -> Option<bool> {
        match cond {
            "orchestrator" => Some(self.orchestrator),
            "worker" => Some(self.worker),
            "feature_owner" => Some(self.feature_owner),
            "load_balancer" => Some(self.load_balancer),
            c => {
                let key = c.strip_prefix("agent=")?.trim();
                (!key.is_empty())
                    .then(|| key == self.agent || self.agent.strip_prefix("acp:") == Some(key))
            }
        }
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
    },
}

enum Tag {
    Open(Kind, String),
    Close(Kind),
}

/// The next tag at or after `from`, with its span: widened to its whole line
/// when nothing else is on it.
fn next_tag(src: &str, mut from: usize) -> Option<(Range<usize>, Tag)> {
    loop {
        let start = from + src[from..].find("{{")?;
        let rest = &src[start + 2..];
        let end_rel = rest.find("}}");
        let parsed = end_rel.and_then(|e| {
            let inner = &rest[..e];
            let tag = if let Some(c) = inner.strip_prefix("#if ") {
                Tag::Open(Kind::If, c.trim().to_string())
            } else if let Some(c) = inner.strip_prefix("#unless ") {
                Tag::Open(Kind::Unless, c.trim().to_string())
            } else if inner.trim() == "/if" {
                Tag::Close(Kind::If)
            } else if inner.trim() == "/unless" {
                Tag::Close(Kind::Unless)
            } else {
                return None;
            };
            Some((start + 2 + e + 2, tag))
        });
        let Some((end, tag)) = parsed else {
            from = start + 2;
            continue;
        };
        let line_start = src[..start].rfind('\n').map_or(0, |i| i + 1);
        let before_blank = src[line_start..start]
            .chars()
            .all(|c| c == ' ' || c == '\t');
        let after = &src[end..];
        let line_end = after.find('\n').map_or(src.len(), |i| end + i + 1);
        let after_blank = src[end..line_end].trim().is_empty();
        let span = if before_blank && after_blank {
            line_start..line_end
        } else {
            start..end
        };
        return Some((span, tag));
    }
}

struct Frame {
    kind: Kind,
    cond: String,
    start: usize,
    body_start: usize,
    nodes: Vec<Node>,
}

fn parse(src: &str) -> (Vec<Node>, Vec<String>) {
    let mut root = vec![];
    let mut stack: Vec<Frame> = vec![];
    let mut problems = vec![];
    let mut cursor = 0;
    while let Some((span, tag)) = next_tag(src, cursor) {
        if span.start > cursor {
            stack
                .last_mut()
                .map_or(&mut root, |f| &mut f.nodes)
                .push(Node::Text(cursor..span.start));
        }
        match tag {
            Tag::Open(kind, cond) => stack.push(Frame {
                kind,
                cond,
                start: span.start,
                body_start: span.end,
                nodes: vec![],
            }),
            Tag::Close(kind) if stack.last().is_some_and(|f| f.kind == kind) => {
                let f = stack.pop().expect("checked above");
                let block = Node::Block {
                    kind,
                    cond: f.cond,
                    span: f.start..span.end,
                    body: f.nodes,
                };
                stack
                    .last_mut()
                    .map_or(&mut root, |f| &mut f.nodes)
                    .push(block);
            }
            Tag::Close(kind) => {
                problems.push(format!("`{{{{/{}}}}}` closes no block", kind.name()));
                stack
                    .last_mut()
                    .map_or(&mut root, |f| &mut f.nodes)
                    .push(Node::Text(span.clone()));
            }
        }
        cursor = span.end;
    }
    if cursor < src.len() {
        stack
            .last_mut()
            .map_or(&mut root, |f| &mut f.nodes)
            .push(Node::Text(cursor..src.len()));
    }
    // Unclosed blocks stay as written: their opening tag is text.
    while let Some(f) = stack.pop() {
        problems.push(format!(
            "`{{{{#{} {}}}}}` is not closed with `{{{{/{}}}}}`",
            f.kind.name(),
            f.cond,
            f.kind.name()
        ));
        let parent = stack.last_mut().map_or(&mut root, |p| &mut p.nodes);
        parent.push(Node::Text(f.start..f.body_start));
        parent.extend(f.nodes);
    }
    problems.reverse();
    (root, problems)
}

fn render(nodes: &[Node], src: &str, ctx: &PromptContext, out: &mut String) -> bool {
    let mut applied = false;
    for n in nodes {
        match n {
            Node::Text(r) => out.push_str(&src[r.clone()]),
            Node::Block {
                kind,
                cond,
                span,
                body,
            } => match ctx.holds(cond) {
                None => out.push_str(&src[span.clone()]),
                Some(holds) => {
                    applied = true;
                    if holds == (*kind == Kind::If) {
                        render(body, src, ctx, out);
                    }
                }
            },
        }
    }
    applied
}

/// `text` with its conditional blocks evaluated for `ctx`. Text without
/// blocks comes back unchanged. Where blocks dropped out, runs of blank lines
/// are cut to one.
pub fn apply(text: &str, ctx: &PromptContext) -> String {
    if !text.contains("{{") {
        return text.to_string();
    }
    let (nodes, _) = parse(text);
    let mut out = String::with_capacity(text.len());
    if !render(&nodes, text, ctx, &mut out) {
        return out;
    }
    let mut tidy = String::with_capacity(out.len());
    let mut newlines = 0;
    for c in out.chars() {
        newlines = if c == '\n' { newlines + 1 } else { 0 };
        if newlines <= 2 {
            tidy.push(c);
        }
    }
    tidy
}

/// What is wrong with the blocks in `text`, one line each: unknown
/// conditions and tags that open or close nothing. Empty when all is well.
pub fn check(text: &str) -> Vec<String> {
    fn unknown(nodes: &[Node], out: &mut Vec<String>) {
        let ctx = PromptContext::default();
        for n in nodes {
            if let Node::Block { cond, body, .. } = n {
                if ctx.holds(cond).is_none() {
                    let msg = format!("unknown condition `{cond}`: the block is left as written");
                    if !out.contains(&msg) {
                        out.push(msg);
                    }
                }
                unknown(body, out);
            }
        }
    }
    let (nodes, mut problems) = parse(text);
    let mut out = vec![];
    unknown(&nodes, &mut out);
    out.append(&mut problems);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(check(stray).len(), 2);
    }
}
