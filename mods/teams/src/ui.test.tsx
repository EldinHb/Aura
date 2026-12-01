// @vitest-environment jsdom
// The UI half's wiring: what it registers, the status-bar item, the commands, and opening a
// chat from a notification or an inbox item.
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EVENTS, RPC, type ChatSummary, type TeamsStatus } from "./shared/types";
import { chat, fakeCtx, status } from "./test/ctx";
import { activate } from "./ui";
import { StatusItem } from "./ui/StatusItem";
import { useTeams } from "./ui/store";

async function start(s: TeamsStatus, chats: ChatSummary[] = [], extra: Record<string, unknown> = {}) {
  const fake = fakeCtx({ [RPC.status]: s, [RPC.chats]: { chats, lastSync: null }, ...extra });
  const dispose = activate(fake.api);
  await act(async () => {});
  return { ...fake, dispose };
}

describe("teams UI half", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    cleanup();
    dispose?.();
    dispose = undefined;
  });

  it("registers the sidebar tab, view, status item, picker and inbox renderer, and sets context keys", async () => {
    const f = await start(status(), [chat({ id: "a", unread: true })]);
    dispose = f.dispose;
    expect(f.slots.sidebarTab.map((d) => [d.id, d.title])).toEqual([["chats", "Teams"]]);
    expect(f.slots.view.map((d) => d.id)).toEqual(["chat"]);
    expect(f.slots.statusBarItem.map((d) => d.id)).toEqual(["unread"]);
    expect(f.slots.dialog.map((d) => d.id).sort()).toEqual(["image", "pick"]);
    expect(f.slots.inboxRenderer).toHaveLength(1);
    expect([...f.commands.keys()].sort()).toEqual(["latestUnread", "markAllRead", "markUnread", "open", "openInTeams", "refresh", "signIn", "signOut"]);
    expect(f.context.get("signedIn")).toBe(true);
    expect(f.context.get("hasUnread")).toBe(true);
  });

  it("the unread chat count is the tab's badge", async () => {
    const f = await start(status(), [chat({ id: "a", unread: true }), chat({ id: "b", unread: true }), chat({ id: "c" })]);
    dispose = f.dispose;
    expect(f.badges.get("chats")).toEqual({ badge: 2, label: "2 unread chats" });
    act(() => f.emit(EVENTS.chats, { chats: [chat({ id: "a", unread: true })], lastSync: null }));
    expect(f.badges.get("chats")).toEqual({ badge: 1, label: "1 unread chat" });
    act(() => f.emit(EVENTS.chats, { chats: [chat({ id: "a" })], lastSync: null }));
    expect(f.badges.get("chats")).toEqual({ badge: 0, label: "0 unread chats" });
  });

  it("Sign in shows the Teams tab", async () => {
    const f = await start(status({ state: "signedOut" }), [], { [RPC.signIn]: { authUrl: "https://login.microsoftonline.com/a", redirectUri: "http://localhost:1", listening: true } });
    dispose = f.dispose;
    await act(async () => f.commands.get("signIn")!.run());
    expect(f.shownTabs).toEqual(["chats"]);
  });

  it("a notification click and an inbox item open the chat", async () => {
    const f = await start(status(), [chat({ id: "a", title: "Alice Lee" })]);
    dispose = f.dispose;
    f.click("a");
    expect(f.views.at(-1)).toMatchObject({ id: "chat", props: { key: "a", chatId: "a", title: "Alice Lee" } });
    f.click({ not: "a chat id" });
    expect(f.views).toHaveLength(1);
    f.slots.inboxRenderer[0].open({ id: "b", title: "B", at: "2026-11-30T09:00:00Z", unread: true, data: { chatId: "b" } });
    expect(f.views.at(-1)).toMatchObject({ props: { chatId: "b" } });
  });

  it("Sign out asks first", async () => {
    const f = await start(status(), [], { [RPC.signOut]: status({ state: "signedOut" }) });
    dispose = f.dispose;
    f.confirm.mockResolvedValueOnce(false);
    await act(async () => f.commands.get("signOut")!.run());
    expect(f.rpc).not.toHaveBeenCalledWith(RPC.signOut, undefined);
    await act(async () => f.commands.get("signOut")!.run());
    expect(f.rpc).toHaveBeenCalledWith(RPC.signOut, undefined);
    expect(f.context.get("signedIn")).toBe(false);
  });

  it("Open latest unread: the newest unread chat, else says there is none", async () => {
    const f = await start(status(), [chat({ id: "read" }), chat({ id: "new", unread: true }), chat({ id: "old", unread: true })]);
    dispose = f.dispose;
    f.commands.get("latestUnread")!.run();
    expect(f.views.at(-1)?.props.chatId).toBe("new");
    act(() => f.emit(EVENTS.chats, { chats: [chat({ id: "read" })], lastSync: null }));
    f.commands.get("latestUnread")!.run();
    expect(f.toasts.at(-1)?.message).toBe("No unread Teams chats");
  });
});

describe("StatusItem", () => {
  let dispose: (() => void) | undefined;
  afterEach(() => {
    cleanup();
    dispose?.();
    dispose = undefined;
  });

  it("is hidden unless signed in", async () => {
    const f = await start(status({ state: "signedOut" }));
    dispose = f.dispose;
    const { container } = render(<StatusItem />);
    expect(container.innerHTML).toBe("");
  });

  it("shows the unread count and opens the latest unread chat", async () => {
    const chats = [chat({ id: "x", unread: true }), chat({ id: "y", unread: true }), chat({ id: "z" })];
    const f = await start(status(), chats);
    dispose = f.dispose;
    render(<StatusItem />);
    const button = screen.getByRole("button", { name: "Teams, 2 unread chats" });
    expect(button.querySelector(".badge")?.textContent).toBe("2");
    fireEvent.click(button);
    expect(f.views.at(-1)?.props.chatId).toBe("x");
    fireEvent.click(button, { shiftKey: true });
    expect(f.shownTabs).toEqual(["chats"]);
  });

  it("with nothing unread: icon only, and a click shows the Teams tab", async () => {
    const f = await start(status(), [chat({ id: "z" })]);
    dispose = f.dispose;
    render(<StatusItem />);
    const button = screen.getByRole("button", { name: "Teams, no unread chats" });
    expect(button.querySelector(".badge")).toBeNull();
    fireEvent.click(button);
    expect(f.views).toHaveLength(0);
    expect(f.shownTabs).toEqual(["chats"]);
  });

  it("caps the count at 99+", async () => {
    const f = await start(status(), Array.from({ length: 120 }, (_, i) => chat({ id: `u${i}`, unread: true })));
    dispose = f.dispose;
    render(<StatusItem />);
    expect(screen.getByRole("button").querySelector(".badge")?.textContent).toBe("99+");
    expect(useTeams.getState().chats).toHaveLength(120);
  });
});
