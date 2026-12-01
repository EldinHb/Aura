import { describe, expect, it } from "vitest";
import type { CardAttachment, HostedContent, MessageReferenceAttachment } from "../shared/types";
import { MAX_CARD_BYTES, MAX_HOSTED_CONTENT_BYTES } from "../shared/types";
import {
  attachmentText,
  base64Head,
  base64Size,
  checkImageSize,
  hostedContentPath,
  hostedIdsOf,
  hostedImages,
  ImageCache,
  ImageRefused,
  imageSize,
  MAX_IMAGE_FRAMES,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  sniffImage,
  toAttachment,
  toHostedContent,
  validHostedIds,
} from "./media";

// From Graph's documentation (a chat message with a custom emoji).
const DOC_CHAT = "19:bcf84b15c2994a909770f7d05bc4fe16@thread.v2";
const DOC_CONTENT = "aWQ9LHR5cGU9MSx1cmw9aHR0cHM6Ly91cy1jYW5hcnkuYXN5bmNndy50ZWFtcy5taWNyb3NvZnQuY29tL3YxL29iamVjdHMvMC13dXMtZDItN2I1ZGRkZDZkZWMwM2RjMjA1ODFjY2RhMTUyYTJlMzgvdmlld3MvaW1ndDJfYW5pbQ==";
const url = (chat: string, msg: string, content: string, version = "v1.0") => `https://graph.microsoft.com/${version}/chats/${chat}/messages/${msg}/hostedContents/${content}/$value`;

const bytes = (...b: number[]) => new Uint8Array(b);
const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
/** A PNG's signature and IHDR (1 × 1). */
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1);

describe("hosted content ids", () => {
  it("accepts Teams' ids", () => {
    expect(validHostedIds({ chatId: DOC_CHAT, messageId: "1706638496169", contentId: DOC_CONTENT })).toEqual({ chatId: DOC_CHAT, messageId: "1706638496169", contentId: DOC_CONTENT });
    expect(validHostedIds({ chatId: "19:a_b@unq.gbl.spaces", messageId: "1", contentId: "ab+/_-c=" }).contentId).toBe("ab+/_-c=");
  });

  it("refuses anything that could leave the path or is not an id", () => {
    const ok = { chatId: DOC_CHAT, messageId: "1706638496169", contentId: DOC_CONTENT };
    const bad: Array<Record<string, unknown>> = [
      { ...ok, chatId: "../me" },
      { ...ok, chatId: "19:a/b@thread.v2" },
      { ...ok, chatId: "19:a..b@thread.v2" },
      { ...ok, chatId: "19:a b" },
      { ...ok, chatId: "19:a%2Fb" },
      { ...ok, chatId: "" },
      { ...ok, chatId: 19 },
      { ...ok, messageId: "1/../2" },
      { ...ok, messageId: "abc" },
      { ...ok, messageId: "1".repeat(25) },
      { ...ok, contentId: "../../me" },
      { ...ok, contentId: "a?b" },
      { ...ok, contentId: "a#b" },
      { ...ok, contentId: "a%2Fb" },
      { ...ok, contentId: "a b" },
      { ...ok, contentId: "a===" },
      { ...ok, contentId: "x".repeat(4097) },
      { ...ok, contentId: null },
    ];
    for (const p of bad) expect(() => validHostedIds(p), JSON.stringify(p)).toThrow(/is not a/);
    expect(() => validHostedIds(null)).toThrow();
  });

  it("are encoded into the path, every one", () => {
    expect(hostedContentPath({ chatId: DOC_CHAT, messageId: "17", contentId: "a+b/c==" })).toBe(
      "/chats/19%3Abcf84b15c2994a909770f7d05bc4fe16%40thread.v2/messages/17/hostedContents/a%2Bb%2Fc%3D%3D/$value",
    );
  });
});

describe("hostedImages", () => {
  it("finds pasted images and custom emoji, with the ids of their URL", () => {
    const html =
      `<p>look <img src="https://example.test/a.png" alt="elsewhere"> ` +
      `<IMG height="250" src="${url("19%3Aabc%40thread.v2", "1700000000001", "aW1n")}" alt="screenshot" width="400">` +
      `<customemoji id="x" alt="microsoft_teams" source="${url(DOC_CHAT, "1706638496169", DOC_CONTENT)}"></customemoji></p>`;
    expect(hostedImages(html)).toEqual([
      { index: 1, element: "img", chatId: "19:abc@thread.v2", messageId: "1700000000001", contentId: "aW1n", alt: "screenshot" },
      { index: 2, element: "customemoji", chatId: DOC_CHAT, messageId: "1706638496169", contentId: DOC_CONTENT, alt: "microsoft_teams" },
    ]);
  });

  it("takes entities in attributes and the beta endpoint, and nothing that is not a hosted image's bytes", () => {
    expect(hostedIdsOf(url("19:c@thread.v2", "5", "aQ", "beta"))).toEqual({ chatId: "19:c@thread.v2", messageId: "5", contentId: "aQ" });
    expect(hostedImages(`<img src='${url("19:c@thread.v2", "5", "aQ").replace("$", "&#36;")}'>`)).toHaveLength(1);
    for (const other of [
      "https://graph.microsoft.com.evil.test/v1.0/chats/c/messages/1/hostedContents/a/$value",
      "https://graph.microsoft.com/v1.0/chats/c/messages/1/hostedContents/a",
      "https://graph.microsoft.com/v1.0/chats/c/messages/1/hostedContents/a/$value?x=1",
      "https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/1/hostedContents/a/$value",
      "https://graph.microsoft.com/v1.0/chats/..%2Fme/messages/1/hostedContents/a/$value",
      "http://graph.microsoft.com/v1.0/chats/c/messages/1/hostedContents/a/$value",
    ]) {
      expect(hostedIdsOf(other), other).toBeNull();
    }
    expect(hostedImages(`<img src="data:image/png;base64,AAAA"><img alt="no src">`)).toEqual([]);
  });
});

describe("image checks", () => {
  it("sniff PNG, JPEG, GIF and WebP by their bytes, nothing else", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffImage(ascii("GIF87a.."))).toBe("image/gif");
    expect(sniffImage(ascii("GIF89a.."))).toBe("image/gif");
    expect(sniffImage(ascii("RIFF\x10\x00\x00\x00WEBPVP8 "))).toBe("image/webp");
    for (const other of ["<svg xmlns=", "<html>", "%PDF-1.7", "RIFF\x10\x00\x00\x00WAVEfmt ", "GIF90a", "", "\x89PNX\r\n\x1a\n"]) {
      expect(sniffImage(ascii(other)), JSON.stringify(other)).toBeNull();
    }
  });

  it("make the answer, whatever the header said, and refuse what is not an allowed image", () => {
    const png = b64(PNG);
    expect(toHostedContent(png)).toEqual({ mime: "image/png", dataUrl: `data:image/png;base64,${png}`, bytes: PNG.length } satisfies HostedContent);
    expect(toHostedContent(`${png.slice(0, 8)}\n${png.slice(8)}`).dataUrl).toBe(`data:image/png;base64,${png}`);
    expect(() => toHostedContent(btoa("<svg onload=alert(1)>"))).toThrow(ImageRefused);
    expect(() => toHostedContent(btoa("<html><script>"))).toThrow(/not a PNG, JPEG, GIF or WebP/);
  });

  it("cap the size at 5 MB", () => {
    const at = (n: number) => {
      const u = new Uint8Array(n);
      u.set(PNG);
      // One IDAT chunk holds the rest, as in a real PNG.
      const idat = 8 + 12 + 13; // after IHDR (13 bytes of data and its CRC)
      new DataView(u.buffer).setUint32(idat, n - idat - 12);
      u.set([0x49, 0x44, 0x41, 0x54], idat + 4);
      let s = "";
      for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
      return btoa(s);
    };
    expect(base64Size(at(MAX_HOSTED_CONTENT_BYTES))).toBe(MAX_HOSTED_CONTENT_BYTES);
    expect(toHostedContent(at(MAX_HOSTED_CONTENT_BYTES)).bytes).toBe(MAX_HOSTED_CONTENT_BYTES);
    expect(() => toHostedContent(at(MAX_HOSTED_CONTENT_BYTES + 1))).toThrow(/larger than 5 MB/);
  });
});

describe("ImageCache", () => {
  const img = (bytes: number): HostedContent => ({ mime: "image/png", dataUrl: "data:", bytes });
  it("drops the least recently used beyond its entry or byte budget", () => {
    const c = new ImageCache(2, 100);
    c.set("a", img(10));
    c.set("b", img(10));
    expect(c.get("a")).toBeDefined(); // a is now the most recent
    c.set("c", img(10));
    expect([c.get("a"), c.get("b"), c.get("c")].map(Boolean)).toEqual([true, false, true]);
    c.set("d", img(95));
    expect(c.size).toBe(1);
    expect(c.bytes).toBe(95);
    c.set("huge", img(101));
    expect(c.get("huge")).toBeUndefined();
    c.clear();
    expect([c.size, c.bytes]).toEqual([0, 0]);
  });
});

describe("attachments", () => {
  const card = (cardType: string, content: unknown) => toAttachment({ id: "1", contentType: `application/vnd.microsoft.card.${cardType}`, content: typeof content === "string" ? content : JSON.stringify(content) });

  it("files keep their link", () => {
    expect(toAttachment({ id: "f", name: "plan.docx", contentType: "reference", contentUrl: "https://x.sharepoint.com/plan.docx" })).toEqual({
      kind: "file",
      id: "f",
      name: "plan.docx",
      contentType: "reference",
      url: "https://x.sharepoint.com/plan.docx",
    });
  });

  it("Adaptive Cards parse, and read as text: texts, facts, images, actions, nested containers", () => {
    const content = {
      type: "AdaptiveCard",
      body: [
        { type: "TextBlock", text: "Build failed" },
        { type: "ColumnSet", columns: [{ type: "Column", items: [{ type: "TextBlock", text: "main @ 1a2b3c" }] }] },
        { type: "FactSet", facts: [{ title: "Repo", value: "aura" }, { title: "Took", value: "4 min" }] },
        { type: "Image", url: "https://x/y.png", altText: "graph" },
        { type: "RichTextBlock", inlines: [{ type: "TextRun", text: "see " }, "log"] },
        { type: "ActionSet", actions: [{ type: "Action.Submit", title: "Retry" }] },
      ],
      actions: [
        { type: "Action.OpenUrl", title: "Open run", url: "https://ci.example/run/1" },
        { type: "Action.ShowCard", title: "More", card: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "details" }] } },
      ],
    };
    const a = card("adaptive", content) as CardAttachment;
    expect(a.kind).toBe("card");
    expect(a.cardType).toBe("adaptive");
    expect(a.content).toEqual(content);
    expect(a.text.split("\n")).toEqual(["Build failed", "main @ 1a2b3c", "Repo: aura", "Took: 4 min", "[image: graph]", "see log", "Retry", "Open run (https://ci.example/run/1)", "More", "details"]);
    expect(attachmentText(a)).toBe("[card: Build failed | main @ 1a2b3c | Repo: aura | Took: 4 min | [image: graph] | see log | Retry | Open run (https://ci.example/run/1) | More | details]");
  });

  it("hero and thumbnail cards read as title, text, images and buttons", () => {
    const hero = card("hero", { title: "Deploy", subtitle: "prod", text: "<b>ready</b>", images: [{ url: "x" }], buttons: [{ type: "openUrl", title: "View", value: "https://d.example" }, { type: "imBack", title: "Ack" }] }) as CardAttachment;
    expect(hero.text).toBe("Deploy\nprod\nready\n[image]\nView (https://d.example)\nAck");
    expect((card("thumbnail", { title: "T" }) as CardAttachment).cardType).toBe("thumbnail");
  });

  it("list the card's Teams-hosted images by their exact URL, once each, nothing else", () => {
    const hosted = (n: string) => url(DOC_CHAT, "1706638496169", `aW1n${n}`);
    const content = {
      type: "AdaptiveCard",
      body: [
        { type: "Image", url: hosted("1") },
        { type: "Image", url: "https://cdn.example/logo.png" },
        { type: "ImageSet", images: [{ type: "Image", url: hosted("2") }, { url: hosted("3") }, { type: "Image", url: hosted("1") }] },
        { type: "Container", items: [{ type: "ColumnSet", columns: [{ type: "Column", items: [{ type: "Image", url: hosted("4") }] }] }] },
        { type: "Image", url: "https://graph.microsoft.com/v1.0/chats/..%2Fme/messages/1/hostedContents/a/$value" },
        { type: "TextBlock", text: hosted("5") },
      ],
      actions: [{ type: "Action.ShowCard", title: "More", card: { type: "AdaptiveCard", body: [{ type: "Image", url: hosted("6") }] } }],
    };
    const a = card("adaptive", content) as CardAttachment;
    expect(a.images?.map((i) => i.url)).toEqual(["1", "2", "3", "4", "6"].map(hosted));
    expect(a.images?.[0]).toEqual({ url: hosted("1"), chatId: DOC_CHAT, messageId: "1706638496169", contentId: "aW1n1" });
    const hero = card("hero", { title: "x", images: [{ url: hosted("7") }, { url: "https://cdn.example/a.png" }] }) as CardAttachment;
    expect(hero.images?.map((i) => i.contentId)).toEqual(["aW1n7"]);
    expect((card("thumbnail", { images: [{ url: hosted("8") }] }) as CardAttachment).images).toHaveLength(1);
    expect((card("adaptive", "{not json") as CardAttachment).images).toEqual([]);
  });

  it("cards too large or not JSON keep no content", () => {
    const big = card("adaptive", JSON.stringify({ type: "AdaptiveCard", body: [{ type: "TextBlock", text: "x".repeat(MAX_CARD_BYTES) }] })) as CardAttachment;
    expect([big.content, big.text]).toEqual([null, ""]);
    expect((card("adaptive", "{not json") as CardAttachment).content).toBeNull();
    // A deeply nested card is read only so deep.
    let deep: any = { type: "TextBlock", text: "bottom" };
    for (let i = 0; i < 100; i++) deep = { type: "Container", items: [deep] };
    expect((card("adaptive", { type: "AdaptiveCard", body: [deep] }) as CardAttachment).text).toBe("");
  });

  it("quoted and forwarded messages give their sender and a preview", () => {
    const quote = toAttachment({
      id: "q",
      contentType: "messageReference",
      content: JSON.stringify({ messageId: "1700", messagePreview: "<p>Can you <b>check</b>?</p>", messageSender: { user: { displayName: "Ann Example" } } }),
    }) as MessageReferenceAttachment;
    expect(quote).toMatchObject({ kind: "messageReference", forwarded: false, reference: { messageId: "1700", from: "Ann Example", preview: "Can you check?" } });
    expect(attachmentText(quote)).toBe('(replying to Ann Example: "Can you check?")');
    const fwd = toAttachment({
      id: "f",
      contentType: "forwardedMessageReference",
      content: JSON.stringify({ originalMessageId: "1600", originalMessageContent: "<p>hi</p>", originalMessageSender: { user: { displayName: "Bob" } } }),
    });
    expect(attachmentText(fwd)).toBe('(forwarded from Bob: "hi")');
    expect(toAttachment({ contentType: "messageReference", content: "nope" })).toMatchObject({ reference: { messageId: null, from: null, preview: "" } });
  });

  it("anything else is unknown, with its type and name", () => {
    const u = toAttachment({ id: "s", name: "snippet", contentType: "application/vnd.microsoft.card.codesnippet", content: "{}" });
    expect(u).toEqual({ kind: "unknown", id: "s", name: "snippet", contentType: "application/vnd.microsoft.card.codesnippet", url: null });
    expect(attachmentText(u)).toBe("[attachment: snippet]");
  });
});

// ---- what an image decodes to ----

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255];
const le24 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const chars = (s: string) => [...s].map((c) => c.charCodeAt(0));
const b64of = (a: number[]) => btoa(String.fromCharCode(...a));

/** A PNG header (IHDR) with these sizes, an acTL chunk when `frames` is given, then IDAT. */
function png(w: number, h: number, frames?: number): string {
  const chunk = (type: string, data: number[]) => [...be32(data.length), ...chars(type), ...data, 0, 0, 0, 0];
  return b64of([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk("IHDR", [...be32(w), ...be32(h), 8, 6, 0, 0, 0]),
    ...(frames === undefined ? [] : chunk("acTL", [...be32(frames), ...be32(0)])),
    ...chunk("IDAT", [0]),
  ]);
}

/** A GIF with this logical screen and frames of these sizes. */
function gif(w: number, h: number, frames: Array<[number, number]>): string {
  const out = [...chars("GIF89a"), ...le16(w), ...le16(h), 0, 0, 0];
  for (const [fw, fh] of frames) {
    out.push(0x21, 0xf9, 4, 0, 0, 0, 0, 0); // graphic control extension
    out.push(0x2c, ...le16(0), ...le16(0), ...le16(fw), ...le16(fh), 0, 2, 1, 0, 0);
  }
  out.push(0x3b);
  return b64of(out);
}

/** A JPEG with APP0 and APP1 segments, then a SOF0 of this size (or none). */
function jpeg(w: number, h: number, sof = true): string {
  const seg = (m: number, data: number[]) => [0xff, m, ...[((data.length + 2) >> 8) & 255, (data.length + 2) & 255], ...data];
  return b64of([
    0xff, 0xd8,
    ...seg(0xe0, chars("JFIF\0").concat([1, 1, 0, 0, 1, 0, 1, 0, 0])),
    ...seg(0xe1, new Array(300).fill(7)),
    ...seg(0xc4, [0, 1, 2]),
    ...(sof ? seg(0xc0, [8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 3]) : []),
    ...seg(0xda, [1, 2, 3]),
    0xff, 0xd9,
  ]);
}

function webp(kind: "VP8 " | "VP8L" | "VP8X", w: number, h: number, frames = 0): string {
  let body: number[];
  if (kind === "VP8 ") body = [...chars("VP8 "), ...le32(10), 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)];
  else if (kind === "VP8L") body = [...chars("VP8L"), ...le32(5), 0x2f, ...le32(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14))];
  else {
    body = [...chars("VP8X"), ...le32(10), frames ? 0x02 : 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)];
    for (let i = 0; i < frames; i++) body.push(...chars("ANMF"), ...le32(2), 0, 0);
  }
  return b64of([...chars("RIFF"), ...le32(4 + body.length), ...chars("WEBP"), ...body]);
}

describe("image sizes", () => {
  it("are read from every format's header", () => {
    const size = (b: string) => imageSize(sniffImage(base64Head(b))!, Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    expect(size(png(640, 480))).toEqual({ width: 640, height: 480, frames: 1 });
    expect(size(png(10, 10, 12))).toEqual({ width: 10, height: 10, frames: 12 });
    expect(size(gif(100, 50, [[100, 50], [100, 50]]))).toEqual({ width: 100, height: 50, frames: 2 });
    expect(size(jpeg(1920, 1080))).toEqual({ width: 1920, height: 1080, frames: 1 });
    expect(size(webp("VP8 ", 300, 200))).toEqual({ width: 300, height: 200, frames: 1 });
    expect(size(webp("VP8L", 300, 200))).toEqual({ width: 300, height: 200, frames: 1 });
    expect(size(webp("VP8X", 300, 200))).toEqual({ width: 300, height: 200, frames: 1 });
    expect(size(webp("VP8X", 300, 200, 3))).toEqual({ width: 300, height: 200, frames: 3 });
  });

  it("refuse a PNG with more chunks than are scanned, so a hidden acTL cannot slip past", () => {
    const size = (bytes: number[]) => imageSize("image/png", Uint8Array.from(bytes));
    const chunk = (type: string, data: number[]) => [...be32(data.length), ...chars(type), ...data, 0, 0, 0, 0];
    const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", [...be32(10), ...be32(10), 8, 6, 0, 0, 0])];
    // 1,000 filler chunks, then an acTL declaring a million frames, then IDAT.
    const filler = Array.from({ length: 1000 }, () => chunk("tEXt", [])).flat();
    expect(size([...head, ...filler, ...chunk("acTL", [...be32(1_000_000), ...be32(0)]), ...chunk("IDAT", [0])])).toBeNull();
    // Fewer chunks: the acTL is found and its frame count counts.
    const few = Array.from({ length: 10 }, () => chunk("tEXt", [])).flat();
    expect(size([...head, ...few, ...chunk("acTL", [...be32(7), ...be32(0)]), ...chunk("IDAT", [0])])?.frames).toBe(7);
  });

  it("bound what an image may decode to: a small file of 16384 × 16384 is refused", () => {
    const small = png(16384, 16384);
    expect(base64Size(small)).toBeLessThan(100);
    expect(() => toHostedContent(small)).toThrow(/too large to show \(16384 × 16384 pixels\)/);
    expect(MAX_IMAGE_SIDE).toBe(12_000);
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000);
    expect(toHostedContent(png(6000, 6000)).mime).toBe("image/png"); // 36 MP
    for (const big of [png(12_001, 1), png(1, 12_001), png(7000, 7000), gif(13_000, 10, [[10, 10]]), gif(10, 10, [[10, 10], [13_000, 10]]), jpeg(20_000, 20_000), webp("VP8X", 16_384, 16_384), webp("VP8L", 16_384, 16_384)]) {
      expect(() => toHostedContent(big)).toThrow(/too large to show/);
    }
  });

  it("bound frames of GIFs, animated PNGs and animated WebPs", () => {
    expect(MAX_IMAGE_FRAMES).toBe(300);
    expect(toHostedContent(gif(10, 10, Array.from({ length: 300 }, () => [10, 10] as [number, number]))).mime).toBe("image/gif");
    expect(() => toHostedContent(gif(10, 10, Array.from({ length: 301 }, () => [10, 10] as [number, number])))).toThrow(/too many frames/);
    expect(() => toHostedContent(png(10, 10, 100_000))).toThrow(/too many frames/);
    expect(() => toHostedContent(webp("VP8X", 10, 10, 301))).toThrow(/too many frames/);
  });

  it("refuse an image whose size cannot be read", () => {
    expect(() => toHostedContent(b64(PNG.slice(0, 12)))).toThrow(/size could not be read/);
    expect(() => toHostedContent(jpeg(10, 10, false))).toThrow(/size could not be read/);
    expect(() => toHostedContent(b64of([...chars("RIFF"), ...le32(30), ...chars("WEBPVP8 "), ...le32(10), 0, 0, 0, 0, 0, 0, 1, 0, 1, 0]))).toThrow(/size could not be read/);
    expect(() => checkImageSize({ width: 0, height: 10, frames: 1 })).toThrow(/size could not be read/);
  });
});

describe("card types", () => {
  it("are looked up without inherited keys: 'constructor' and the like are unknown", () => {
    for (const type of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      expect(toAttachment({ id: "x", contentType: type, content: "{}" }).kind, type).toBe("unknown");
    }
  });
});
