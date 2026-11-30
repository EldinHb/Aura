// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { opened } from "../test/host";
import { EVENTS, RPC, type ChatSummary, type TeamsStatus } from "../shared/types";
import { chat, fakeCtx, status } from "../test/ctx";
import { setCtx } from "./ctx";
import { connect, initialState, useTeams } from "./store";
import { TeamsTab } from "./TeamsTab";

async function mount(s: TeamsStatus, chats: ChatSummary[] = [], extra: Record<string, unknown> = {}) {
  const fake = fakeCtx({ [RPC.status]: s, [RPC.chats]: { chats, lastSync: s.lastSync }, ...extra });
  const off = connect();
  const view = render(<TeamsTab focused />);
  await act(async () => {});
  return { ...fake, ...view, off };
}

describe("TeamsTab", () => {
  beforeEach(() => useTeams.setState(initialState));
  afterEach(() => {
    cleanup();
    setCtx(null);
    opened.length = 0;
  });

  it("unconfigured: says which variable is missing and where the setup is", async () => {
    await mount(status({ state: "unconfigured", error: "AURA_TEAMS_CLIENT_ID is not set", errorKind: "config" }));
    expect(screen.getByRole("alert").textContent).toBe("AURA_TEAMS_CLIENT_ID is not set");
    expect(screen.getByText(/README/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("signed out: Sign in starts the sign-in and opens Microsoft's page", async () => {
    const start = { authUrl: "https://login.microsoftonline.com/x/oauth2/v2.0/authorize?client_id=y", redirectUri: "http://localhost:50123", listening: true };
    const { rpc } = await mount(status({ state: "signedOut" }), [], { [RPC.signIn]: start });
    expect(screen.getByText("See and answer your Teams chats here.")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign in to Teams" })));
    expect(rpc).toHaveBeenCalledWith(RPC.signIn, undefined);
    expect(opened).toEqual([start.authUrl]);
  });

  it("signed out after an expired sign-in: shows why", async () => {
    const { emit } = await mount(status({ state: "signedOut" }));
    act(() => emit(EVENTS.auth, { ok: false, error: "The sign-in expired (AADSTS70043)", status: status({ state: "signedOut" }) }));
    expect(screen.getByRole("alert").textContent).toContain("AADSTS70043");
  });

  it("signing in: Cancel, and a paste field that rejects another address", async () => {
    const { rpc, answers } = await mount(status({ state: "signingIn" }), [], { [RPC.cancelSignIn]: status({ state: "signedOut" }) });
    expect(screen.getByRole("status").textContent).toContain("finish in your browser");
    fireEvent.click(screen.getByRole("button", { name: "Paste redirect URL instead" }));
    const input = screen.getByLabelText("Address the browser ended on");
    // Not a redirect address at all: said here, the daemon half is not asked.
    fireEvent.change(input, { target: { value: "https://teams.microsoft.com/" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Continue" })));
    expect(rpc).not.toHaveBeenCalledWith(RPC.completeSignIn, expect.anything());
    expect(screen.getByRole("alert").textContent).toBe("That is not the redirect URL from the browser.");
    // A redirect address the daemon half refuses: its reason is shown.
    answers[RPC.completeSignIn] = () => Promise.reject(new Error("That address belongs to another sign-in attempt."));
    fireEvent.change(input, { target: { value: "http://localhost:1/?code=x&state=y" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Continue" })));
    expect(rpc).toHaveBeenCalledWith(RPC.completeSignIn, { redirectUrl: "http://localhost:1/?code=x&state=y" });
    expect(screen.getByRole("alert").textContent).toBe("That address belongs to another sign-in attempt.");
    expect((input as HTMLInputElement).value).toBe("http://localhost:1/?code=x&state=y");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(rpc).toHaveBeenCalledWith(RPC.cancelSignIn, undefined);
    expect(screen.getByRole("button", { name: "Sign in to Teams" })).toBeTruthy();
  });

  it("signing in without a listener: the paste field shows at once", async () => {
    const start = { authUrl: "https://login.microsoftonline.com/a", redirectUri: "http://localhost:50999", listening: false };
    const { emit } = await mount(status({ state: "signedOut" }), [], { [RPC.signIn]: start });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Sign in to Teams" })));
    act(() => emit(EVENTS.status, status({ state: "signingIn" })));
    expect(screen.getByLabelText("Address the browser ended on").getAttribute("placeholder")).toBe("http://localhost:50999/?code=…");
  });

  it("connecting without cached chats says so above the placeholder rows", async () => {
    // The chat list has not come back yet.
    await mount(status({ state: "connecting", user: { id: "user-me", displayName: "Me", mail: null } }), [], { [RPC.chats]: () => new Promise(() => {}) });
    expect(screen.getByRole("status").textContent).toContain("Connecting to Teams…");
    expect(document.querySelectorAll(".teams-skel")).toHaveLength(5);
  });

  it("lists chats newest first with unread marked by a dot, weight and label", async () => {
    const chats = [
      chat({ id: "a", title: "Platform team", kind: "group", unread: true, unreadCount: 2, lastMessage: { id: "l", from: "Bob Example", fromId: "user-bob", text: "can you review", at: "2026-11-30T09:58:00Z", system: false } }),
      chat({ id: "b", title: "Alice Lee", lastMessage: { id: "m", from: "Me Myself", fromId: "user-me", text: "ok, shipping it", at: "2026-11-30T09:50:00Z", system: false } }),
    ];
    await mount(status(), chats);
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.getAttribute("aria-label"))).toEqual(["Platform team, unread, Bob: can you review", "Alice Lee, You: ok, shipping it"]);
    expect(options[0].classList.contains("teams-unread")).toBe(true);
    expect(options[0].querySelector(".teams-unread-dot")).not.toBeNull();
    expect(options[1].querySelector(".teams-unread-dot")).toBeNull();
  });

  it("opens a chat on click (own tab with a modifier) and from the keyboard", async () => {
    const { views } = await mount(status(), [chat({ id: "a", title: "A" }), chat({ id: "b", title: "B" })]);
    fireEvent.click(screen.getAllByRole("option")[1]);
    expect(views.at(-1)).toEqual({ id: "chat", props: { key: "b", chatId: "b", title: "B" }, opts: undefined });
    fireEvent.click(screen.getAllByRole("option")[0], { metaKey: true });
    expect(views.at(-1)?.opts).toEqual({ preview: false });
    const list = screen.getByRole("listbox");
    fireEvent.focus(list);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(views.at(-1)).toMatchObject({ props: { chatId: "b" }, opts: undefined });
    fireEvent.keyDown(list, { key: "Enter", shiftKey: true });
    expect(views.at(-1)).toMatchObject({ props: { chatId: "b" }, opts: { preview: false } });
  });

  it("keys: r refreshes, m toggles the chat under the cursor read and unread", async () => {
    const chats = [chat({ id: "a", unread: true })];
    const { rpc } = await mount(status(), chats, { [RPC.refresh]: { chats, lastSync: null }, [RPC.markRead]: true, [RPC.markUnread]: true });
    const list = screen.getByRole("listbox");
    await act(async () => fireEvent.keyDown(list, { key: "m" }));
    expect(rpc).toHaveBeenCalledWith(RPC.markRead, { chatId: "a" });
    expect(screen.getByRole("option").classList.contains("teams-unread")).toBe(false);
    await act(async () => fireEvent.keyDown(list, { key: "m" }));
    expect(rpc).toHaveBeenCalledWith(RPC.markUnread, { chatId: "a" });
    expect(screen.getByRole("option").classList.contains("teams-unread")).toBe(true);
    await act(async () => fireEvent.keyDown(list, { key: "r" }));
    expect(rpc).toHaveBeenCalledWith(RPC.refresh, undefined);
  });

  it("lists every chat under the filter, the waiting line above it; the list takes the keyboard", async () => {
    const chats = Array.from({ length: 30 }, (_, i) => chat({ id: `c${i}`, title: i === 10 ? "Zed Zulu" : `Chat ${i}` }));
    await mount(status(), chats, { [RPC.pendingSends]: [{ id: "r1", chatId: "c3", chatTitle: "Chat 3", text: "hi", sessionId: "s1", at: "2026-11-30T10:00:00Z", expiresAt: "2026-11-30T10:15:00Z" }] });
    expect(screen.getAllByRole("option")).toHaveLength(30);
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    const list = screen.getByRole("listbox");
    expect(list.hasAttribute("data-autofocus")).toBe(true);
    const head = document.querySelector<HTMLElement>(".teams-tab-top")!;
    expect(within(head).getByRole("button", { name: "1 agent message waiting for approval" })).toBeTruthy();
    expect(within(head).getByLabelText("Filter chats")).toBeTruthy();
    expect(head.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.keyDown(list, { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("Filter chats"));
    fireEvent.change(screen.getByLabelText("Filter chats"), { target: { value: "zulu" } });
    expect(screen.getAllByRole("option").map((o) => o.querySelector(".teams-title")?.textContent)).toEqual(["Zed Zulu"]);
    fireEvent.change(screen.getByLabelText("Filter chats"), { target: { value: "nobody" } });
    expect(screen.getByRole("status").textContent).toBe("No chats match “nobody”");
  });

  it("empty: points to Teams", async () => {
    await mount(status(), []);
    expect(screen.getByText(/No chats yet/)).toBeTruthy();
  });

  it("rate limited and offline keep the list and say so", async () => {
    const { emit } = await mount(status(), [chat({ id: "a" })]);
    act(() => emit(EVENTS.status, status({ error: "429", errorKind: "rateLimited" })));
    expect(screen.getByRole("status").textContent).toContain("slowing us down");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    act(() => emit(EVENTS.status, status({ error: "getaddrinfo ENOTFOUND", errorKind: "network" })));
    expect(screen.getByRole("status").textContent).toContain("Offline");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("counts down to the next try when throttled or offline", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(Date.parse("2026-11-30T10:00:00Z"));
    try {
      const { emit } = await mount(status(), [chat({ id: "a" })]);
      act(() => emit(EVENTS.status, status({ error: "429", errorKind: "rateLimited", retryAt: "2026-11-30T10:00:23Z" })));
      expect(screen.getByRole("status").textContent).toBe("Teams is slowing us down — retrying in 23 s");
      act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole("status").textContent).toContain("retrying in 20 s");
      act(() => emit(EVENTS.status, status({ error: "offline", errorKind: "network", retryAt: "2026-11-30T10:05:00Z" })));
      expect(screen.getByRole("status").textContent).toContain("retrying in 5 min");
      act(() => vi.advanceTimersByTime(300_000));
      expect(screen.getByRole("status").textContent).toContain("retrying now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("live: a chats event replaces the list; signing out clears it", async () => {
    const { emit } = await mount(status(), [chat({ id: "a", title: "Old" })]);
    act(() => emit(EVENTS.chats, { chats: [chat({ id: "b", title: "New", unread: true })], lastSync: null }));
    expect(within(screen.getByRole("listbox")).getByText("New")).toBeTruthy();
    act(() => emit(EVENTS.status, status({ state: "signedOut" })));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(useTeams.getState().chats).toEqual([]);
  });

  it("the daemon not answering: Retry reads again", async () => {
    const { rpc, answers } = await mount(status(), [], { [RPC.status]: () => Promise.reject(new Error("mod not running")) });
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load chats");
    expect(screen.getByText("mod not running")).toBeTruthy();
    answers[RPC.status] = status();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(rpc.mock.calls.filter(([n]) => n === RPC.status)).toHaveLength(2);
    expect(screen.getByText(/No chats yet/)).toBeTruthy();
  });
});
