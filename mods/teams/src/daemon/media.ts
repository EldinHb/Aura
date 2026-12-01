// Images and attachments of Teams messages, as pure functions: the hosted images a body refers to,
// strict checks of their ids, what an image really is (by its bytes), typed attachments (cards,
// files, quoted messages) with a plain-text form for agents, and a bounded cache of fetched images.
import type {
  CardAttachment,
  CardImage,
  HostedContent,
  HostedContentParams,
  MessageAttachment,
  MessageImage,
  MessageReferenceAttachment,
} from "../shared/types";
import { MAX_CARD_BYTES, MAX_HOSTED_CONTENT_BYTES } from "../shared/types";
import { decodeEntities, htmlToText, truncate } from "./html";

// ---- hosted images in a body ----

/** Chat ids as Teams makes them: `19:…@thread.v2`, `19:…@unq.gbl.spaces`, `48:notes`. */
const CHAT_ID = /^[A-Za-z0-9:@._-]{1,512}$/;
/** Message ids are numbers (milliseconds). */
const MESSAGE_ID = /^[0-9]{1,24}$/;
/** Hosted content ids are base64 (or base64url) strings. */
const CONTENT_ID = /^[A-Za-z0-9+/_-]{1,4096}={0,2}$/;

/** The URL of a hosted content's bytes, as Teams writes it into a chat message's HTML. */
const HOSTED_URL = /^https:\/\/graph\.microsoft\.com\/(?:v1\.0|beta)\/chats\/([^/?#]+)\/messages\/([^/?#]+)\/hostedContents\/([^/?#]+)\/\$value$/;

export class InvalidId extends Error {
  code = "invalid";
}

const decode = (s: string): string | null => {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
};

/** Checks the three ids strictly (no path tricks get through) and returns them. */
export function validHostedIds(p: unknown): HostedContentParams {
  const o = (p ?? {}) as Record<string, unknown>;
  const { chatId, messageId, contentId } = o;
  if (typeof chatId !== "string" || !CHAT_ID.test(chatId) || chatId.includes("..")) throw new InvalidId("chatId is not a Teams chat id");
  if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) throw new InvalidId("messageId is not a Teams message id");
  if (typeof contentId !== "string" || !CONTENT_ID.test(contentId)) throw new InvalidId("contentId is not a hosted content id");
  return { chatId, messageId, contentId };
}

/** The Graph path of a hosted content's bytes, every id encoded. */
export function hostedContentPath(p: HostedContentParams): string {
  const e = encodeURIComponent;
  return `/chats/${e(p.chatId)}/messages/${e(p.messageId)}/hostedContents/${e(p.contentId)}/$value`;
}

/** An attribute's value in a tag's source, entities decoded; null when absent. */
function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

/** The ids of a hosted content URL, checked; null for any other URL. */
export function hostedIdsOf(url: string | null): HostedContentParams | null {
  if (!url) return null;
  const m = HOSTED_URL.exec(url.trim());
  if (!m) return null;
  const [chatId, messageId, contentId] = [decode(m[1]), decode(m[2]), decode(m[3])];
  try {
    return validHostedIds({ chatId, messageId, contentId });
  } catch {
    return null;
  }
}

/**
 * The Teams-hosted images of a message body: `<img src>` and `<customemoji source>` pointing at a
 * hosted content's bytes. `index` counts every `<img>` and `<customemoji>` in document order.
 */
export function hostedImages(html: string): MessageImage[] {
  const out: MessageImage[] = [];
  const tags = /<(img|customemoji)\b[^>]*>/gi;
  let index = 0;
  for (let m = tags.exec(html); m; m = tags.exec(html)) {
    const element = m[1].toLowerCase() as "img" | "customemoji";
    const ids = hostedIdsOf(attr(m[0], element === "img" ? "src" : "source"));
    if (ids) out.push({ index, element, ...ids, alt: attr(m[0], "alt") || null });
    index++;
  }
  return out;
}

// ---- what an image is ----

/** The image type its first bytes say, or null for anything else (whatever the header claims). */
export function sniffImage(head: Uint8Array): HostedContent["mime"] | null {
  const b = (i: number) => head[i];
  const ascii = (from: number, s: string) => [...s].every((c, i) => b(from + i) === c.charCodeAt(0));
  if (head.length >= 8 && b(0) === 0x89 && ascii(1, "PNG") && b(4) === 0x0d && b(5) === 0x0a && b(6) === 0x1a && b(7) === 0x0a) return "image/png";
  if (head.length >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return "image/jpeg";
  if (head.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return "image/gif";
  if (head.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

/** The first bytes of base64 data (enough to sniff). */
export function base64Head(b64: string, bytes = 16): Uint8Array {
  const chars = Math.ceil(bytes / 3) * 4;
  try {
    return Uint8Array.from(atob(b64.slice(0, chars)), (c) => c.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

/** How many bytes base64 data holds. */
export function base64Size(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export class ImageRefused extends Error {
  code = "unsupported_media";
}

/** Checks fetched bytes and makes the answer: an allowed image within the size cap, or throws. */
export function toHostedContent(b64: string): HostedContent {
  const clean = b64.replace(/\s+/g, "");
  const bytes = base64Size(clean);
  if (bytes > MAX_HOSTED_CONTENT_BYTES) throw new ImageRefused(`The image is larger than ${MAX_HOSTED_CONTENT_BYTES / (1024 * 1024)} MB.`);
  const mime = sniffImage(base64Head(clean));
  if (!mime) throw new ImageRefused("That hosted content is not a PNG, JPEG, GIF or WebP image.");
  return { mime, dataUrl: `data:${mime};base64,${clean}`, bytes };
}

// ---- a bounded cache of fetched images ----

/** Least recently used goes first, when there are more than `maxEntries` or `maxBytes` in all. */
export class ImageCache {
  private map = new Map<string, HostedContent>();
  private total = 0;

  constructor(
    private maxEntries = 100,
    private maxBytes = 32 * 1024 * 1024,
  ) {}

  static key(p: HostedContentParams): string {
    return `${p.chatId}\n${p.messageId}\n${p.contentId}`;
  }

  get(key: string): HostedContent | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: HostedContent) {
    if (v.bytes > this.maxBytes) return;
    const old = this.map.get(key);
    if (old) {
      this.total -= old.bytes;
      this.map.delete(key);
    }
    this.map.set(key, v);
    this.total += v.bytes;
    while (this.map.size > this.maxEntries || this.total > this.maxBytes) {
      const [k, first] = this.map.entries().next().value!;
      this.map.delete(k);
      this.total -= first.bytes;
    }
  }

  clear() {
    this.map.clear();
    this.total = 0;
  }

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.total;
  }
}

// ---- attachments ----

export interface GraphAttachment {
  id?: string | null;
  name?: string | null;
  contentType?: string | null;
  contentUrl?: string | null;
  content?: unknown;
}

const CARD_TYPES: Record<string, CardAttachment["cardType"]> = {
  "application/vnd.microsoft.card.adaptive": "adaptive",
  "application/vnd.microsoft.card.hero": "hero",
  "application/vnd.microsoft.card.thumbnail": "thumbnail",
};

/** Graph gives `content` as a JSON string (sometimes already parsed); null if neither or too large. */
function parseContent(content: unknown): unknown {
  if (content === null || content === undefined) return null;
  if (typeof content === "string") {
    if (content.length > MAX_CARD_BYTES) return null;
    try {
      return JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (typeof content === "object") {
    try {
      return JSON.stringify(content).length > MAX_CARD_BYTES ? null : content;
    } catch {
      return null;
    }
  }
  return null;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const MAX_CARD_TEXT = 4000;
const MAX_DEPTH = 20;

/** An Adaptive Card as text lines: its texts, facts, images and actions, depth- and size-bounded. */
function adaptiveLines(card: any): string[] {
  const lines: string[] = [];
  const action = (a: any, depth: number) => {
    if (!a || typeof a !== "object") return;
    const title = str(a.title);
    if (a.type === "Action.OpenUrl") lines.push(`${title || "Open"} (${str(a.url)})`);
    else if (title) lines.push(title);
    if (a.type === "Action.ShowCard" && a.card) element(a.card, depth + 1);
  };
  const element = (el: any, depth: number): void => {
    if (!el || typeof el !== "object" || depth > MAX_DEPTH || lines.length > 400) return;
    if (Array.isArray(el)) return el.forEach((x) => element(x, depth + 1));
    switch (el.type) {
      case "TextBlock":
        if (str(el.text)) lines.push(str(el.text));
        break;
      case "RichTextBlock":
        lines.push((Array.isArray(el.inlines) ? el.inlines : []).map((i: any) => (typeof i === "string" ? i : str(i?.text))).join(""));
        break;
      case "FactSet":
        for (const f of Array.isArray(el.facts) ? el.facts : []) lines.push(`${str(f?.title)}: ${str(f?.value)}`);
        break;
      case "Image":
        lines.push(el.altText ? `[image: ${str(el.altText)}]` : "[image]");
        break;
      case "ImageSet":
        for (const _ of Array.isArray(el.images) ? el.images : []) lines.push("[image]");
        break;
      case "ActionSet":
        for (const a of Array.isArray(el.actions) ? el.actions : []) action(a, depth);
        break;
      case "ColumnSet":
        element(el.columns, depth + 1);
        break;
      case "Table":
        for (const row of Array.isArray(el.rows) ? el.rows : []) for (const cell of Array.isArray(row?.cells) ? row.cells : []) element(cell?.items, depth + 1);
        break;
      default:
        // AdaptiveCard, Container, Column and unknown containers: their items or body.
        if (Array.isArray(el.body)) element(el.body, depth + 1);
        if (Array.isArray(el.items)) element(el.items, depth + 1);
    }
    if (Array.isArray(el.actions) && el.type !== "ActionSet") for (const a of el.actions) action(a, depth);
  };
  element(card, 0);
  return lines;
}

/** A hero or thumbnail card as text lines. */
function heroLines(card: any): string[] {
  if (!card || typeof card !== "object") return [];
  const lines = [str(card.title), str(card.subtitle), htmlToText(str(card.text))].filter(Boolean);
  for (const _ of Array.isArray(card.images) ? card.images : []) lines.push("[image]");
  for (const b of Array.isArray(card.buttons) ? card.buttons : []) {
    const title = str(b?.title);
    if (b?.type === "openUrl") lines.push(`${title || "Open"} (${str(b.value)})`);
    else if (title) lines.push(title);
  }
  return lines;
}

/**
 * The Teams-hosted images of a card: an Adaptive Card's `Image` elements (ImageSet's too), a
 * hero or thumbnail card's `images`, each URL checked like a body's and listed once. The walk is
 * depth- and count-bounded.
 */
export function cardImages(cardType: CardAttachment["cardType"], content: unknown): CardImage[] {
  const out = new Map<string, CardImage>();
  const add = (url: unknown) => {
    if (typeof url !== "string" || out.has(url) || out.size >= 50) return;
    const ids = hostedIdsOf(url);
    if (ids) out.set(url, { url, ...ids });
  };
  if (!content || typeof content !== "object") return [];
  if (cardType !== "adaptive") {
    const images = (content as any).images;
    for (const i of Array.isArray(images) ? images : []) add(i?.url);
    return [...out.values()];
  }
  let seen = 0;
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || depth > MAX_DEPTH || ++seen > 2000) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, unknown>;
    if (o.type === "Image") add(o.url);
    if (o.type === "ImageSet" && Array.isArray(o.images)) for (const i of o.images) add((i as any)?.url);
    for (const k of Object.keys(o)) if (typeof o[k] === "object") walk(o[k], depth + 1);
  };
  walk(content, 0);
  return [...out.values()];
}

/** A card's plain text: one line per part, markdown left as is, at most 4000 characters. */
export function cardText(cardType: CardAttachment["cardType"], content: unknown): string {
  if (!content) return "";
  const lines = cardType === "adaptive" ? adaptiveLines(content) : heroLines(content);
  const text = lines.map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return text.length > MAX_CARD_TEXT ? `${text.slice(0, MAX_CARD_TEXT - 1)}…` : text;
}

/** A quoted or forwarded message's sender, id and preview from Graph's (JSON string) content. */
function reference(raw: unknown, forwarded: boolean): MessageReferenceAttachment["reference"] {
  const c: any = parseContent(raw) ?? {};
  const sender = forwarded ? c.originalMessageSender : c.messageSender;
  const from = str(sender?.user?.displayName) || str(sender?.application?.displayName) || null;
  const preview = forwarded ? str(c.originalMessageContent) : str(c.messagePreview);
  const messageId = str(forwarded ? c.originalMessageId : c.messageId) || null;
  return { messageId, from, preview: truncate(htmlToText(preview), 500) };
}

/** A Graph attachment as the contract's typed one. */
export function toAttachment(a: GraphAttachment): MessageAttachment {
  const base = { id: a.id ?? "", name: a.name ?? null, contentType: a.contentType ?? "unknown", url: null as string | null };
  const type = a.contentType ?? "";
  if (type === "reference") return { ...base, kind: "file", url: a.contentUrl ?? null };
  const cardType = CARD_TYPES[type];
  if (cardType) {
    const content = parseContent(a.content);
    return { ...base, kind: "card", cardType, content, text: cardText(cardType, content), images: cardImages(cardType, content) };
  }
  if (type === "messageReference" || type === "forwardedMessageReference") {
    const forwarded = type === "forwardedMessageReference";
    return { ...base, kind: "messageReference", forwarded, reference: reference(a.content, forwarded) };
  }
  return { ...base, kind: "unknown" };
}

/** An attachment as agents read it: "[file: plan.docx]", "[card: …]", "(replying to Ann: …)". */
export function attachmentText(a: MessageAttachment): string {
  switch (a.kind) {
    case "file":
      return `[file: ${a.name ?? "attachment"}]`;
    case "card":
      return a.text ? `[card: ${a.text.replace(/\n/g, " | ")}]` : `[card${a.name ? `: ${a.name}` : ""}]`;
    case "messageReference": {
      const who = a.reference.from ?? "someone";
      return a.forwarded ? `(forwarded from ${who}: "${a.reference.preview}")` : `(replying to ${who}: "${a.reference.preview}")`;
    }
    default:
      return a.name ? `[attachment: ${a.name}]` : "";
  }
}
