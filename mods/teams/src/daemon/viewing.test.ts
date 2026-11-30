// Viewers (`viewing {viewerId, chatId, focused}`): per-viewer leases, notifications muted by any
// live focused viewer, edits watched in every viewed chat (and caught up on return), throttling.
import { describe, expect, it } from "vitest";
import type { MessagesChangedEvent, TeamsStatus } from "../shared/types";
import { MAX_WATCHED_CHATS } from "../shared/types";
import { ANN, chat, gate, message, preview } from "../test/fixtures";
import { setup, until } from "../test/setup";
import { VIEWING_TTL_POLLS } from "./teams";

const m = (id: string, over: Record<string, unknown> = {}) =>
  message(id, ANN, `2026-11-30T10:0${id}:00Z`, `<p>m${id}</p>`, { lastModifiedDateTime: `2026-11-30T10:0${id}:00Z`, ...over });
const edited = (id: string) => m(id, { body: { contentType: "html", content: `<p>m${id}, edited</p>` }, lastEditedDateTime: "2026-11-30T11:00:00Z", lastModifiedDateTime: "2026-11-30T11:00:00Z" });

async function signedIn() {
  const t = await setup({ stored: "r" });
  t.ms.chats = [];
  await t.teams.sync();
  const reads = (chatId: string) => t.ms.graphCalls.filter((c) => c.url.includes(`/me/chats/${chatId}/messages`)).length;
  const view = (viewerId: string, chatId: string | null, focused = true) => t.host.call("viewing", { viewerId, chatId, focused });
  return { t, reads, view };
}

describe("viewers", () => {
  it("each keep their own lease; any live focused viewer mutes that chat's notifications", async () => {
    const { t, view } = await signedIn();
    let n = 0;
    const arrive = async (chatId: string) => {
      n++;
      const at = `2026-11-30T10:${String(n).padStart(2, "0")}:00Z`;
      (t.ms.messages[chatId] ??= []).push(message(String(n), ANN, at));
      t.ms.chats = [chat({ id: chatId, lastMessagePreview: preview(String(n), ANN, at) })];
      await t.teams.sync();
    };
    await view("window-a", "c1", true);
    await view("window-b", "c2", false);
    // B's report does not replace A's.
    await arrive("c1");
    expect(t.host.record.notifications).toEqual([]);
    await arrive("c2");
    expect(t.host.record.notifications.map((x) => x.target)).toEqual(["c2"]);
    // A goes stale while B keeps reporting: c1 is notified again.
    t.advance(VIEWING_TTL_POLLS * 30_000 + 1);
    await view("window-b", "c2", false);
    await arrive("c1");
    expect(t.host.record.notifications.map((x) => x.target)).toEqual(["c2", "c1"]);
    // Both show c1, one focused: muted; the focused one leaves: notified.
    await view("window-a", "c1", true);
    await view("window-b", "c1", false);
    await arrive("c1");
    expect(t.host.record.notifications).toHaveLength(2);
    await view("window-a", null, true);
    await arrive("c1");
    expect(t.host.record.notifications).toHaveLength(3);
  });

  it("watch every viewed chat for edits, at most MAX_WATCHED_CHATS, the most recent first", async () => {
    const { t, reads, view } = await signedIn();
    for (let i = 1; i <= 7; i++) {
      t.ms.messages[`c${i}`] = [];
      t.advance(1);
      await view(`w${i}`, `c${i}`, false);
    }
    await t.teams.poll();
    const read = [1, 2, 3, 4, 5, 6, 7].filter((i) => reads(`c${i}`) > 0);
    expect(MAX_WATCHED_CHATS).toBe(5);
    expect(read).toEqual([3, 4, 5, 6, 7]);
  });

  it("an old UI without viewerId still works as one viewer", async () => {
    const { t, reads } = await signedIn();
    t.ms.messages.c1 = [];
    await t.host.call("viewing", { chatId: "c1", focused: true });
    await t.teams.poll();
    expect(reads("c1")).toBe(1);
    await expect(t.host.call("viewing", { viewerId: 42, chatId: "c1", focused: true })).rejects.toThrow(/viewerId/);
  });
});

describe("edits", () => {
  it("made while a chat was hidden arrive when it is shown again", async () => {
    const { t, view } = await signedIn();
    t.ms.messages.c1 = [m("1"), m("2")];
    t.ms.messages.c2 = [];
    await view("w", "c1");
    await t.host.call("messages", { chatId: "c1" }); // what the UI showed
    await view("w", "c2"); // switched away
    t.ms.messages.c1 = [m("1"), edited("2")];
    await t.teams.poll();
    expect(t.events("messagesChanged")).toEqual([]);
    await view("w", "c1"); // back: checked at once
    await t.teams.editCheck;
    const ev = t.events<MessagesChangedEvent>("messagesChanged");
    expect(ev.map((e) => [e.chatId, e.messages.map((x) => [x.id, x.text])])).toEqual([["c1", [["2", "m2, edited"]]]]);
    // Not again on the next poll.
    await t.teams.poll();
    expect(t.events("messagesChanged")).toHaveLength(1);
  });

  it("an agent's read of a hidden chat does not swallow an edit: it is reported, not lost", async () => {
    const { t, view } = await signedIn();
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    t.ms.messages.c1 = [m("1"), m("2")];
    t.ms.messages.c2 = [];
    await view("w", "c1");
    await t.host.call("messages", { chatId: "c1" });
    await view("w", "c2"); // hidden
    t.ms.messages.c1 = [m("1"), edited("2")];
    // An agent reads the chat while its tab is hidden.
    expect(await t.host.tool("read_chat", { chatId: "c1" })).toContain("m2, edited");
    await view("w", "c1"); // back
    await t.teams.editCheck;
    await t.teams.poll();
    const ev = t.events<MessagesChangedEvent>("messagesChanged");
    expect(ev.flatMap((e) => e.messages.map((x) => [e.chatId, x.id, x.text]))).toEqual([["c1", "2", "m2, edited"]]);
  });

  it("the check on showing a chat again backs off on 429 like a poll, and is skipped while backing off", async () => {
    const { t, reads, view } = await signedIn();
    t.ms.messages.c1 = [m("1")];
    t.ms.messages.c2 = [];
    await view("w", "c1", false);
    await t.host.call("messages", { chatId: "c1" });
    await view("w", "c2", false);
    t.ms.graphOverride = (req) =>
      req.url.includes("/me/chats/c1/messages") ? { status: 429, headers: { "Retry-After": "120" }, body: { error: { code: "TooManyRequests" } } } : undefined;
    await view("w", "c1", false); // shown again: checked at once, and throttled
    await t.teams.editCheck;
    expect(await t.status()).toMatchObject({ errorKind: "rateLimited", retryAt: "2026-11-30T12:02:00.000Z" } satisfies Partial<TeamsStatus>);
    const before = reads("c1");
    await view("w", "c2", false);
    await view("w", "c1", false); // while backing off: no check
    await t.teams.editCheck;
    expect(reads("c1")).toBe(before);
  });

  it("a backoff set by a show-again check while a poll was under way holds for that poll", async () => {
    const { t, reads, view } = await signedIn();
    t.ms.messages.c1 = [m("1")];
    t.ms.messages.c2 = [];
    await view("w", "c1", false);
    await t.host.call("messages", { chatId: "c1" });
    await view("w", "c2", false);
    const list = gate();
    let throttleC1 = true;
    t.ms.graphOverride = async (req) => {
      if (req.url.includes("/me/chats?")) {
        await list.p;
        return undefined;
      }
      if (req.url.includes("/me/chats/c1/messages") && throttleC1) {
        throttleC1 = false;
        return { status: 429, headers: { "Retry-After": "120" }, body: { error: { code: "TooManyRequests" } } };
      }
      return undefined;
    };
    // A poll starts and waits for its chat list…
    const poll = t.teams.poll();
    await until(() => t.ms.graphCalls.some((c) => c.url.includes("/me/chats?")));
    // …meanwhile c1 is shown again and its check is throttled.
    await view("w", "c1", false);
    await t.teams.editCheck;
    expect(await t.status()).toMatchObject({ errorKind: "rateLimited", retryAt: "2026-11-30T12:02:00.000Z" } satisfies Partial<TeamsStatus>);
    const c1Reads = reads("c1");
    list.open();
    // The poll does not ask for c1 again, keeps the backoff and waits it out.
    expect(await poll).toBe(120_000);
    expect(reads("c1")).toBe(c1Reads);
    expect(await t.status()).toMatchObject({ errorKind: "rateLimited", retryAt: "2026-11-30T12:02:00.000Z" } satisfies Partial<TeamsStatus>);
    // Once the deadline passed, the next poll goes through and clears it.
    t.advance(120_000);
    await view("w", "c1", false);
    expect(await t.teams.poll()).toBe(30_000);
    expect(await t.status()).toMatchObject({ errorKind: null, retryAt: null });
  });

  it("checking is throttled with the rest of the poll: Retry-After, retryAt, failures kept until all succeed", async () => {
    const { t, view } = await signedIn();
    t.ms.messages.c1 = [m("1")];
    await view("w", "c1", false);
    let answer: { status: number; headers?: Record<string, string>; body?: unknown } | undefined = {
      status: 429,
      headers: { "Retry-After": "90" },
      body: { error: { code: "TooManyRequests" } },
    };
    t.ms.graphOverride = (req) => (req.url.includes("/me/chats/c1/messages") ? answer : undefined);
    expect(await t.teams.poll()).toBe(90_000);
    expect(await t.status()).toMatchObject({ errorKind: "rateLimited", retryAt: "2026-11-30T12:01:30.000Z" } satisfies Partial<TeamsStatus>);
    // The chat list alone succeeding does not reset the count.
    t.advance(90_000);
    await view("w", "c1", false);
    answer = { status: 503, headers: { "Retry-After": "1" }, body: { error: { code: "ServiceUnavailable" } } };
    expect(await t.teams.poll()).toBe(60_000);
    t.advance(60_000);
    await view("w", "c1", false);
    answer = undefined;
    expect(await t.teams.poll()).toBe(30_000);
    expect(await t.status()).toMatchObject({ error: null, errorKind: null, retryAt: null });
  });

  it("a chat Graph refuses (404) is skipped without backing off", async () => {
    const { t, view } = await signedIn();
    await view("w", "gone", false);
    t.ms.graphOverride = (req) => (req.url.includes("/me/chats/gone/messages") ? { status: 404, body: { error: { code: "NotFound" } } } : undefined);
    expect(await t.teams.poll()).toBe(30_000);
    expect((await t.status()).error).toBeNull();
  });
});
