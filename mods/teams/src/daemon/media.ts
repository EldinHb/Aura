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
  // A small file can still decode to a huge bitmap: its size, from its header, must fit too.
  let data: Uint8Array;
  try {
    data = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  } catch {
    throw new ImageRefused("That image's data is damaged.");
  }
  checkImageSize(imageSize(mime, data));
  return { mime, dataUrl: `data:${mime};base64,${clean}`, bytes };
}

// ---- what an image decodes to ----

/** Neither side may be longer than this, in pixels. */
export const MAX_IMAGE_SIDE = 12_000;
/** At most this many pixels (per frame). */
export const MAX_IMAGE_PIXELS = 40_000_000;
/** At most this many frames (GIF, animated PNG, animated WebP). */
export const MAX_IMAGE_FRAMES = 300;

export interface ImageSize {
  width: number;
  height: number;
  frames: number;
}

/** Refuses an image whose size or frame count is over the budget, or that could not be read. */
export function checkImageSize(size: ImageSize | null): void {
  if (!size || size.width < 1 || size.height < 1) throw new ImageRefused("That image's size could not be read.");
  if (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE || size.width * size.height > MAX_IMAGE_PIXELS) {
    throw new ImageRefused(`The image is too large to show (${size.width} × ${size.height} pixels).`);
  }
  if (size.frames > MAX_IMAGE_FRAMES) throw new ImageRefused(`The image has too many frames (${size.frames}).`);
}

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u32le = (b: Uint8Array, i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const tag = (b: Uint8Array, i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

/**
 * Width, height and frame count from an image's header, without decoding it; null when the
 * header cannot be read. Frames past the budget are not counted further.
 */
export function imageSize(mime: HostedContent["mime"], b: Uint8Array): ImageSize | null {
  try {
    switch (mime) {
      case "image/png":
        return pngSize(b);
      case "image/gif":
        return gifSize(b);
      case "image/webp":
        return webpSize(b);
      case "image/jpeg":
        return jpegSize(b);
    }
  } catch {
    return null;
  }
  return null;
}

function pngSize(b: Uint8Array): ImageSize | null {
  if (b.length < 24 || tag(b, 12) !== "IHDR") return null;
  const size = { width: u32be(b, 16), height: u32be(b, 20), frames: 1 };
  // An animated PNG says its frame count in acTL, before the image data. A
  // scan that gives up after 1,000 chunks could have missed acTL: refuse the
  // image rather than guess one frame. (A file that ends first has nothing
  // more to hide.)
  let off = 8;
  for (let n = 0; off + 12 <= b.length; n++) {
    if (n >= 1000) return null;
    const len = u32be(b, off);
    const type = tag(b, off + 4);
    if (type === "acTL") size.frames = u32be(b, off + 8);
    if (type === "IDAT" || type === "IEND") break;
    off += 12 + len;
  }
  return size;
}

function gifSize(b: Uint8Array): ImageSize | null {
  if (b.length < 13) return null;
  const size = { width: u16le(b, 6), height: u16le(b, 8), frames: 0 };
  let off = 13;
  if (b[10] & 0x80) off += 3 * 2 ** ((b[10] & 7) + 1);
  const skipBlocks = () => {
    while (off < b.length) {
      const n = b[off++];
      if (n === 0) return;
      off += n;
    }
  };
  while (off < b.length && size.frames <= MAX_IMAGE_FRAMES) {
    const block = b[off];
    if (block === 0x2c) {
      size.frames++;
      // A frame may be larger than the logical screen: it counts too.
      size.width = Math.max(size.width, u16le(b, off + 5));
      size.height = Math.max(size.height, u16le(b, off + 7));
      const flags = b[off + 9];
      off += 10;
      if (flags & 0x80) off += 3 * 2 ** ((flags & 7) + 1);
      off += 1; // LZW minimum code size
      skipBlocks();
    } else if (block === 0x21) {
      off += 2;
      skipBlocks();
    } else break; // 0x3b (trailer) or damage
  }
  size.frames = Math.max(size.frames, 1);
  return size;
}

function webpSize(b: Uint8Array): ImageSize | null {
  if (b.length < 16) return null;
  switch (tag(b, 12)) {
    case "VP8 ":
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff, frames: 1 };
    case "VP8L": {
      if (b.length < 25 || b[20] !== 0x2f) return null;
      const bits = u32le(b, 21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
    }
    case "VP8X": {
      if (b.length < 30) return null;
      const size = { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, frames: 1 };
      if (b[20] & 0x02) {
        // Animated: count the ANMF chunks.
        let frames = 0;
        for (let off = 12, n = 0; off + 8 <= b.length && n < 100_000 && frames <= MAX_IMAGE_FRAMES; n++) {
          if (tag(b, off) === "ANMF") frames++;
          const len = u32le(b, off + 4);
          off += 8 + len + (len & 1);
        }
        size.frames = Math.max(frames, 1);
      }
      return size;
    }
  }
  return null;
}

function jpegSize(b: Uint8Array): ImageSize | null {
  let off = 2;
  while (off + 9 < b.length) {
    if (b[off] !== 0xff) return null;
    const marker = b[off + 1];
    if (marker === 0xff) {
      off++; // fill byte
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    // Start of frame (any SOFn; C4, C8 and CC are other markers): precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: u16be(b, off + 7), height: u16be(b, off + 5), frames: 1 };
    }
    if (marker === 0xda || marker === 0xd9) return null; // the image data, or its end, before a frame header
    off += 2 + u16be(b, off + 2);
  }
  return null;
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

/** A Map: a contentType like "constructor" or "__proto__" finds nothing (no inherited keys). */
const CARD_TYPES = new Map<string, CardAttachment["cardType"]>([
  ["application/vnd.microsoft.card.adaptive", "adaptive"],
  ["application/vnd.microsoft.card.hero", "hero"],
  ["application/vnd.microsoft.card.thumbnail", "thumbnail"],
]);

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
  const cardType = CARD_TYPES.get(type);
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
