// The hostedContent RPC (a Teams-hosted image's bytes) and how images, cards and files reach the
// UI's messages and agents' text.
import { describe, expect, it } from "vitest";
import type { HostedContent, MessagesPage, TeamsStatus } from "../shared/types";
import { RPC } from "../shared/types";
import { ANN, chat, gate, message } from "../test/fixtures";
import { setup, until } from "../test/setup";
import { NOT_SIGNED_IN } from "./teams";

const CHAT = "19:abc@thread.v2";
const IDS = { chatId: CHAT, messageId: "1700000000001", contentId: "aW1nLTE=" };
const PATH = "https://graph.microsoft.com/v1.0/chats/19%3Aabc%40thread.v2/messages/1700000000001/hostedContents/aW1nLTE%3D/$value";
/** A PNG's signature and IHDR (1 × 1). */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

async function signedIn(answer: () => { status: number; body?: unknown; headers?: Record<string, string> } | undefined = () => ({ status: 200, body: PNG, headers: { "Content-Type": "image/png" } })) {
  const t = await setup({ stored: "r" });
  t.ms.graphOverride = (req) => (req.url.includes("/hostedContents/") ? answer() : undefined);
  const reads = () => t.ms.graphCalls.filter((c) => c.url.includes("/hostedContents/"));
  return { t, reads };
}

describe("hostedContent", () => {
  it("fetches the bytes with the user's token as base64, checks them and caches the image", async () => {
    const { t, reads } = await signedIn();
    const img = await t.host.call<HostedContent>("hostedContent", IDS);
    expect(img).toEqual({ mime: "image/png", dataUrl: `data:image/png;base64,${b64(PNG)}`, bytes: PNG.length });
    expect(reads().map((r) => [r.method, r.url, r.headers.Authorization, r.responseType])).toEqual([["GET", PATH, "Bearer access-1", "base64"]]);
    expect(await t.host.call("hostedContent", IDS)).toEqual(img);
    expect(reads()).toHaveLength(1);
  });

  it("refuses what is not an image by its bytes, whatever the header says, and caches nothing", async () => {
    const { t, reads } = await signedIn(() => ({ status: 200, body: new TextEncoder().encode("<svg onload=alert(1)>"), headers: { "Content-Type": "image/png" } }));
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "unsupported_media" });
    await expect(t.host.call("hostedContent", IDS)).rejects.toThrow(/not a PNG/);
    expect(reads()).toHaveLength(2);
  });

  it("refuses images over 5 MB", async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    const { t } = await signedIn(() => ({ status: 200, body: big }));
    await expect(t.host.call("hostedContent", IDS)).rejects.toThrow(/larger than 5 MB/);
  });

  it("asks aurad to stop reading past 5 MB, and says so as a refused image", async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set(PNG);
    const { t } = await signedIn(() => ({ status: 200, body: big }));
    const inits: Array<Record<string, unknown> | undefined> = [];
    const fetch = t.host.api.http.fetch.bind(t.host.api.http);
    t.host.api.http.fetch = (u, init) => {
      if (u.includes("/hostedContents/")) inits.push(init as Record<string, unknown>);
      return fetch(u, init);
    };
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "unsupported_media", message: "The image is larger than 5 MB." });
    expect(inits[0]).toMatchObject({ responseType: "base64", maxBytes: 5 * 1024 * 1024 });
  });

  it("fetches at most 4 images at a time; the same image asked twice is fetched once", async () => {
    const release = gate();
    let inFlight = 0;
    let most = 0;
    const { t, reads } = await signedIn();
    t.ms.graphOverride = async (req) => {
      if (!req.url.includes("/hostedContents/")) return undefined;
      inFlight++;
      most = Math.max(most, inFlight);
      await release.p;
      inFlight--;
      return { status: 200, body: PNG };
    };
    const ids = Array.from({ length: 10 }, (_, i) => ({ ...IDS, contentId: `aW1n${i}` }));
    const all = Promise.all([...ids, ids[0], ids[1]].map((p) => t.host.call<HostedContent>("hostedContent", p)));
    await until(() => reads().length === 4);
    await new Promise((r) => setTimeout(r, 20));
    expect(reads()).toHaveLength(4);
    release.open();
    const got = await all;
    expect(got.every((g) => g.mime === "image/png")).toBe(true);
    expect(most).toBe(4);
    expect(reads()).toHaveLength(10);
  });

  it("checks the ids before anything goes out", async () => {
    const { t } = await signedIn();
    const before = t.ms.graphCalls.length;
    for (const bad of [{ ...IDS, chatId: "../me" }, { ...IDS, messageId: "1/../2" }, { ...IDS, contentId: "a/../../b?x" }, {}]) {
      await expect(t.host.call("hostedContent", bad)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(t.ms.graphCalls.length).toBe(before);
  });

  it("says when the image is gone, and when Teams is signed out", async () => {
    const { t } = await signedIn(() => ({ status: 404, body: { error: { code: "NotFound" } } }));
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "not_found" });
    await t.host.call("signOut");
    await expect(t.host.call("hostedContent", IDS)).rejects.toThrow(NOT_SIGNED_IN);
  });

  it("drops an image whose answer came after a sign-out", async () => {
    const held = gate();
    const { t, reads } = await signedIn();
    t.ms.graphOverride = async (req) => {
      if (!req.url.includes("/hostedContents/")) return undefined;
      await held.p;
      return { status: 200, body: PNG };
    };
    const late = t.host.call("hostedContent", IDS).then(() => "image", (e: Error) => e.message);
    await until(() => reads().length === 1);
    await t.host.call("signOut");
    held.open();
    expect(await late).toMatch(/not signed in/);
  });

  it("forgets cached images with the account", async () => {
    const { t, reads } = await signedIn();
    await t.host.call("hostedContent", IDS);
    await t.host.call("signOut");
    await t.signIn();
    await t.host.call("hostedContent", IDS);
    expect(reads()).toHaveLength(2);
  });

  it("waits out the shared retry deadline, and a 429 on an image sets it", async () => {
    let answer: { status: number; body?: unknown; headers?: Record<string, string> } = { status: 429, headers: { "Retry-After": "60" }, body: { error: { code: "TooManyRequests" } } };
    const { t, reads } = await signedIn(() => answer);
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "rateLimited" });
    expect(await t.status()).toMatchObject({ errorKind: "rateLimited", retryAt: "2026-11-30T12:01:00.000Z" } satisfies Partial<TeamsStatus>);
    answer = { status: 200, body: PNG };
    // Before the deadline: nothing is asked of Graph.
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "rateLimited" });
    expect(reads()).toHaveLength(1);
    t.advance(60_000);
    expect((await t.host.call<HostedContent>("hostedContent", IDS)).mime).toBe("image/png");
  });

  it("tells an older Aura apart: no bytes from its http.fetch", async () => {
    const { t } = await signedIn();
    const fetch = t.host.api.http.fetch.bind(t.host.api.http);
    t.host.api.http.fetch = async (u, init) => {
      const r = await fetch(u, init);
      delete r.base64;
      return r;
    };
    await expect(t.host.call("hostedContent", IDS)).rejects.toMatchObject({ code: "unsupported", message: expect.stringMatching(/newer Aura/) });
  });

  it("is offered to paired computers (image bytes, no tokens)", async () => {
    const { readFileSync } = await import("node:fs");
    const manifest = JSON.parse(readFileSync(new URL("../../mod.json", import.meta.url), "utf8"));
    expect(manifest.remote.rpc).toContain(RPC.hostedContent);
    const { t } = await signedIn();
    const img = await t.host.call<HostedContent>("hostedContent", IDS, { kind: "remote", deviceId: "device-0001", deviceName: "PC" } as never);
    expect(img.mime).toBe("image/png");
    expect(JSON.stringify(img)).not.toContain("access-");
  });
});

describe("messages with images, cards and files", () => {
  const body = `<p>see <img src="https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(CHAT)}/messages/1700000000001/hostedContents/aW1nLTE%3D/$value" alt="shot"></p><attachment id="a1"></attachment>`;
  const withAll = () =>
    message("1700000000001", ANN, "2026-11-30T10:00:00Z", body, {
      attachments: [
        { id: "a1", contentType: "application/vnd.microsoft.card.adaptive", content: JSON.stringify({ type: "AdaptiveCard", body: [{ type: "TextBlock", text: "Deploy done" }], actions: [{ type: "Action.OpenUrl", title: "Open", url: "https://d.example" }] }) },
        { id: "f1", name: "plan.docx", contentType: "reference", contentUrl: "https://x.sharepoint.com/plan.docx" },
        { id: "q1", contentType: "messageReference", content: JSON.stringify({ messageId: "1699", messagePreview: "ship it?", messageSender: { user: { displayName: "Bob" } } }) },
      ],
    });

  it("carry the hosted images' ids and typed attachments to the UI", async () => {
    const t = await setup({ stored: "r" });
    t.ms.messages[CHAT] = [withAll()];
    const page = await t.host.call<MessagesPage>("messages", { chatId: CHAT });
    const m = page.messages[0];
    expect(m.images).toEqual([{ index: 0, element: "img", ...IDS, alt: "shot" }]);
    expect(m.attachments.map((a) => a.kind)).toEqual(["card", "file", "messageReference"]);
    expect(m.attachments[0]).toMatchObject({ kind: "card", images: [] });
  });

  it("read as text for agents: [image], the card's text, the file and the quote", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: CHAT })];
    await t.teams.sync();
    t.ms.messages[CHAT] = [withAll()];
    const text = String(await t.host.tool("read_chat", { chatId: CHAT }));
    expect(text).toContain(
      'Ann Example: see [image: shot] [card: Deploy done | Open (https://d.example)] [file: plan.docx] (replying to Bob: "ship it?")',
    );
  });
});
