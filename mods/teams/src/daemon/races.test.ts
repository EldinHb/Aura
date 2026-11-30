// Sign-out while work is under way: nothing from before it may touch tokens, the secret store,
// storage, the inbox, notifications, events or state afterwards.
import { describe, expect, it } from "vitest";
import type { AuthEvent, ChatsSnapshot, SendRequest, SendRequestResolved, SignInStart, TeamsStatus } from "../shared/types";
import { ACCOUNT_CHANGED } from "./teams";
import { ANN, chat, gate, preview } from "../test/fixtures";
import { setup, until } from "../test/setup";

const tokenBody = (n: string) => ({ status: 200, body: { token_type: "Bearer", access_token: `access-${n}`, expires_in: 3600, refresh_token: `refresh-${n}` } });

/** What may change after sign-out: snapshot of the observable state. */
function after(t: Awaited<ReturnType<typeof setup>>) {
  const mark = t.host.record.emitted.length;
  const notes = t.host.record.notifications.length;
  return {
    emittedSince: () => t.host.record.emitted.slice(mark),
    notificationsSince: () => t.host.record.notifications.slice(notes),
  };
}

describe("sign-out during", () => {
  it("a token refresh: the rotated token is dropped, never stored", async () => {
    const t = await setup({ stored: "refresh-old" });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    t.advance(56 * 60_000); // the access token needs a refresh
    const answer = gate<ReturnType<typeof tokenBody>>();
    t.ms.tokenAnswers.push(answer.p);
    const sync = t.teams.sync().then(
      () => "ok",
      (e: Error) => e.message,
    );
    await until(() => t.ms.tokenCalls.length === 2);
    const status = await t.host.call<TeamsStatus>("signOut");
    expect(status.state).toBe("signedOut");
    const since = after(t);
    answer.open(tokenBody("rotated"));
    expect(await sync).toMatch(/not signed in/);
    expect(t.store.value).toBeNull();
    expect(t.store.saves).not.toContain("refresh-rotated");
    expect(await t.status()).toMatchObject({ state: "signedOut", error: null });
    expect(since.emittedSince()).toEqual([]);
    expect(t.host.record.inbox).toEqual([]);
    expect(await t.host.call<ChatsSnapshot>("chats")).toEqual({ chats: [], lastSync: null });
  });

  it("a code exchange: the new sign-in is dropped", async () => {
    const t = await setup();
    const start = await t.host.call<SignInStart>("signIn");
    const answer = gate<ReturnType<typeof tokenBody>>();
    t.ms.tokenAnswers.push(answer.p);
    t.py!.browser({ code: "the-code", state: new URL(start.authUrl).searchParams.get("state")! });
    await until(() => t.ms.tokenCalls.length === 1);
    await t.host.call("signOut");
    const since = after(t);
    answer.open(tokenBody("late"));
    await new Promise((r) => setTimeout(r, 20));
    expect(t.store.value).toBeNull();
    expect(t.store.saves).toEqual([]);
    expect(await t.status()).toMatchObject({ state: "signedOut", user: null });
    expect(since.emittedSince()).toEqual([]);
    expect(t.ms.graphCalls).toEqual([]);
  });

  it("a poll: no chats, inbox, notifications or events from it", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [];
    await t.teams.sync(); // baseline
    const held = gate();
    t.ms.graphOverride = async (req) => {
      if (!req.url.includes("/me/chats?")) return undefined;
      await held.p;
      return { status: 200, body: { value: [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T11:00:00Z") })] } };
    };
    const listReads = () => t.ms.graphCalls.filter((c) => c.url.includes("/me/chats?")).length;
    const before = listReads();
    const poll = t.teams.poll();
    // The poll's own read of the list is now held.
    await until(() => listReads() > before);
    await t.host.call("signOut");
    const since = after(t);
    held.open();
    expect(await poll).toBe(-1);
    expect(since.emittedSince()).toEqual([]);
    expect(since.notificationsSince()).toEqual([]);
    expect(t.host.record.inbox).toEqual([]);
    expect(t.host.kv.get("snapshot")).toEqual({ chats: [], lastSync: null, userId: null });
    expect(await t.host.call<ChatsSnapshot>("chats")).toEqual({ chats: [], lastSync: null });
  });

  it("a Keychain write: the deletion waits for it and wins", async () => {
    const t = await setup({ stored: "refresh-old" });
    t.advance(56 * 60_000);
    const write = gate();
    t.store.holdSave = write.p;
    const sync = t.teams.sync().catch(() => {});
    await until(() => t.ms.tokenCalls.length === 2);
    await new Promise((r) => setTimeout(r, 5)); // the save is now waiting
    const out = t.host.call<TeamsStatus>("signOut");
    write.open();
    await out;
    await sync;
    // The rotated token's write (started before the sign-out) finished first; then the deletion.
    expect(t.store.log).toEqual(["save:refresh-1", "save:refresh-2", "clear"]);
    expect(t.store.value).toBeNull();
  });
});

describe("sign-out", () => {
  it("shows a warning when the stored sign-in cannot be removed", async () => {
    const t = await setup({ stored: "r" });
    t.store.failClear = true;
    const s = await t.host.call<TeamsStatus>("signOut");
    expect(s).toMatchObject({ state: "signedOut", errorKind: "system" });
    expect(s.error).toMatch(/could not be removed \(1 Keychain item\(s\) could not be deleted/);
    expect(t.events<AuthEvent>("auth").at(-1)).toMatchObject({ ok: false });
  });
});

describe("an account switch", () => {
  /** Signs out and in again as a new account (new tokens), as the user would. */
  async function switchAccount(t: Awaited<ReturnType<typeof setup>>) {
    await t.host.call("signOut");
    const start = await t.host.call<SignInStart>("signIn");
    const before = t.events("auth").length;
    t.py!.browser({ code: "code-of-the-other-account", state: new URL(start.authUrl).searchParams.get("state")! });
    await until(() => t.events("auth").length > before);
    expect((await t.status()).state).toBe("signedIn");
  }

  it("stops an approved agent message whose audit write outlasted the old account", async () => {
    const t = await setup({ stored: "r", teams: { approvalMs: 60_000, toolWaitMs: 60_000 } });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const call = t.host.tool("send_message", { chatId: "c1", text: "for the old account" }, "s1").then(String, (e: Error) => `error: ${e.message}`);
    await until(() => t.events<SendRequest>("sendRequest").length === 1);
    const req = t.events<SendRequest>("sendRequest")[0];
    // Hold the audit's pending write.
    const write = gate();
    const real = t.host.api.storage.collection.bind(t.host.api.storage);
    t.host.api.storage.collection = ((name: string) => {
      const col = real(name);
      if (name !== "agentSendAudit") return col;
      return { ...col, put: async (id: string, doc: any) => (doc.status === "pending" ? write.p.then(() => col.put(id, doc)) : col.put(id, doc)) };
    }) as typeof t.host.api.storage.collection;
    const approve = t.host.call("approveSend", { id: req.id }).then(() => "sent", (e: Error) => e.message);
    await switchAccount(t);
    write.open();
    expect(await approve).toBe(ACCOUNT_CHANGED);
    expect(t.ms.graphCalls.filter((c) => c.method === "POST" && c.url.endsWith("/messages"))).toEqual([]);
    expect(await call).toBe(`error: Not sent: ${ACCOUNT_CHANGED}`);
    expect(t.events<SendRequestResolved>("sendRequestResolved").at(-1)).toEqual({ id: req.id, outcome: "failed", error: ACCOUNT_CHANGED });
    const audit = [...(t.host.collections.get("agentSendAudit")?.values() ?? [])] as Array<{ status: string }>;
    expect(audit.map((a) => a.status)).toEqual(["failed"]);
  });

  it("does not retry a send with the new account's token after a 401 that came after the switch", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const answer = gate();
    let first = true;
    t.ms.graphOverride = async (req) => {
      if (req.method === "POST" && req.url.endsWith("/chats/c1/messages") && first) {
        first = false;
        await answer.p;
        return { status: 401, body: { error: { code: "InvalidAuthenticationToken", message: "expired" } } };
      }
      return undefined;
    };
    const send = t.host.call("send", { chatId: "c1", text: "hello" }).then(() => "sent", (e: Error) => e.message);
    await until(() => !first);
    await switchAccount(t);
    // Graph answers the old account's request with 401 only now.
    answer.open();
    expect(await send).toMatch(/not signed in/);
    const posts = t.ms.graphCalls.filter((c) => c.method === "POST" && c.url.endsWith("/chats/c1/messages"));
    expect(posts.map((p) => p.headers.Authorization)).toEqual(["Bearer access-1"]);
  });
});

describe("a sign-in still starting", () => {
  it("is cancelled by sign-out or cancel: its listener stops as soon as it is up", async () => {
    const ready = gate();
    const t = await setup({ holdReady: ready.p });
    const start = t.host.call<SignInStart>("signIn").then(() => "started", (e: Error) => e.message);
    await until(() => t.py!.runs.length === 1);
    // The attempt is registered: pasting now says so.
    await expect(t.host.call("completeSignIn", { redirectUrl: "http://localhost:1/?code=x&state=y" })).rejects.toThrow(/still starting/);
    expect((await t.host.call<TeamsStatus>("cancelSignIn")).state).toBe("signedOut");
    ready.open();
    expect(await start).toBe("The sign-in was cancelled before it started.");
    await until(() => t.py!.runs[0].finished);
    expect((await t.status()).state).toBe("signedOut");
    await expect(t.host.call("completeSignIn", { redirectUrl: "http://localhost:1/?code=x&state=y" })).rejects.toThrow(/No sign-in is waiting/);
  });

  it("is replaced by a newer sign-in", async () => {
    const ready = gate();
    const t = await setup({ holdReady: ready.p });
    const first = t.host.call<SignInStart>("signIn").then(() => "started", (e: Error) => e.message);
    await until(() => t.py!.runs.length === 1);
    const second = t.host.call<SignInStart>("signIn");
    ready.open();
    expect(await first).toBe("The sign-in was cancelled before it started.");
    const s = await second;
    await until(() => t.py!.runs[0].finished);
    expect(t.py!.runs[1].finished).toBe(false);
    expect(s.redirectUri).toBe(`http://localhost:${t.py!.runs[1].port}`);
  });
});

describe("a replacement sign-in", () => {
  it("that was waiting for the old listener to stop is ended by a sign-out meanwhile", async () => {
    const t = await setup();
    await t.host.call<SignInStart>("signIn");
    expect(t.py!.runs).toHaveLength(1);
    // Pause the old listener's cancellation (its cancel file).
    const cancelled = gate();
    const write = t.host.api.fs.writeText.bind(t.host.api.fs);
    t.host.api.fs.writeText = async (path: string, text: string) => {
      if (path.endsWith("/cancel")) await cancelled.p;
      return write(path, text);
    };
    const replacement = t.host.call<SignInStart>("signIn").then(
      (s) => s,
      (e: Error) => e.message,
    );
    await new Promise((r) => setTimeout(r, 5));
    expect((await t.host.call<TeamsStatus>("signOut")).state).toBe("signedOut");
    cancelled.open();
    expect(await replacement).toBe("The sign-in was cancelled.");
    // No new listener, no sign-in in progress, nothing to finish.
    await new Promise((r) => setTimeout(r, 20));
    expect(t.py!.runs).toHaveLength(1);
    expect((await t.status()).state).toBe("signedOut");
    await expect(t.host.call("completeSignIn", { redirectUrl: "http://localhost:1/?code=x&state=y" })).rejects.toThrow(/No sign-in is waiting/);
    expect(t.ms.tokenCalls).toEqual([]);
  });

  it("that was waiting is ended by cancelSignIn too", async () => {
    const t = await setup();
    await t.host.call<SignInStart>("signIn");
    const cancelled = gate();
    const write = t.host.api.fs.writeText.bind(t.host.api.fs);
    t.host.api.fs.writeText = async (path: string, text: string) => {
      if (path.endsWith("/cancel")) await cancelled.p;
      return write(path, text);
    };
    const replacement = t.host.call<SignInStart>("signIn").then(() => "started", (e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 5));
    const cancel = t.host.call<TeamsStatus>("cancelSignIn");
    cancelled.open();
    expect((await cancel).state).toBe("signedOut");
    expect(await replacement).toBe("The sign-in was cancelled.");
    expect(t.py!.runs).toHaveLength(1);
  });
});

describe("messages()", () => {
  it("returns nothing when the session ended while the agent labels were read", async () => {
    const t = await setup({ stored: "r" });
    t.ms.messages.c1 = [];
    const held = gate();
    const real = t.host.api.storage.collection.bind(t.host.api.storage);
    t.host.api.storage.collection = ((name: string) => {
      const col = real(name);
      return name === "agentSends" ? { ...col, all: () => held.p.then(() => col.all()) } : col;
    }) as typeof t.host.api.storage.collection;
    const page = t.host.call("messages", { chatId: "c1" }).then(() => "page", (e: Error) => e.message);
    await until(() => t.ms.graphCalls.some((c) => c.url.includes("/me/chats/c1/messages")));
    await new Promise((r) => setTimeout(r, 5));
    await t.host.call("signOut");
    held.open();
    expect(await page).toMatch(/not signed in/);
  });
});
