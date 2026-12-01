// Cards in Teams messages (Adaptive Cards, hero and thumbnail cards) as React elements. A card is
// someone else's JSON: it is read with own-property lookups only (a key named "constructor" or
// "__proto__" finds nothing of Object's), every string is rendered as text (markdown-lite for
// bold, italic and links, never HTML), links open outside Aura when they are http(s) or mailto,
// and depth, element count and text length are capped. What it does not know it says so, with
// "Open in Teams".
import { Fragment, type ReactNode } from "react";
import clsx from "clsx";
import { openExternal } from "@aura/host";
import { safeHref } from "./html";

/** How a card shows an image: Teams-hosted ones through the daemon half, others as a link. */
export type ImageRenderer = (url: string | null, alt: string, size: CardImageSize) => ReactNode;
export type CardImageSize = "small" | "medium" | "large" | "auto";

export interface CardContext {
  image: ImageRenderer;
  /** The chat's Teams link, for what can only be done there. */
  teamsUrl: string | null;
}

export const MAX_CARD_DEPTH = 12;
export const MAX_CARD_ELEMENTS = 400;
export const MAX_TEXT = 4000;
/** Cards bigger than this (as JSON) are not rendered. */
export const MAX_CARD_JSON = 256 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const own = (o: Obj, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
const str = (o: Obj, k: string): string | null => {
  const v = own(o, k);
  return typeof v === "string" ? v.slice(0, MAX_TEXT) : null;
};
const list = (o: Obj, k: string): unknown[] => {
  const v = own(o, k);
  return Array.isArray(v) ? v : [];
};
const oneOf = <T extends string>(v: string | null, allowed: readonly T[], fallback: T): T => {
  const lower = v?.toLowerCase();
  return (allowed as readonly string[]).includes(lower ?? "") ? (lower as T) : fallback;
};

/** A card's JSON (a string from Graph, or already parsed); null when it is not one. */
export function parseCard(content: unknown): Obj | null {
  if (typeof content === "string") {
    if (content.length > MAX_CARD_JSON) return null;
    try {
      const v = JSON.parse(content) as unknown;
      return isObj(v) ? v : null;
    } catch {
      return null;
    }
  }
  return isObj(content) ? content : null;
}

// ---- markdown-lite: **bold**, *italic* / _italic_, [text](url), line breaks ----

const INLINE = /\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(?<![\w*])\*([^*\n]+)\*(?![\w*])|(?<![\w_])_([^_\n]+)_(?![\w_])/g;

function link(href: string | null, text: ReactNode, key: number | string): ReactNode {
  if (!href) return <Fragment key={key}>{text}</Fragment>;
  return (
    <a key={key} href={href} rel="noopener noreferrer" target="_blank" title={href} onClick={(e) => {
      e.preventDefault();
      void openExternal(href);
    }}>{text}</a>
  );
}

/** Text with Adaptive Cards' markdown subset; anything else stays literal text. */
export function markdownLite(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  text.split(/\r?\n/).forEach((line, li) => {
    if (li > 0) out.push(<br key={`br${li}`} />);
    let last = 0;
    let n = 0;
    for (const m of line.matchAll(INLINE)) {
      const at = m.index ?? 0;
      if (at > last) out.push(line.slice(last, at));
      const key = `${li}.${n++}`;
      if (m[1] !== undefined) out.push(<strong key={key}>{m[1]}</strong>);
      else if (m[2] !== undefined) out.push(link(safeHref(m[3]), m[2], key));
      else out.push(<em key={key}>{m[4] ?? m[5]}</em>);
      last = at + m[0].length;
    }
    if (last < line.length) out.push(line.slice(last));
  });
  return out;
}

// ---- Adaptive Cards ----

interface Walk {
  ctx: CardContext;
  count: number;
  /** Something in the card only Teams can show or do: the card ends with one "Open in Teams". */
  needsTeams: boolean;
}

function unsupported(w: Walk, what?: string): ReactNode {
  w.needsTeams = true;
  return <p className="teams-card-unsupported">Unsupported card content{what ? ` (${what})` : ""}</p>;
}

/** The card's last line when part of it only works in Teams. */
function teamsFooter(w: Walk): ReactNode {
  const href = safeHref(w.ctx.teamsUrl);
  return w.needsTeams && href ? <p className="teams-card-footer">{link(href, "Open in Teams", "teams")}</p> : null;
}

const SIZES = ["small", "default", "medium", "large", "extralarge"] as const;
const WEIGHTS = ["lighter", "default", "bolder"] as const;
const COLORS = ["default", "dark", "light", "accent", "good", "warning", "attention"] as const;
const ALIGN = ["left", "center", "right"] as const;
const STYLES = ["default", "emphasis", "good", "attention", "warning", "accent"] as const;

function textClasses(o: Obj) {
  return clsx(
    `teams-card-size-${oneOf(str(o, "size"), SIZES, "default")}`,
    `teams-card-weight-${oneOf(str(o, "weight"), WEIGHTS, "default")}`,
    `teams-card-color-${oneOf(str(o, "color"), COLORS, "default")}`,
    `teams-card-align-${oneOf(str(o, "horizontalAlignment"), ALIGN, "left")}`,
    own(o, "isSubtle") === true && "teams-card-subtle",
  );
}

function elements(items: unknown[], w: Walk, depth: number): ReactNode[] {
  return items.map((item, i) => <Fragment key={i}>{element(item, w, depth)}</Fragment>);
}

function element(item: unknown, w: Walk, depth: number): ReactNode {
  if (!isObj(item)) return null;
  if (depth > MAX_CARD_DEPTH || ++w.count > MAX_CARD_ELEMENTS) return depth > MAX_CARD_DEPTH ? unsupported(w, "nested too deep") : null;
  if (own(item, "isVisible") === false) return null;
  const type = str(item, "type");
  const render = type ? ELEMENTS.get(type) : undefined;
  if (render) return render(item, w, depth);
  // The spec's own fallback: another element, or "drop".
  const fallback = own(item, "fallback");
  if (fallback === "drop") return null;
  if (isObj(fallback)) return element(fallback, w, depth + 1);
  return unsupported(w, type ?? undefined);
}

function imageSize(o: Obj): CardImageSize {
  return oneOf(str(o, "size"), ["small", "medium", "large", "auto"] as const, "auto");
}

const ELEMENTS = new Map<string, (o: Obj, w: Walk, depth: number) => ReactNode>([
  ["TextBlock", (o) => {
    const text = str(o, "text") ?? "";
    return <div className={clsx("teams-card-text", textClasses(o), own(o, "wrap") !== true && "teams-card-nowrap")}>{markdownLite(text)}</div>;
  }],
  ["RichTextBlock", (o, w) => (
    <div className={clsx("teams-card-text", `teams-card-align-${oneOf(str(o, "horizontalAlignment"), ALIGN, "left")}`)}>
      {list(o, "inlines").slice(0, MAX_CARD_ELEMENTS).map((run, i) => {
        if (typeof run === "string") return <Fragment key={i}>{run.slice(0, MAX_TEXT)}</Fragment>;
        if (!isObj(run) || str(run, "type") !== "TextRun" || ++w.count > MAX_CARD_ELEMENTS) return null;
        const text = str(run, "text") ?? "";
        const cls = clsx(textClasses(run), own(run, "italic") === true && "teams-card-italic", own(run, "strikethrough") === true && "teams-card-strike",
          own(run, "underline") === true && "teams-card-underline", own(run, "highlight") === true && "teams-card-highlight");
        const action = own(run, "selectAction");
        const href = isObj(action) && str(action, "type") === "Action.OpenUrl" ? safeHref(str(action, "url")) : null;
        return <span key={i} className={cls}>{href ? link(href, text, "a") : text}</span>;
      })}
    </div>
  )],
  ["Container", (o, w, depth) => (
    <div className={clsx("teams-card-container", `teams-card-style-${oneOf(str(o, "style"), STYLES, "default")}`)}>{elements(list(o, "items"), w, depth + 1)}</div>
  )],
  ["ColumnSet", (o, w, depth) => (
    <div className={clsx("teams-card-columns", `teams-card-style-${oneOf(str(o, "style"), STYLES, "default")}`)}>
      {list(o, "columns").map((col, i) => {
        if (!isObj(col) || ++w.count > MAX_CARD_ELEMENTS) return null;
        const width = own(col, "width");
        const style = width === "auto" ? { flex: "0 0 auto" }
          : typeof width === "number" && width > 0 ? { flex: `${Math.min(width, 100)} 1 0` }
          : typeof width === "string" && /^\d{1,4}px$/.test(width) ? { flex: `0 0 ${width}` }
          : typeof width === "string" && /^\d{1,3}$/.test(width) ? { flex: `${width} 1 0` }
          : { flex: "1 1 0" };
        return <div key={i} className="teams-card-column" style={style}>{elements(list(col, "items"), w, depth + 2)}</div>;
      })}
    </div>
  )],
  ["FactSet", (o, w) => (
    <dl className="teams-card-facts">
      {list(o, "facts").slice(0, 100).map((f, i) => {
        if (!isObj(f) || ++w.count > MAX_CARD_ELEMENTS) return null;
        return (
          <Fragment key={i}>
            <dt>{markdownLite(str(f, "title") ?? "")}</dt>
            <dd>{markdownLite(str(f, "value") ?? "")}</dd>
          </Fragment>
        );
      })}
    </dl>
  )],
  ["Image", (o, w) => <div className="teams-card-image">{w.ctx.image(str(o, "url"), str(o, "altText") ?? "", imageSize(o))}</div>],
  ["ImageSet", (o, w) => (
    <div className="teams-card-imageset">
      {list(o, "images").slice(0, 20).map((img, i) => (isObj(img) && ++w.count <= MAX_CARD_ELEMENTS
        ? <Fragment key={i}>{w.ctx.image(str(img, "url"), str(img, "altText") ?? "", oneOf(str(o, "imageSize"), ["small", "medium", "large", "auto"] as const, "medium"))}</Fragment>
        : null))}
    </div>
  )],
  ["ActionSet", (o, w) => actions(list(o, "actions"), w)],
]);

function actions(items: unknown[], w: Walk): ReactNode {
  const shown = items.filter(isObj).slice(0, 10);
  if (shown.length === 0) return null;
  const buttons = shown.map((a, i) => {
    const title = str(a, "title") ?? "Open";
    const type = str(a, "type");
    const href = type === "Action.OpenUrl" ? safeHref(str(a, "url")) : null;
    if (href) {
      return <button key={i} type="button" className="btn small teams-card-action" title={href} onClick={() => void openExternal(href)}>{title}</button>;
    }
    w.needsTeams = true;
    return <button key={i} type="button" className="btn small teams-card-action" disabled title="Only in Teams">{title}</button>;
  });
  return <div className="teams-card-actions">{buttons}</div>;
}

function AdaptiveCard({ card, ctx }: { card: Obj; ctx: CardContext }) {
  const w: Walk = { ctx, count: 0, needsTeams: false };
  // Plain calls, not components: the footer knows what the rest needed.
  const body = elements(list(card, "body"), w, 1);
  const buttons = actions(list(card, "actions"), w);
  return (
    <div className="teams-card">
      {body}
      {buttons}
      {teamsFooter(w)}
    </div>
  );
}

// ---- hero and thumbnail cards (Bot Framework) ----

function HeroCard({ card, ctx, thumbnail }: { card: Obj; ctx: CardContext; thumbnail: boolean }) {
  const title = str(card, "title");
  const subtitle = str(card, "subtitle");
  const text = str(card, "text");
  const images = list(card, "images").filter(isObj).slice(0, thumbnail ? 1 : 4);
  const actionList = list(card, "buttons").filter(isObj).slice(0, 10).map((b) => ({
    type: str(b, "type")?.toLowerCase() === "openurl" ? "Action.OpenUrl" : "Action.Submit",
    title: str(b, "title") ?? str(b, "value") ?? "Open",
    url: str(b, "value"),
  }));
  const w: Walk = { ctx, count: 0, needsTeams: false };
  const buttons = actions(actionList, w);
  return (
    <div className={clsx("teams-card", thumbnail && "teams-card-thumb")}>
      {images.length > 0 && (
        <div className="teams-card-hero-images">
          {images.map((img, i) => <Fragment key={i}>{ctx.image(str(img, "url"), str(img, "alt") ?? "", thumbnail ? "small" : "large")}</Fragment>)}
        </div>
      )}
      <div className="teams-card-hero-text">
        {title && <div className="teams-card-text teams-card-size-medium teams-card-weight-bolder">{markdownLite(title)}</div>}
        {subtitle && <div className="teams-card-text teams-card-subtle">{markdownLite(subtitle)}</div>}
        {text && <div className="teams-card-text">{markdownLite(text)}</div>}
        {buttons}
        {teamsFooter(w)}
      </div>
    </div>
  );
}

const ADAPTIVE = "application/vnd.microsoft.card.adaptive";
const HERO = "application/vnd.microsoft.card.hero";
const THUMBNAIL = "application/vnd.microsoft.card.thumbnail";

/** Whether an attachment of this content type is a card this renderer draws (others: unsupported). */
export const isCardType = (contentType: string) => contentType.startsWith("application/vnd.microsoft.card.") || contentType.startsWith("application/vnd.microsoft.teams.card.");

/** A card attachment: its content type and its content (JSON string or object). */
export function Card({ contentType, content, ctx }: { contentType: string; content: unknown; ctx: CardContext }) {
  const card = parseCard(content);
  const w: Walk = { ctx, count: 0, needsTeams: false };
  if (!card) return <div className="teams-card">{unsupported(w, "unreadable card")}{teamsFooter(w)}</div>;
  if (contentType === ADAPTIVE) return <AdaptiveCard card={card} ctx={ctx} />;
  if (contentType === HERO || contentType === THUMBNAIL) return <HeroCard card={card} ctx={ctx} thumbnail={contentType === THUMBNAIL} />;
  return <div className="teams-card">{unsupported(w)}{teamsFooter(w)}</div>;
}
