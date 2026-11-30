import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { activate } from "../daemon";
import type { AuthEvent, ChatsSnapshot, MessagesPage, NewMessagesEvent, SignInStart, TeamsMessage, TeamsStatus } from "../shared/types";
import { challengeFor } from "./pkce";
import { NOT_SIGNED_IN, VIEWING_TTL_POLLS } from "./teams";
import { SENDING_OFF, toolsWhileConfigured } from "./tools";
import {
  ANN,
  chat,
  CLIENT_ID,
  everythingVisible,
  fakeMicrosoft,
  ME,
  MemoryStore,
  message,
  preview,
  routeEnv,
  TENANT_ID,
} from "../test/fixtures";
import { ENV, setup, until } from "../test/setup";

describe("configuration", () => {
  it("is unconfigured, naming the missing variable, and offers agents no tools", async () => {
    const t = await setup({ env: { AURA_TEAMS_CLIENT_ID: CLIENT_ID } });
    const s = await t.status();
    expect(s).toMatchObject({ state: "unconfigured", signedIn: false, errorKind: "config" });
    expect(s.error).toContain("AURA_TEAMS_TENANT_ID is not set");
    await expect(t.host.call("signIn")).rejects.toThrow(/AURA_TEAMS_TENANT_ID is not set/);
    expect(t.host.tools()).toEqual([]);
    await expect(t.host.tool("list_chats", {})).rejects.toThrow(/not registered/);
    expect(t.ms.tokenCalls).toHaveLength(0);
  });

  it("adds the tools once the variables are there (read again on sign-in)", async () => {
    const env: Record<string, string | undefined> = { AURA_TEAMS_CLIENT_ID: CLIENT_ID };
    const t = await setup({ env });
    expect(t.host.tools()).toEqual([]);
    env.AURA_TEAMS_TENANT_ID = TENANT_ID;
    await t.host.call("signIn");
    expect(await t.status()).toMatchObject({ state: "signingIn", error: null });
    expect(t.host.tools().map((d) => d.name)).toEqual(["list_chats", "read_chat", "send_message", "send_status"]);
    await expect(t.host.tool("list_chats", {})).rejects.toThrow(NOT_SIGNED_IN);
  });

  it("refuses ids that are not GUIDs", async () => {
    const t = await setup({ env: { ...ENV, AURA_TEAMS_CLIENT_ID: "my-app" } });
    expect((await t.status()).error).toContain("AURA_TEAMS_CLIENT_ID is not a GUID");
  });

  it("works on macOS only (the Keychain), without tools elsewhere", async () => {
    const t = await setup({ platform: "linux" });
    expect(await t.status()).toMatchObject({ state: "unconfigured", error: expect.stringContaining("macOS") });
    expect(t.host.tools()).toEqual([]);
  });

  it("is signed out with a good config and no Keychain item; tools stay and say to sign in", async () => {
    const t = await setup();
    expect(t.host.tools()).toHaveLength(4);
    expect(await t.status()).toMatchObject({ state: "signedOut", error: null });
    await expect(t.host.tool("list_chats", {})).rejects.toThrow(NOT_SIGNED_IN);
    await expect(t.host.tool("read_chat", { chatId: "c" })).rejects.toThrow(NOT_SIGNED_IN);
    await expect(t.host.call("chats")).resolves.toEqual({ chats: [], lastSync: null });
  });
});

describe("sign-in", () => {
  it("runs auth code + PKCE through the listener: redeems the code, keeps the refresh token in the Keychain only", async () => {
    const t = await setup();
    const start = await t.signIn();
    expect(start.listening).toBe(true);
    expect(start.redirectUri).toBe(`http://localhost:${t.py!.last().port}`);
    const url = new URL(start.authUrl);
    expect(url.pathname).toBe(`/${TENANT_ID}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(start.redirectUri);
    expect(t.py!.last().state).toBe(url.searchParams.get("state"));

    const redeem = t.ms.tokenCalls[0];
    expect(redeem).toMatchObject({ client_id: CLIENT_ID, grant_type: "authorization_code", code: "the-code", redirect_uri: start.redirectUri });
    expect(challengeFor(redeem.code_verifier)).toBe(url.searchParams.get("code_challenge"));
    expect(t.store.value).toBe("refresh-1");

    expect(t.events<AuthEvent>("auth").at(-1)).toMatchObject({ ok: true, error: null, status: { state: "signedIn", user: { id: ME.id, displayName: ME.displayName } } });
    expect(await t.status()).toMatchObject({ state: "signedIn", signedIn: true, user: { id: ME.id, mail: ME.mail } });
    expect(t.ms.graphCalls[0].headers.Authorization).toBe("Bearer access-1");

    const visible = everythingVisible(t.host);
    for (const secret of ["access-1", "refresh-1", "the-code", redeem.code_verifier]) expect(visible).not.toContain(secret);
  });

  it("finishes with a pasted redirect URL when python3 cannot listen", async () => {
    const t = await setup({ python: false });
    const start = await t.host.call<SignInStart>("signIn");
    expect(start.listening).toBe(false);
    expect(await t.status()).toMatchObject({ state: "signingIn" });
    const state = new URL(start.authUrl).searchParams.get("state");
    await expect(t.host.call("completeSignIn", { redirectUrl: `${start.redirectUri}/?code=x&state=wrong` })).rejects.toThrow(/state does not match/);
    await expect(t.host.call("completeSignIn", { redirectUrl: `http://localhost:1/?code=x&state=${state}` })).rejects.toThrow(/another sign-in/);
    const s = await t.host.call<TeamsStatus>("completeSignIn", { redirectUrl: `${start.redirectUri}/?code=pasted&state=${state}&session_state=z` });
    expect(s.state).toBe("signedIn");
    expect(t.ms.tokenCalls[0]).toMatchObject({ code: "pasted", redirect_uri: start.redirectUri });
  });

  it("a pasted URL stops the listener, and a second sign-in replaces the first", async () => {
    const t = await setup();
    const first = await t.host.call<SignInStart>("signIn");
    const second = await t.host.call<SignInStart>("signIn");
    await until(() => t.py!.runs[0].finished);
    const state = new URL(second.authUrl).searchParams.get("state");
    expect(new URL(first.authUrl).searchParams.get("state")).not.toBe(state);
    await t.host.call("completeSignIn", { redirectUrl: `${second.redirectUri}/?code=c&state=${state}` });
    await until(() => t.py!.runs[1].finished);
    expect(t.ms.tokenCalls).toHaveLength(1);
    await expect(t.host.call("completeSignIn", { redirectUrl: `${second.redirectUri}/?code=c&state=${state}` })).rejects.toThrow(/No sign-in is waiting/);
  });

  it("reports a declined sign-in", async () => {
    const t = await setup();
    const start = await t.host.call<SignInStart>("signIn");
    const state = new URL(start.authUrl).searchParams.get("state")!;
    t.py!.browser({ error: "access_denied", error_description: "AADSTS65004: User declined to consent.\r\nTrace ID: x", state });
    await until(() => t.events("auth").length > 0);
    expect(t.events<AuthEvent>("auth")[0]).toMatchObject({ ok: false, error: "Sign-in did not finish: AADSTS65004: User declined to consent." });
    expect(await t.status()).toMatchObject({ state: "signedOut", errorKind: "auth" });
    expect(t.ms.tokenCalls).toHaveLength(0);
  });

  it("reports a code Entra refuses", async () => {
    const t = await setup();
    t.ms.tokenAnswers.push({ status: 400, body: { error: "invalid_grant", error_description: "AADSTS70008: The provided authorization code or refresh token has expired.\r\nTrace ID: 1" } });
    await t.signIn();
    expect(t.events<AuthEvent>("auth").at(-1)?.error).toBe("Sign-in failed: AADSTS70008: The provided authorization code or refresh token has expired.");
    expect(t.store.value).toBeNull();
  });

  it("can be cancelled", async () => {
    const t = await setup();
    await t.host.call("signIn");
    expect((await t.host.call<TeamsStatus>("cancelSignIn")).state).toBe("signedOut");
    await until(() => t.py!.last().finished);
  });
});

describe("the kept sign-in", () => {
  it("starts signed in from the Keychain and keeps a rotated refresh token", async () => {
    const t = await setup({ stored: "refresh-old" });
    expect(t.ms.tokenCalls[0]).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-old", client_id: CLIENT_ID });
    expect(t.store.value).toBe("refresh-1");
    expect(await t.status()).toMatchObject({ state: "signedIn", user: { id: ME.id } });
  });

  it("is signed out when the refresh token is refused (invalid_grant), and forgets the account", async () => {
    const snapshot = { chats: [{ id: "old" }], lastSync: "2026-11-29T00:00:00Z", userId: ME.id };
    const t = await setup({ stored: "refresh-old", snapshot });
    expect(t.store.value).toBe("refresh-1");
    // Later the refresh token is revoked.
    t.advance(2 * 3600_000);
    t.ms.tokenAnswers.push({ status: 400, body: { error: "invalid_grant", error_description: "AADSTS50173: The provided grant has expired due to it being revoked." } });
    expect(await t.teams.poll()).toBe(-1);
    const s = await t.status();
    expect(s).toMatchObject({ state: "signedOut", errorKind: "auth" });
    expect(s.error).toContain("AADSTS50173");
    expect(t.store.value).toBeNull();
    expect(t.events<AuthEvent>("auth").at(-1)).toMatchObject({ ok: false });
    expect(await t.host.call("chats")).toEqual({ chats: [], lastSync: null });
    expect(t.host.record.inbox).toEqual([]);
    await expect(t.host.tool("list_chats", {})).rejects.toThrow(NOT_SIGNED_IN);
  });

  it("is signed out at start-up when the kept token is refused", async () => {
    const host = createTestHost({ id: "teams" });
    (host.api.mod as { platform: string }).platform = "macos";
    routeEnv(host, ENV);
    const ms = fakeMicrosoft(host);
    ms.tokenAnswers.push({ status: 400, body: { error: "invalid_grant", error_description: "AADSTS700082: The refresh token has expired due to inactivity." } });
    const store = new MemoryStore();
    store.value = "refresh-old";
    const { teams } = activate(host.api, { store: () => store, loop: false });
    await teams.started();
    expect(teams.status()).toMatchObject({ state: "signedOut", errorKind: "auth", error: expect.stringContaining("AADSTS700082") });
    expect(store.clears).toBe(1);
  });

  it("stays signed in when Microsoft cannot be reached at start-up", async () => {
    const host = createTestHost({ id: "teams" });
    (host.api.mod as { platform: string }).platform = "macos";
    routeEnv(host, ENV);
    const ms = fakeMicrosoft(host);
    ms.tokenAnswers.push({ status: 503, body: { error: "temporarily_unavailable" } });
    const store = new MemoryStore();
    store.value = "refresh-old";
    const { teams } = activate(host.api, { store: () => store, loop: false });
    await teams.started();
    expect(teams.status()).toMatchObject({ state: "signedIn", errorKind: "network" });
    expect(store.value).toBe("refresh-old");
  });

  it("refreshes the access token before it expires, and once on a 401", async () => {
    const t = await setup({ stored: "refresh-old" });
    await t.teams.sync();
    expect(t.ms.tokenCalls).toHaveLength(1);
    t.advance(56 * 60_000); // within 5 minutes of expiry
    await t.teams.sync();
    expect(t.ms.tokenCalls).toHaveLength(2);
    let once = true;
    t.ms.graphOverride = (req) => {
      if (once && req.url.includes("/me/chats?")) {
        once = false;
        return { status: 401, body: { error: { code: "InvalidAuthenticationToken", message: "expired" } } };
      }
      return undefined;
    };
    await t.teams.sync();
    expect(t.ms.tokenCalls).toHaveLength(3);
    expect(t.ms.graphCalls.at(-1)?.headers.Authorization).toBe("Bearer access-3");
  });

  it("keeps the tools after sign-out (they answer with the sign-in error)", async () => {
    const t = await setup({ stored: "r" });
    await t.host.call("signOut");
    expect(t.host.tools()).toHaveLength(4);
    await expect(t.host.tool("read_chat", { chatId: "c1" })).rejects.toThrow(NOT_SIGNED_IN);
  });

  it("signs out: Keychain, cache and inbox cleared", async () => {
    const t = await setup({ stored: "refresh-old" });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    await t.teams.sync();
    expect(t.host.record.inbox).toHaveLength(1);
    const s = await t.host.call<TeamsStatus>("signOut");
    expect(s).toMatchObject({ state: "signedOut", user: null, error: null });
    expect(t.store.value).toBeNull();
    expect(t.host.record.inbox).toEqual([]);
    expect(t.host.kv.get("snapshot")).toEqual({ chats: [], lastSync: null, userId: null });
    await expect(t.host.call("messages", { chatId: "c1" })).rejects.toThrow(NOT_SIGNED_IN);
  });
});

describe("polling", () => {
  it("backs off with Retry-After on 429, doubles on errors, and recovers", async () => {
    const t = await setup({ stored: "r" });
    let answer: { status: number; headers?: Record<string, string>; body?: unknown } | undefined = { status: 429, headers: { "Retry-After": "120" }, body: { error: { code: "TooManyRequests" } } };
    t.ms.graphOverride = (req) => (req.url.includes("/me/chats?") ? answer : undefined);
    expect(await t.teams.poll()).toBe(120_000);
    // The time of the next try, for a countdown: now (12:00:00) + 120 s.
    expect(await t.status()).toMatchObject({ state: "signedIn", errorKind: "rateLimited", retryAt: "2026-11-30T12:02:00.000Z" });
    expect(t.events<TeamsStatus>("status").at(-1)?.retryAt).toBe("2026-11-30T12:02:00.000Z");
    // Before the deadline a poll asks Graph nothing and says how long is left.
    const calls = t.ms.graphCalls.length;
    t.advance(20_000);
    expect(await t.teams.poll()).toBe(100_000);
    expect(t.ms.graphCalls.length).toBe(calls);
    t.advance(100_000);
    answer = { status: 500, body: { error: { code: "InternalServerError", message: "boom" } } };
    // Failures in a row: the poll interval, doubled each time (each poll after the last wait).
    const after = async () => {
      const wait = await t.teams.poll();
      t.advance(wait);
      return wait;
    };
    expect(await after()).toBe(60_000);
    expect(await after()).toBe(120_000);
    t.advance(-1); // just before the deadline: the status still shows it
    expect(await t.teams.poll()).toBe(1);
    t.advance(1);
    expect(await t.teams.poll()).toBe(240_000);
    expect((await t.status()).errorKind).toBe("network");
    expect((await t.status()).retryAt).toBe("2026-11-30T12:09:00.000Z");
    t.advance(240_000);
    answer = undefined;
    expect(await t.teams.poll()).toBe(30_000);
    expect(await t.status()).toMatchObject({ error: null, errorKind: null, retryAt: null });
  });

  it("caps the back-off and keeps the poll interval at 10 s or more", async () => {
    const t = await setup({ stored: "r", settings: { pollSeconds: 2 } });
    expect(t.teams.pollMs()).toBe(10_000);
    expect(t.teams.backoffMs(20, null)).toBe(10 * 60_000);
    expect(t.teams.backoffMs(1, 90_000)).toBe(90_000);
  });

  it("notifies about new messages from others once, counts unread, and keeps the inbox to unread chats", async () => {
    const t = await setup({ stored: "r" });
    const group = chat({
      id: "g1",
      chatType: "group",
      topic: "Release",
      lastMessagePreview: preview("5", ME, "2026-11-30T09:30:00Z"),
      members: [ME, ANN].map((m) => ({ displayName: m.displayName, userId: m.id })),
    });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z", "first") }), group];
    const first = await t.teams.sync();
    // The first sync only learns what is there.
    expect(t.host.record.notifications).toEqual([]);
    expect(first.chats.map((c) => [c.id, c.unread])).toEqual([["c1", true], ["g1", false]]);
    expect(t.host.record.inbox).toEqual([{ id: "c1", title: "Ann Example", detail: "Ann Example: first", at: "2026-11-30T10:00:00Z", unread: true, data: { kind: "chat", chatId: "c1" } }]);

    // Two new messages in the group, one in the 1:1.
    t.ms.messages.g1 = [message("6", ANN, "2026-11-30T11:00:00Z", "<p>one</p>"), message("7", ANN, "2026-11-30T11:01:00Z", "<p>two &amp; more</p>")];
    t.ms.messages.c1 = [message("1", ANN, "2026-11-30T10:00:00Z", "first"), message("2", ANN, "2026-11-30T11:02:00Z", "<p>second</p>")];
    t.ms.chats = [
      chat({ id: "c1", lastMessagePreview: preview("2", ANN, "2026-11-30T11:02:00Z", "second") }),
      { ...group, lastMessagePreview: preview("7", ANN, "2026-11-30T11:01:00Z", "two & more") },
    ];
    const second = await t.teams.sync();
    expect(second.chats.map((c) => [c.id, c.unread, c.unreadCount])).toEqual([["c1", true, 2], ["g1", true, 2]]);
    expect(t.host.record.notifications).toEqual([
      { title: "Ann Example", body: "second", target: "c1" },
      { title: "Ann Example in Release", body: "two & more (+1 more)", target: "g1" },
    ]);
    const news = t.events<NewMessagesEvent>("newMessages");
    expect(news.map((n) => [n.chatId, n.chatTitle, n.messages.map((m) => m.id)])).toEqual([["c1", "Ann Example", ["2"]], ["g1", "Release", ["6", "7"]]]);
    expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1", "g1"]);

    // Nothing new: nothing announced, counts kept.
    const third = await t.teams.sync();
    expect(t.host.record.notifications).toHaveLength(2);
    expect(third.chats.find((c) => c.id === "g1")?.unreadCount).toBe(2);
    expect(t.events("chats").length).toBeGreaterThanOrEqual(3);
    expect((await t.status()).lastSync).toBe("2026-11-30T12:00:00.000Z");
  });

  it("announces nothing for messages that came while aurad was down: the first read after start-up is the baseline", async () => {
    const cached = {
      chats: [{ id: "c1", title: "Ann Example", kind: "oneOnOne", members: [], lastMessage: { id: "1", from: "Ann Example", fromId: ANN.id, text: "old", at: "2026-11-30T08:00:00Z", system: false }, unread: false, unreadCount: 0, webUrl: null }],
      lastSync: "2026-11-30T08:00:00Z",
      userId: ME.id,
    };
    const t = await setup({ stored: "r", snapshot: cached });
    t.ms.messages.c1 = [message("2", ANN, "2026-11-30T10:00:00Z")];
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("2", ANN, "2026-11-30T10:00:00Z", "while away") })];
    const first = await t.teams.sync();
    expect(t.host.record.notifications).toEqual([]);
    expect(t.events("newMessages")).toEqual([]);
    expect(first.chats[0]).toMatchObject({ unread: true });
    expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1"]);
    // After the baseline, a new message is announced.
    t.ms.messages.c1.push(message("3", ANN, "2026-11-30T11:00:00Z", "<p>now</p>"));
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("3", ANN, "2026-11-30T11:00:00Z", "now") })];
    await t.teams.sync();
    expect(t.host.record.notifications).toEqual([{ title: "Ann Example", body: "now", target: "c1" }]);
  });

  it("announces nothing on the first read after a sign-in", async () => {
    const t = await setup();
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    await t.signIn();
    await t.teams.sync();
    expect(t.host.record.notifications).toEqual([]);
    expect(t.events("newMessages")).toEqual([]);
    expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1"]);
  });

  it("does not notify about the chat shown in a focused window, until that report goes stale", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [];
    await t.teams.sync();
    let n = 0;
    const arrive = async () => {
      n++;
      const at = `2026-11-30T10:0${n}:00Z`;
      (t.ms.messages.c1 ??= []).push(message(String(n), ANN, at, `<p>m${n}</p>`));
      t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview(String(n), ANN, at, `m${n}`) })];
      await t.teams.sync();
    };
    expect(await t.host.call("viewing", { chatId: "c1", focused: true })).toBe(true);
    await arrive();
    expect(t.host.record.notifications).toEqual([]);
    // Everything else as usual: the UI hears about it, the chat is unread, the inbox has it.
    expect(t.events<NewMessagesEvent>("newMessages").map((e) => e.chatId)).toEqual(["c1"]);
    expect(t.events<ChatsSnapshot>("chats").at(-1)?.chats[0].unread).toBe(true);
    expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1"]);

    // Window not focused: notified.
    await t.host.call("viewing", { chatId: "c1", focused: false });
    await arrive();
    expect(t.host.record.notifications.map((x) => x.body)).toEqual(["m2"]);

    // Another chat shown: notified.
    await t.host.call("viewing", { chatId: "other", focused: true });
    await arrive();
    expect(t.host.record.notifications).toHaveLength(2);

    // Shown and focused, but the report is older than two poll intervals: notified.
    await t.host.call("viewing", { chatId: "c1", focused: true });
    t.advance(VIEWING_TTL_POLLS * 30_000 + 1);
    await arrive();
    expect(t.host.record.notifications).toHaveLength(3);
    // Repeated in time, it keeps holding.
    await t.host.call("viewing", { chatId: "c1", focused: true });
    t.advance(VIEWING_TTL_POLLS * 30_000);
    await arrive();
    expect(t.host.record.notifications).toHaveLength(3);
    await t.host.call("viewing", { chatId: null, focused: true });
    await arrive();
    expect(t.host.record.notifications).toHaveLength(4);
  });

  it("checks the viewing report", async () => {
    const t = await setup({ stored: "r" });
    await expect(t.host.call("viewing", { chatId: "c1" })).rejects.toThrow(/focused is required/);
    await expect(t.host.call("viewing", { chatId: "a b", focused: true })).rejects.toThrow(/not a Teams chat id/);
    expect(await t.host.call("viewing", { focused: false })).toBe(true);
  });

  it("announces in the UI but not on the desktop with notifications off", async () => {
    const t = await setup({ stored: "r", settings: { notify: false } });
    t.ms.chats = [];
    await t.teams.sync();
    t.ms.messages.c1 = [message("1", ANN, "2026-11-30T10:00:00Z")];
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    await t.teams.sync();
    expect(t.host.record.notifications).toEqual([]);
    expect(t.events("newMessages")).toHaveLength(1);
  });

  it("serves the cached chat list at once after a restart", async () => {
    const cached = { chats: [{ id: "c9", title: "Cached" }], lastSync: "2026-11-30T11:00:00Z", userId: ME.id };
    const t = await setup({ stored: "r", snapshot: cached });
    expect(await t.host.call<ChatsSnapshot>("chats")).toEqual({ chats: cached.chats, lastSync: cached.lastSync });
    expect(t.ms.graphCalls.filter((c) => c.url.includes("/me/chats"))).toHaveLength(0);
  });
});

describe("reading and writing", () => {
  it("pages messages oldest first and only follows Graph cursors", async () => {
    const t = await setup({ stored: "r" });
    t.ms.graphOverride = (req) =>
      req.url.includes("/me/chats/c1/messages?$top=50")
        ? { status: 200, body: { value: [message("2", ANN, "2026-11-30T10:01:00Z"), message("1", ME, "2026-11-30T10:00:00Z")], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/chats/c1/messages?$skiptoken=abc" } }
        : req.url.includes("skiptoken=abc")
          ? { status: 200, body: { value: [message("0", ANN, "2026-11-30T09:00:00Z")] } }
          : undefined;
    const page = await t.host.call<MessagesPage>("messages", { chatId: "c1" });
    expect(page.messages.map((m) => [m.id, m.mine])).toEqual([["1", true], ["2", false]]);
    expect(page.before).toContain("skiptoken=abc");
    expect(t.ms.graphCalls.at(-1)?.url).toBe("https://graph.microsoft.com/v1.0/me/chats/c1/messages?$top=50&$orderby=createdDateTime desc");
    const older = await t.host.call<MessagesPage>("messages", { chatId: "c1", before: page.before });
    expect(older).toEqual({ chatId: "c1", messages: [expect.objectContaining({ id: "0" })], before: null });
    await expect(t.host.call("messages", { chatId: "c1", before: "https://evil.example/x" })).rejects.toThrow(/not a cursor/);
    await expect(t.host.call("messages", { chatId: "../me" })).rejects.toThrow(/not a Teams chat id/);
  });

  it("sends text escaped as HTML, or HTML as given, and updates the chat", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    await t.teams.sync();
    const sent = await t.host.call<TeamsMessage>("send", { chatId: "c1", text: "a <b> & c\nnext" });
    const post = t.ms.graphCalls.at(-1)!;
    expect([post.method, post.url]).toEqual(["POST", "https://graph.microsoft.com/v1.0/chats/c1/messages"]);
    expect(JSON.parse(post.body!)).toEqual({ body: { contentType: "html", content: "a &lt;b&gt; &amp; c<br>next" } });
    expect(sent).toMatchObject({ chatId: "c1", mine: true, text: "a <b> & c\nnext" });
    expect((await t.host.call<ChatsSnapshot>("chats")).chats[0]).toMatchObject({ unread: false, lastMessage: { fromId: ME.id } });
    await t.host.call("send", { chatId: "c1", html: "<p><b>bold</b></p>" });
    expect(JSON.parse(t.ms.graphCalls.at(-1)!.body!).body.content).toBe("<p><b>bold</b></p>");
    await expect(t.host.call("send", { chatId: "c1", text: "  " })).rejects.toThrow(/text is required/);
  });

  it("marks a chat read for the user in their tenant", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z") })];
    await t.teams.sync();
    expect(await t.host.call("markRead", { chatId: "c1" })).toBe(true);
    const post = t.ms.graphCalls.at(-1)!;
    expect(post.url).toBe("https://graph.microsoft.com/v1.0/chats/c1/markChatReadForUser");
    expect(JSON.parse(post.body!)).toEqual({ user: { id: ME.id, tenantId: TENANT_ID } });
    expect(t.events<ChatsSnapshot>("chats").at(-1)?.chats[0]).toMatchObject({ unread: false, unreadCount: 0 });
    expect(t.host.record.inbox).toEqual([]);
  });

  it("marks a chat unread for the user: its last message, without announcing it", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T08:00:00Z") })];
    await t.teams.sync();
    expect(t.host.record.inbox).toEqual([]);
    expect(await t.host.call("markUnread", { chatId: "c1" })).toBe(true);
    const post = t.ms.graphCalls.at(-1)!;
    expect([post.method, post.url]).toEqual(["POST", "https://graph.microsoft.com/v1.0/chats/c1/markChatUnreadForUser"]);
    // Without lastMessageReadDateTime Graph marks the last message unread.
    expect(JSON.parse(post.body!)).toEqual({ user: { id: ME.id, tenantId: TENANT_ID } });
    expect(t.events<ChatsSnapshot>("chats").at(-1)?.chats[0]).toMatchObject({ unread: true, unreadCount: 1 });
    expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1"]);
    // Graph now reports it unread; the next read keeps it so and announces nothing.
    t.ms.chats = [chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T08:00:00Z"), viewpoint: { lastMessageReadDateTime: "2026-11-30T07:59:59Z" } })];
    const after = await t.teams.sync();
    expect(after.chats[0]).toMatchObject({ unread: true, unreadCount: 1 });
    expect(t.host.record.notifications).toEqual([]);
    await expect(t.host.call("markUnread", { chatId: "" })).rejects.toThrow(/chatId is required/);
  });

  describe("marking unread a chat whose last message is the user's own", () => {
    const own = (vp: string | null, id = "9", at = "2026-11-30T10:00:00Z") =>
      chat({ id: "c1", lastMessagePreview: preview(id, ME, at, "my message"), viewpoint: { lastMessageReadDateTime: vp } });
    const unread = async (t: Awaited<ReturnType<typeof setup>>) => (await t.teams.sync()).chats[0];

    it("keeps it unread until the chat is read elsewhere, across a restart, without counting or announcing it", async () => {
      const t = await setup({ stored: "r" });
      t.ms.chats = [own("2026-11-30T10:00:01Z")];
      expect(await unread(t)).toMatchObject({ unread: false });
      await t.host.call("markUnread", { chatId: "c1" });
      expect(t.events<ChatsSnapshot>("chats").at(-1)?.chats[0]).toMatchObject({ unread: true, unreadCount: null });
      expect(t.host.kv.get("markedUnread")).toEqual({ c1: { lastMessageId: "9", seq: 1 } });
      // Graph moved the viewpoint back before the message; the own-message rule alone would say read.
      t.ms.chats = [own("2026-11-30T09:59:59Z")];
      expect(await unread(t)).toMatchObject({ unread: true, unreadCount: null });
      expect(await unread(t)).toMatchObject({ unread: true });
      expect(t.host.record.inbox.map((i) => i.id)).toEqual(["c1"]);

      // After a restart of the daemon half the mark still holds.
      const again = activate(t.host.api, { store: () => t.store, loop: false, now: () => Date.parse("2026-11-30T12:00:00Z") });
      await again.teams.started();
      expect((await again.teams.sync()).chats[0]).toMatchObject({ unread: true });

      // Read in Teams: the viewpoint moves on, the mark goes.
      t.ms.chats = [own("2026-11-30T10:30:00Z")];
      expect((await again.teams.sync()).chats[0]).toMatchObject({ unread: false, unreadCount: 0 });
      expect(t.host.kv.get("markedUnread")).toEqual({});
      expect(t.host.record.notifications).toEqual([]);
      expect(t.events("newMessages")).toEqual([]);
    });

    it("drops the mark when the user sends again or marks it read", async () => {
      const t = await setup({ stored: "r" });
      t.ms.chats = [own("2026-11-30T10:00:01Z")];
      await t.teams.sync();
      await t.host.call("markUnread", { chatId: "c1" });
      t.ms.chats = [own("2026-11-30T10:00:01Z", "10", "2026-11-30T11:00:00Z")];
      expect(await unread(t)).toMatchObject({ unread: false });
      expect(t.host.kv.get("markedUnread")).toEqual({});

      await t.host.call("markUnread", { chatId: "c1" });
      t.ms.chats = [own("2026-11-30T10:59:59Z", "10", "2026-11-30T11:00:00Z")];
      expect(await unread(t)).toMatchObject({ unread: true });
      await t.host.call("markRead", { chatId: "c1" });
      expect(t.host.kv.get("markedUnread")).toEqual({});
      expect(await unread(t)).toMatchObject({ unread: false });
    });

    it("does not take the viewpoint from a read that began before the mark", async () => {
      const t = await setup({ stored: "r" });
      t.ms.chats = [own("2026-11-30T10:00:01Z")];
      await t.teams.sync();
      // Hold the next chat-list read, answering with the viewpoint from before the mark.
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      t.ms.graphOverride = async (req) => {
        if (!req.url.includes("/me/chats?")) return undefined;
        t.ms.graphOverride = null;
        await held;
        return { status: 200, body: { value: [own("2026-11-30T10:00:01Z")] } };
      };
      const inFlight = t.teams.sync();
      await new Promise((r) => setTimeout(r, 5));
      await t.host.call("markUnread", { chatId: "c1" });
      release();
      expect((await inFlight).chats[0]).toMatchObject({ unread: true });
      expect(t.host.kv.get("markedUnread")).toEqual({ c1: { lastMessageId: "9", seq: 1 } });
      t.ms.chats = [own("2026-11-30T09:59:59Z")];
      expect(await unread(t)).toMatchObject({ unread: true });
      expect(await unread(t)).toMatchObject({ unread: true });
    });
  });

  it("refresh reads Graph now", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [chat({ id: "c1" })];
    expect((await t.host.call<ChatsSnapshot>("refresh")).chats.map((c) => c.id)).toEqual(["c1"]);
  });
});

describe("agent tools", () => {
  it("are offered to every session, read-only ones marked so", async () => {
    const t = await setup();
    expect(t.host.tools().map((d) => [d.name, d.audience, d.annotations?.readOnlyHint, d.annotations?.destructiveHint])).toEqual([
      ["list_chats", "all", true, undefined],
      ["read_chat", "all", true, undefined],
      ["send_message", "all", false, true],
      ["send_status", "all", true, undefined],
    ]);
    const send = t.host.tools().find((d) => d.name === "send_message")!;
    expect(send.description).toMatch(/AS THE USER/);
    expect(send.description).toMatch(/confirmation/);
  });

  it("list and read chats as text", async () => {
    const t = await setup({ stored: "r" });
    t.ms.chats = [
      chat({ id: "c1", lastMessagePreview: preview("1", ANN, "2026-11-30T10:00:00Z", "ping") }),
      chat({ id: "g1", chatType: "group", topic: "Release", lastMessagePreview: preview("2", ME, "2026-11-30T09:00:00Z", "done") }),
    ];
    const all = await t.host.tool("list_chats", {});
    expect(all).toBe(
      [
        "2 chats, newest activity first (as of 2026-11-30T12:00:00.000Z):",
        "- [unread] Ann Example (oneOnOne) id=c1\n  last: Ann Example at 2026-11-30 10:00 UTC: ping",
        "- Release (group) id=g1\n  last: Me Myself at 2026-11-30 09:00 UTC: done",
      ].join("\n"),
    );
    expect(await t.host.tool("list_chats", { unreadOnly: true })).toContain("1 chat,");
    expect(await t.host.tool("list_chats", { query: "release" })).toContain("Release (group)");
    expect(await t.host.tool("list_chats", { query: "nobody" })).toBe("No chats match.");

    t.ms.messages.c1 = [message("1", ANN, "2026-11-30T10:00:00Z", "<p>ping</p>"), message("2", ME, "2026-11-30T10:05:00Z", "<p>pong</p>")];
    expect(await t.host.tool("read_chat", { chatId: "c1", limit: 5 })).toBe(
      ['"Ann Example" (oneOnOne), 2 latest messages, oldest first:', "[2026-11-30 10:00 UTC] Ann Example: ping", "[2026-11-30 10:05 UTC] Me Myself (you): pong"].join("\n"),
    );
  });

  it("send as the user (setting allow) and record which session sent it", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "allow" } });
    t.ms.chats = [chat({ id: "c1" })];
    await t.teams.sync();
    const answer = await t.host.tool("send_message", { chatId: "c1", text: "Hello <team>" }, "session-42");
    expect(answer).toMatch(/^Sent to "Ann Example" as the user \(message id sent-\d+\)\.$/);
    const id = /message id (sent-\d+)/.exec(String(answer))![1];
    expect(JSON.parse(t.ms.graphCalls.at(-1)!.body!).body.content).toBe("Hello &lt;team&gt;");
    const sends = await t.host.call("agentSends", { chatId: "c1" });
    expect(sends).toEqual([{ messageId: id, chatId: "c1", sessionId: "session-42", text: "Hello <team>", at: "2026-11-30T12:00:00Z", approval: "setting" }]);
    expect(t.events("agentSent")).toEqual(sends);
    t.ms.graphOverride = (req) => (req.url.includes("/me/chats/c1/messages") ? { status: 200, body: { value: [message(id, ME, "2026-11-30T12:00:00Z", "Hello &lt;team&gt;")] } } : undefined);
    const page = await t.host.call<MessagesPage>("messages", { chatId: "c1" });
    expect(page.messages[0].agentSend).toMatchObject({ sessionId: "session-42" });
    expect(await t.host.tool("read_chat", { chatId: "c1" })).toContain("(you, sent by an agent from session session-42): Hello <team>");
  });

  it("refuse to send when the user turned it off", async () => {
    const t = await setup({ stored: "r", settings: { agentSending: "off" } });
    await expect(t.host.tool("send_message", { chatId: "c1", text: "hi" })).rejects.toThrow(SENDING_OFF);
    expect(t.ms.graphCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    // Reading still works.
    t.ms.chats = [];
    await expect(t.host.tool("list_chats", {})).resolves.toBe("The user has no Teams chats.");
  });
});

describe("toolsWhileConfigured", () => {
  it("registers the tools while configured and disposes them when it is not, and on dispose", () => {
    let fn: ((c: boolean) => void) | null = null;
    let configured = false;
    const teams = { configured: () => configured, onConfigured: (f: (c: boolean) => void) => ((fn = f), () => (fn = null)) };
    const registered: string[] = [];
    const register = () => {
      registered.push("on");
      return [() => registered.push("off")];
    };
    const dispose = toolsWhileConfigured(createTestHost({ id: "teams" }).api, teams, register);
    expect(registered).toEqual([]);
    configured = true;
    fn!(true);
    fn!(true);
    expect(registered).toEqual(["on"]);
    fn!(false);
    expect(registered).toEqual(["on", "off"]);
    fn!(true);
    dispose();
    expect(registered).toEqual(["on", "off", "on", "off"]);
    expect(fn).toBeNull();
  });
});
