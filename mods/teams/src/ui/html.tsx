// Teams message HTML as React elements. Message bodies are other people's HTML: they are parsed
// with DOMParser (an inert document: nothing in it runs or loads) and rebuilt from an allowlist
// of tags, with no attributes at all except a link's href, and only http(s) and mailto links.
// Everything else is dropped (scripts, styles, frames, forms, SVG …) or unwrapped to its text.
// No HTML string from a message ever reaches the page.
import { createElement, type ReactNode } from "react";
import { openExternal } from "@aura/host";

/** Kept as themselves, without attributes. */
const KEEP = new Set(["p", "br", "b", "strong", "i", "em", "u", "s", "ul", "ol", "li", "code", "pre", "blockquote", "span", "div"]);
/** Kept under another name. */
const RENAME = new Map<string, string>([["strike", "s"], ["del", "s"], ["ins", "u"], ["h1", "p"], ["h2", "p"], ["h3", "p"], ["h4", "p"], ["h5", "p"], ["h6", "p"], ["tr", "div"]]);
/** Dropped with everything inside them. */
const DROP = new Set([
  "script", "style", "template", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "svg", "math", "head", "title",
  "meta", "link", "base", "form", "input", "button", "textarea", "select", "option", "audio", "video", "source", "track", "canvas", "map",
  "area", "portal", "dialog", "slot",
  // Teams' own: attachments are listed under the message from `attachments`.
  "attachment",
]);
/** Deeper than this, the rest is text: no message needs it, and it bounds the work. */
const MAX_DEPTH = 40;

/** The href when it is a link people can follow outside Aura (http, https, mailto), else null. */
export function safeHref(raw: string | null): string | null {
  if (!raw) return null;
  // Browsers ignore control characters and whitespace inside a scheme ("java\nscript:").
  const href = raw.replace(/[\u0000- \u007f-\u009f]/g, "");
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
}

function children(node: Node, depth: number): ReactNode[] {
  const out: ReactNode[] = [];
  node.childNodes.forEach((child, i) => {
    const r = build(child, depth, i);
    if (r !== null && r !== "") out.push(r);
  });
  return out;
}

function build(node: Node, depth: number, key: number): ReactNode {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  const tag = el.localName.toLowerCase();
  if (DROP.has(tag)) return null;
  if (depth >= MAX_DEPTH) return el.textContent ?? "";
  const kids = () => children(el, depth + 1);
  if (tag === "img") return createElement("span", { key, className: "teams-placeholder" }, "[image]");
  if (tag === "emoji") return el.getAttribute("alt") || el.textContent || "";
  if (tag === "at") return createElement("span", { key, className: "teams-mention" }, el.textContent ?? "");
  if (tag === "a") {
    const href = safeHref(el.getAttribute("href"));
    const content = kids();
    if (!href) return createElement("span", { key }, ...content);
    return createElement("a", {
      key,
      href,
      rel: "noopener noreferrer",
      target: "_blank",
      title: href,
      onClick: (e: { preventDefault(): void }) => {
        e.preventDefault();
        void openExternal(href);
      },
    }, ...(content.length ? content : [href]));
  }
  if (tag === "td" || tag === "th") return createElement("span", { key }, ...kids(), " ");
  if (tag === "hr") return createElement("br", { key });
  // Sets and Maps only: a tag named "constructor" or "__proto__" must not find Object's own.
  const name = KEEP.has(tag) ? tag : RENAME.get(tag);
  if (name === "br") return createElement("br", { key });
  // Anything else (font, table, section, custom tags …) is unwrapped: its text stays.
  if (!name) return createElement("span", { key }, ...kids());
  return createElement(name, { key }, ...kids());
}

/** A Teams message body as React nodes; `html` false: plain text with its line breaks. */
export function renderBody(content: string, html: boolean): ReactNode {
  if (!html) return content;
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${content}`, "text/html");
  return children(doc.body, 0);
}
