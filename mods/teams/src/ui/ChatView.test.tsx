// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useStore } from "../test/host";
import { EVENTS, RPC, type MessagesPage, type TeamsMessage } from "../shared/types";
import { chat, fakeCtx, msg, status } from "../test/ctx";
import { ChatView } from "./ChatView";
import { setCtx } from "./ctx";
import { connect, initialState, useTeams } from "./store";

const page = (messages: TeamsMessage[], before: string | null = null): MessagesPage => ({ chatId: "chat-a", messages, before });

async function open(messages: TeamsMessage[], opts: { active?: boolean; unread?: boolean; before?: string | null; answers?: Record<string, unknown> } = {}) {
  const fake = fakeCtx({ [RPC.messages]: page(messages, opts.before ?? null), [RPC.markRead]: true, ...opts.answers });
  useTeams.setState({ status: status(), loaded: true, chats: [chat({ id: "chat-a", title: "Platform team", kind: "group", unread: !!opts.unread })] });
  const close = vi.fn();
  const view = render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={close} active={opts.active ?? true} />);
  await act(async () => {});
  return { ...fake, ...view };
}

let connectOff: (() => void) | null = null;

describe("ChatView", () => {
  beforeEach(() => {
    useTeams.setState(initialState);
    useStore.setState({ sessions: {}, selectedId: null });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    connectOff?.();
    connectOff = null;
    setCtx(null);
    vi.restoreAllMocks();
  });

  it("shows header, day separators, own and others' messages, system lines", async () => {
    await open([
      msg({ id: "1", at: "2026-11-24T09:12:00Z", body: { contentType: "html", content: "<p>Can you <b>review</b>?</p>" } }),
      msg({ id: "2", at: "2026-11-24T09:14:00Z", mine: true, body: { contentType: "html", content: "On it." } }),
      msg({ id: "3", at: "2026-11-25T10:00:00Z", kind: "system", from: null, text: "Members added", body: { contentType: "html", content: "<systemEventMessage/>" } }),
      msg({ id: "4", at: "2026-11-25T10:01:00Z", deleted: true, body: { contentType: "html", content: "" } }),
    ]);
    expect(screen.getByRole("heading", { name: "Platform team" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Teams ↗" }).getAttribute("href")).toBe("https://teams.microsoft.com/l/chat/chat-a/0");
    expect(screen.getAllByRole("separator")).toHaveLength(2);
    expect(screen.getByText("review").tagName).toBe("B");
    expect(screen.getByText("On it.").closest(".teams-msg")?.classList.contains("teams-msg-own")).toBe(true);
    expect(screen.getByText("· Members added ·")).toBeTruthy();
    expect(screen.getByText("This message was deleted")).toBeTruthy();
    expect(screen.getByText("Start of conversation")).toBeTruthy();
  });

  it("marks the chat read when it shows and the window has focus", async () => {
    const { rpc } = await open([msg({ id: "1" })], { unread: true });
    expect(rpc).toHaveBeenCalledWith(RPC.markRead, { chatId: "chat-a" });
    expect(useTeams.getState().chats[0].unread).toBe(false);
    expect(useTeams.getState().activeChatId).toBe("chat-a");
  });

  it("does not mark read while its tab is hidden or the window is in the background", async () => {
    const hidden = await open([msg({ id: "1" })], { unread: true, active: false });
    expect(hidden.rpc).not.toHaveBeenCalledWith(RPC.markRead, expect.anything());
    cleanup();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const blurred = await open([msg({ id: "1" })], { unread: true });
    expect(blurred.rpc).not.toHaveBeenCalledWith(RPC.markRead, expect.anything());
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(blurred.rpc).toHaveBeenCalledWith(RPC.markRead, { chatId: "chat-a" });
  });

  it("Mark as unread in the header, and it is not marked read again while still shown", async () => {
    const { rpc } = await open([msg({ id: "1" })], { answers: { [RPC.markUnread]: true } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Mark as unread" })));
    expect(rpc).toHaveBeenCalledWith(RPC.markUnread, { chatId: "chat-a" });
    expect(useTeams.getState().chats[0].unread).toBe(true);
    expect(rpc).not.toHaveBeenCalledWith(RPC.markRead, expect.anything());
    expect(screen.queryByRole("button", { name: "Mark as unread" })).toBeNull();
  });

  it("reports the chat on screen as its own viewer, again within the poll interval, and none when hidden", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { rpc, unmount, rerender } = await open([msg({ id: "1" })]);
      const viewing = () => rpc.mock.calls.filter(([n]) => n === RPC.viewing).map(([, p]) => p as { viewerId: string; chatId: string | null; focused: boolean });
      const [first] = viewing();
      expect(first).toEqual({ viewerId: expect.any(String), chatId: "chat-a", focused: true });
      const viewerId = first.viewerId;
      act(() => vi.advanceTimersByTime(15_000));
      expect(viewing()).toHaveLength(2);
      await act(async () => window.dispatchEvent(new Event("blur")));
      expect(viewing().at(-1)).toEqual({ viewerId, chatId: "chat-a", focused: false });
      rerender(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active={false} />);
      expect(viewing().at(-1)).toEqual({ viewerId, chatId: null, focused: false });
      const count = viewing().length;
      act(() => vi.advanceTimersByTime(60_000));
      expect(viewing()).toHaveLength(count);
      expect(new Set(viewing().map((v) => v.viewerId))).toEqual(new Set([viewerId]));
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("two views of chats are two viewers; unmounting says it shows nothing", async () => {
    const { rpc } = await open([msg({ id: "1" })]);
    const second = render(<ChatView props={{ key: "chat-b", chatId: "chat-b" }} close={() => {}} active />);
    await act(async () => {});
    const viewing = () => rpc.mock.calls.filter(([n]) => n === RPC.viewing).map(([, p]) => p as { viewerId: string; chatId: string | null });
    const ids = new Set(viewing().map((v) => v.viewerId));
    expect(ids.size).toBe(2);
    const b = viewing().find((v) => v.chatId === "chat-b")!.viewerId;
    second.unmount();
    expect(viewing().at(-1)).toMatchObject({ viewerId: b, chatId: null });
  });

  it("puts back the unread dot when marking read fails", async () => {
    const { toasts, rpc } = await open([msg({ id: "1" })], { unread: true, answers: { [RPC.markRead]: () => Promise.reject(new Error("403")) } });
    expect(useTeams.getState().chats[0].unread).toBe(true);
    // Once: the dot coming back does not try again (and again).
    expect(rpc.mock.calls.filter(([n]) => n === RPC.markRead)).toHaveLength(1);
    expect(toasts[0]).toMatchObject({ level: "warn" });
  });

  it("adds new messages from the daemon's event, and marks them read while in view", async () => {
    const { emit, rpc } = await open([msg({ id: "1" })]);
    act(() => emit(EVENTS.newMessages, { chatId: "chat-a", chatTitle: "Platform team", messages: [msg({ id: "2", at: "2026-11-30T09:01:00Z", text: "new!", body: { contentType: "text", content: "new!" } })] }));
    expect(screen.getByText("new!")).toBeTruthy();
    act(() => emit(EVENTS.newMessages, { chatId: "other", chatTitle: "x", messages: [msg({ id: "9", body: { contentType: "text", content: "elsewhere" } })] }));
    expect(screen.queryByText("elsewhere")).toBeNull();
    await act(async () => useTeams.setState({ chats: [chat({ id: "chat-a", title: "Platform team", unread: true, lastMessage: { id: "2", from: "Alice Lee", fromId: "user-alice", text: "new!", at: "2026-11-30T09:01:00Z", system: false } })] }));
    expect(rpc).toHaveBeenCalledWith(RPC.markRead, { chatId: "chat-a" });
  });

  it("signing out closes the tab; another account starts it over, typed text and all", async () => {
    const fake = fakeCtx({ [RPC.messages]: page([msg({ id: "1", body: { contentType: "text", content: "private" } })]) });
    useTeams.setState({ status: status(), loaded: true, chats: [chat({ id: "chat-a", title: "Platform team" })] });
    act(() => fake.emit(EVENTS.status, status()));
    connectOff = connect();
    await act(async () => {});
    const close = vi.fn();
    const view = (<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={close} active />);
    const { rerender } = render(view);
    await act(async () => {});
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "half-typed secret" } });
    fake.answers[RPC.messages] = page([msg({ id: "9", body: { contentType: "text", content: "other account" } })]);
    await act(async () => fake.emit(EVENTS.status, status({ user: { id: "user-other", displayName: "Other", mail: null } })));
    useTeams.setState({ chats: [chat({ id: "chat-a", title: "Platform team" })] });
    rerender(view);
    await act(async () => {});
    expect(screen.queryByText("private")).toBeNull();
    expect(screen.getByText("other account")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(close).not.toHaveBeenCalled();
    await act(async () => fake.emit(EVENTS.status, status({ state: "signedOut" })));
    expect(close).toHaveBeenCalled();
    expect(screen.queryByText("other account")).toBeNull();
  });

  it("drops a chat list asked for by the last account", async () => {
    let answer!: (v: unknown) => void;
    const fake = fakeCtx({ [RPC.status]: status(), [RPC.chats]: () => new Promise((r) => (answer = r)) });
    connectOff = connect();
    await act(async () => {});
    await act(async () => fake.emit(EVENTS.status, status({ state: "signedOut" })));
    await act(async () => answer({ chats: [chat({ id: "leak", title: "Old account's chat" })], lastSync: null }));
    expect(useTeams.getState().chats).toEqual([]);
  });

  it("labels agent-sent messages with the session, or a short id when it is gone", async () => {
    useStore.setState({ sessions: { "sess-1": { title: "Fix login bug", provider: "claude" } } });
    const send = (sessionId: string, messageId: string) => ({ messageId, chatId: "chat-a", sessionId, text: "x", at: "2026-11-30T09:00:00Z" });
    const { emit } = await open([
      msg({ id: "1", mine: true, agentSend: send("sess-1", "1") }),
      msg({ id: "2", mine: true, at: "2026-11-30T09:30:00Z", body: { contentType: "html", content: "by hand" } }),
    ]);
    const label = screen.getByRole("button", { name: "Fix login bug" });
    expect(label.closest(".teams-agent")?.textContent).toBe("sent by an agent ·Fix login bug");
    fireEvent.click(label);
    expect(useStore.getState().selectedId).toBe("sess-1");
    act(() => emit(EVENTS.agentSent, send("0123456789abcdef", "2")));
    expect(screen.getByText("session 01234567")).toBeTruthy();
    expect(screen.getAllByText(/sent by an agent/)).toHaveLength(2);
  });

  it("catches up a burst of more than one page, and Load older keeps its own place", async () => {
    const text = (id: string) => ({ contentType: "text" as const, content: id });
    const at = (i: number) => new Date(Date.parse("2026-11-30T10:00:00Z") + i * 1000).toISOString();
    const { emit, rpc, answers } = await open([msg({ id: "m0", at: at(0), body: text("m0") })], { before: "oldest" });
    const burst = Array.from({ length: 80 }, (_, i) => msg({ id: `n${i + 1}`, at: at(i + 1), body: text(`n${i + 1}`) }));
    answers[RPC.messages] = (p: { before?: string }) =>
      !p.before ? page(burst.slice(30), "p2")
      : p.before === "p2" ? page([msg({ id: "m0", at: at(0), body: text("m0") }), ...burst.slice(0, 30)], "oldest-again")
      : page([], null);
    await act(async () => emit(EVENTS.chats, { chats: [chat({ id: "chat-a", lastMessage: { id: "n80", from: "Alice", fromId: "user-alice", text: "n80", at: at(80), system: false } })], lastSync: null }));
    const shown = [...document.querySelectorAll(".teams-body")].map((b) => b.textContent);
    expect(shown).toHaveLength(81);
    expect(shown[0]).toBe("m0");
    expect(shown[80]).toBe("n80");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "↑ Load older messages" })));
    expect(rpc.mock.calls.at(-1)).toEqual([RPC.messages, { chatId: "chat-a", before: "oldest" }]);
  });

  it("replaces edited and deleted messages from messagesChanged, keeping the agent label", async () => {
    useStore.setState({ sessions: { "sess-1": { title: "Fix login bug" } } });
    const send = { messageId: "1", chatId: "chat-a", sessionId: "sess-1", text: "x", at: "2026-11-30T09:00:00Z" };
    const { emit } = await open([
      msg({ id: "1", mine: true, agentSend: send, body: { contentType: "text", content: "first draft" } }),
      msg({ id: "2", at: "2026-11-30T09:30:00Z", body: { contentType: "text", content: "to be deleted" } }),
    ]);
    act(() => emit(EVENTS.messagesChanged, { chatId: "chat-a", messages: [
      msg({ id: "1", mine: true, editedAt: "2026-11-30T09:10:00Z", body: { contentType: "text", content: "second draft" } }),
      msg({ id: "2", at: "2026-11-30T09:30:00Z", deleted: true, body: { contentType: "html", content: "" } }),
      msg({ id: "unknown", body: { contentType: "text", content: "not shown before" } }),
    ] }));
    expect(screen.getByText("second draft")).toBeTruthy();
    expect(screen.getByText("(edited)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fix login bug" })).toBeTruthy();
    expect(screen.queryByText("to be deleted")).toBeNull();
    expect(screen.getByText("This message was deleted")).toBeTruthy();
    expect(screen.queryByText("not shown before")).toBeNull();
  });

  it("a burst of 80 in the daemon's order (newMessages, then chats) is caught up without a gap", async () => {
    const text = (id: string) => ({ contentType: "text" as const, content: id });
    const at = (i: number) => new Date(Date.parse("2026-11-30T10:00:00Z") + i * 1000).toISOString();
    const m0 = msg({ id: "m0", at: at(0), body: text("m0") });
    const { emit, answers } = await open([m0], { before: "oldest" });
    const burst = Array.from({ length: 80 }, (_, i) => msg({ id: `n${i + 1}`, at: at(i + 1), body: text(`n${i + 1}`) }));
    answers[RPC.messages] = (p: { before?: string }) =>
      !p.before ? page(burst.slice(30), "p2") : p.before === "p2" ? page([m0, ...burst.slice(0, 30)], "oldest-again") : page([], null);
    // The daemon announces the newest 50 from others, then the chat list.
    await act(async () => emit(EVENTS.newMessages, { chatId: "chat-a", chatTitle: "Platform team", messages: burst.slice(30) }));
    await act(async () => emit(EVENTS.chats, { chats: [chat({ id: "chat-a", lastMessage: { id: "n80", from: "Alice", fromId: "user-alice", text: "n80", at: at(80), system: false } })], lastSync: null }));
    const shown = [...document.querySelectorAll(".teams-body")].map((b) => b.textContent);
    expect(shown).toEqual(["m0", ...burst.map((m) => m.id)]);
  });

  it("a message that is only a card has no empty bubble; one with text keeps it", async () => {
    const cardAttachment = { id: "a", kind: "card" as const, cardType: "adaptive" as const, name: null, contentType: "application/vnd.microsoft.card.adaptive", url: null, text: "t",
      content: { type: "AdaptiveCard", body: [{ type: "TextBlock", text: "card text" }] } };
    await open([
      msg({ id: "1", body: { contentType: "html", content: "" }, text: "", attachments: [cardAttachment] }),
      msg({ id: "2", at: "2026-11-30T09:30:00Z", body: { contentType: "html", content: "<p>with words</p>" }, text: "with words", attachments: [{ ...cardAttachment, id: "b" }] }),
    ]);
    expect(screen.getAllByText("card text")[0].closest(".teams-msg")?.querySelector(".teams-bubble")).toBeNull();
    expect(screen.getByText("with words").closest(".teams-bubble")).not.toBeNull();
  });

  it("loads older messages with `before`", async () => {
    const { rpc, answers } = await open([msg({ id: "5", at: "2026-11-30T09:00:00Z", body: { contentType: "text", content: "newer" } })], { before: "cursor-1" });
    answers[RPC.messages] = page([msg({ id: "4", at: "2026-11-29T09:00:00Z", body: { contentType: "text", content: "older" } })], null);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "↑ Load older messages" })));
    expect(rpc).toHaveBeenCalledWith(RPC.messages, { chatId: "chat-a", before: "cursor-1" });
    const texts = [...document.querySelectorAll(".teams-body")].map((b) => b.textContent);
    expect(texts).toEqual(["older", "newer"]);
    expect(screen.getByText("Start of conversation")).toBeTruthy();
  });

  it("says when older messages could not be read, with Retry", async () => {
    const { answers } = await open([msg({ id: "5" })], { before: "c" });
    answers[RPC.messages] = () => Promise.reject(new Error("503"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "↑ Load older messages" })));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load older messages");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("a first read that fails offers Retry", async () => {
    const { answers } = await open([], { answers: { [RPC.messages]: () => Promise.reject(new Error("Graph said no")) } });
    expect(screen.getByRole("alert").textContent).toContain("Graph said no");
    answers[RPC.messages] = page([msg({ id: "1", body: { contentType: "text", content: "back" } })]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(screen.getByText("back")).toBeTruthy();
  });
});

describe("Composer", () => {
  beforeEach(() => {
    useTeams.setState(initialState);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    setCtx(null);
    vi.restoreAllMocks();
  });

  it("Enter sends, Shift+Enter does not, an empty box does not", async () => {
    let resolve!: (m: TeamsMessage) => void;
    const { rpc } = await open([], { answers: { [RPC.send]: () => new Promise((r) => (resolve = r)) } });
    const box = screen.getByRole("textbox", { name: "Message Platform team" });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: "line one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(rpc).not.toHaveBeenCalledWith(RPC.send, expect.anything());
    fireEvent.keyDown(box, { key: "Enter" });
    expect(rpc).toHaveBeenCalledWith(RPC.send, { chatId: "chat-a", text: "line one" });
    expect((box as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByText("Sending…")).toBeTruthy();
    await act(async () => resolve(msg({ id: "sent-1", mine: true, at: "2026-11-30T10:00:00Z", body: { contentType: "html", content: "line one" } })));
    expect(screen.queryByText("Sending…")).toBeNull();
    expect(screen.getByText("line one").closest(".teams-msg")?.classList.contains("teams-pending")).toBe(false);
  });

  it("ignores Enter while an input method is composing", async () => {
    const { rpc } = await open([], { answers: { [RPC.send]: msg({ id: "x" }) } });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "にほん" } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(rpc).not.toHaveBeenCalledWith(RPC.send, expect.anything());
  });

  it("a failed send keeps the text with Retry and Discard", async () => {
    const { rpc, answers } = await open([], { answers: { [RPC.send]: () => Promise.reject(new Error("Forbidden: you are not a member")) } });
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "hello there" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(screen.getByRole("alert").textContent).toContain("Not sent — Forbidden: you are not a member");
    expect(screen.getByText("hello there")).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe("");
    answers[RPC.send] = msg({ id: "s2", mine: true, body: { contentType: "html", content: "hello there" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(rpc.mock.calls.filter(([n]) => n === RPC.send)).toEqual([[RPC.send, { chatId: "chat-a", text: "hello there" }], [RPC.send, { chatId: "chat-a", text: "hello there" }]]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("hello there")).toHaveLength(1);
  });

  it("Discard drops a failed message", async () => {
    await open([], { answers: { [RPC.send]: () => Promise.reject(new Error("network")) } });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "oops" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("oops")).toBeNull();
  });

  it("blocks a message over the daemon's limit", async () => {
    await open([]);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "<".repeat(5_001) } });
    expect(screen.getByRole("alert").textContent).toContain("Too long");
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
