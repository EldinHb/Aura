// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RPC } from "../shared/types";
import type { MessageAttachment } from "../shared/types";
import { chat, fakeCtx } from "../test/ctx";
import { opened } from "../test/host";
import { Attachments, fileKind, Quotes } from "./Attachments";
import { setCtx } from "./ctx";
import { clearImageCache } from "./media";
import { initialState, useTeams } from "./store";

const base = { name: null, contentType: "x", url: null };

describe("Attachments", () => {
  afterEach(() => {
    cleanup();
    setCtx(null);
    useTeams.setState(initialState);
    opened.length = 0;
  });

  it("files are chips that open where they live (http(s) only)", () => {
    fakeCtx();
    render(<Attachments chatId="c1" items={[
      { ...base, id: "f1", kind: "file", name: "Q4 plan.pdf", contentType: "reference", url: "https://contoso.sharepoint.com/q4.pdf" },
      { ...base, id: "f2", kind: "file", name: "evil.docx", contentType: "reference", url: "javascript:alert(1)" },
      { ...base, id: "u1", kind: "unknown", name: "snippet", contentType: "application/vnd.microsoft.card.codesnippet" },
    ] as MessageAttachment[]} />);
    fireEvent.click(screen.getByRole("link", { name: /Q4 plan\.pdf/ }));
    expect(opened).toEqual(["https://contoso.sharepoint.com/q4.pdf"]);
    expect(screen.queryByRole("link", { name: /evil/ })).toBeNull();
    expect(screen.getByText("evil.docx")).toBeTruthy();
    expect(screen.getByText("snippet")).toBeTruthy();
    expect(fileKind("a.b.XLSX")).toBe("XLSX");
    expect(fileKind("noext")).toBeNull();
  });

  it("cards render; one the daemon could not pass shows its text and Open in Teams", () => {
    fakeCtx();
    useTeams.setState({ chats: [chat({ id: "c1", webUrl: "https://teams.microsoft.com/l/chat/c1/0" })] });
    render(<Attachments chatId="c1" items={[
      { ...base, id: "a1", kind: "card", cardType: "adaptive", contentType: "application/vnd.microsoft.card.adaptive", text: "", content: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Build passed" }] } },
      { ...base, id: "a2", kind: "card", cardType: "adaptive", contentType: "application/vnd.microsoft.card.adaptive", text: "Big card: summary", content: null },
      { ...base, id: "a3", kind: "card", cardType: "constructor" as never, contentType: "x", text: "odd", content: {} },
    ] as MessageAttachment[]} />);
    expect(screen.getByText("Build passed")).toBeTruthy();
    expect(screen.getByText("Big card: summary")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Open in Teams" })[0].getAttribute("href")).toBe("https://teams.microsoft.com/l/chat/c1/0");
    expect(screen.getByText("odd")).toBeTruthy();
  });

  it("card images Teams hosts load through hostedContent as data: URLs; others are never loaded", async () => {
    clearImageCache();
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const { rpc } = fakeCtx({ [RPC.hostedContent]: (p: { contentId: string }) => (p.contentId === "bad"
      ? { mime: "image/png", dataUrl: "https://evil.example/x.png", bytes: 1 }
      : { mime: "image/png", dataUrl: `data:image/png;base64,${PNG}`, bytes: 70 }) });
    const hostedUrl = "https://us-api.asm.skype.com/v1/objects/0-weu-d1-abc/views/imgo";
    const ids = (contentId: string, url: string) => ({ url, chatId: "c1", messageId: "m9", contentId });
    render(<Attachments chatId="c1" items={[
      { ...base, id: "a1", kind: "card", cardType: "adaptive", contentType: "application/vnd.microsoft.card.adaptive", text: "", images: [ids("h1", hostedUrl), ids("bad", "https://graph.microsoft.com/bad")],
        content: { type: "AdaptiveCard", body: [
          { type: "Image", url: hostedUrl, altText: "chart", size: "Medium" },
          { type: "ImageSet", images: [{ type: "Image", url: "https://graph.microsoft.com/bad", altText: "bad" }, { type: "Image", url: "https://example.com/other.png", altText: "other" }] },
          { type: "Image", url: "javascript:alert(1)", altText: "js" },
        ] } },
      { ...base, id: "a2", kind: "card", cardType: "hero", contentType: "application/vnd.microsoft.card.hero", text: "", images: [ids("h2", "https://hosted.example/hero")],
        content: { title: "Hero", images: [{ url: "https://hosted.example/hero", alt: "hero" }] } },
    ] as MessageAttachment[]} />);
    await act(async () => {});
    expect(rpc.mock.calls.map(([, p]) => (p as { contentId: string }).contentId).sort()).toEqual(["bad", "h1", "h2"]);
    const srcs = [...document.querySelectorAll("img")].map((i) => i.getAttribute("src"));
    expect(srcs).toEqual([`data:image/png;base64,${PNG}`, `data:image/png;base64,${PNG}`]);
    expect(document.querySelector(".teams-image-medium img")?.getAttribute("alt")).toBe("chart");
    expect(screen.getByText("[other]")).toBeTruthy();
    expect(screen.getByText("[js]")).toBeTruthy();
    for (const link of document.querySelectorAll("a")) expect(link.getAttribute("href")).toMatch(/^https:/);
  });

  it("quotes show sender and preview as text", () => {
    render(<Quotes items={[
      { ...base, id: "q1", kind: "messageReference", contentType: "messageReference", forwarded: false, reference: { messageId: "m0", from: "Alice Lee", preview: "<b>can you</b> review?" } },
      { ...base, id: "q2", kind: "messageReference", contentType: "forwardedMessageReference", forwarded: true, reference: { messageId: null, from: "Bob", preview: "fwd text" } },
    ] as MessageAttachment[]} />);
    const [reply, fwd] = [...document.querySelectorAll("blockquote")];
    expect(reply.textContent).toBe("Alice Lee<b>can you</b> review?");
    expect(reply.querySelector("b")).toBeNull();
    expect(fwd.textContent).toBe("Forwarded from Bobfwd text");
  });
});
