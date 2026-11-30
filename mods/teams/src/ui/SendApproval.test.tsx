// @vitest-environment jsdom
// Agents' messages held for approval: shown exactly, sent or rejected only on an explicit click.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EVENTS, RPC, type SendRequest } from "../shared/types";
import { chat, fakeCtx, msg, status } from "../test/ctx";
import { useStore } from "../test/host";
import { ChatView } from "./ChatView";
import { setCtx } from "./ctx";
import { openInboxItem } from "./InboxItem";
import { connect, initialState, useTeams } from "./store";
import { TeamsSection } from "./TeamsSection";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const request = (over: Partial<SendRequest> = {}): SendRequest => ({
  id: "req-1", chatId: "chat-a", chatTitle: "Platform team", text: "<b>Deploying</b> now\nsecond line", sessionId: "sess-1",
  at: new Date(NOW - 60_000).toISOString(), expiresAt: new Date(NOW + 4 * 60_000 + 32_000).toISOString(), ...over,
});

let off: (() => void) | null = null;

async function setup(requests: SendRequest[], extra: Record<string, unknown> = {}) {
  const fake = fakeCtx({
    [RPC.status]: status(), [RPC.chats]: { chats: [chat({ id: "chat-a", title: "Platform team" })], lastSync: null },
    [RPC.pendingSends]: requests, [RPC.messages]: { chatId: "chat-a", messages: [], before: null }, ...extra,
  });
  off = connect();
  await act(async () => {});
  return fake;
}

describe("agent send approval", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(NOW);
    useTeams.setState(initialState);
    useStore.setState({ sessions: { "sess-1": { title: "Fix login bug", provider: "claude" } } });
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });
  afterEach(() => {
    cleanup();
    off?.();
    off = null;
    setCtx(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows the request in its chat with the exact text as text, the session and a countdown", async () => {
    await setup([request(), request({ id: "other", chatId: "chat-b", text: "elsewhere" })]);
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    const card = screen.getByRole("article", { name: "Fix login bug wants to send a message" });
    expect(card.querySelector(".teams-approval-text")?.textContent).toBe("<b>Deploying</b> now\nsecond line");
    expect(card.querySelector("b")).toBeNull();
    expect(screen.queryByText("elsewhere")).toBeNull();
    expect(screen.getByRole("timer").textContent).toBe("expires in 4:32");
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole("timer").textContent).toBe("expires in 4:30");
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(screen.getByRole("timer").textContent).toBe("expired");
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a request that waits 15 minutes counts down from 15:00 to expired", async () => {
    await setup([request({ at: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 15 * 60_000).toISOString() })]);
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    expect(screen.getByRole("timer").textContent).toBe("expires in 15:00");
    act(() => vi.advanceTimersByTime(10 * 60_000 + 1000));
    expect(screen.getByRole("timer").textContent).toBe("expires in 4:59");
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(false);
    act(() => vi.advanceTimersByTime(5 * 60_000));
    expect(screen.getByRole("timer").textContent).toBe("expired");
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("Enter in the composer sends the typed message, never the request", async () => {
    const fake = await setup([request()], { [RPC.send]: msg({ id: "typed", mine: true }) });
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "mine" } });
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    expect(fake.rpc).not.toHaveBeenCalledWith(RPC.approveSend, expect.anything());
    expect(fake.rpc).toHaveBeenCalledWith(RPC.send, { chatId: "chat-a", text: "mine" });
    expect(screen.getByRole("article")).toBeTruthy();
  });

  it("Approve sends it and shows the message; Reject drops it", async () => {
    const sent = msg({ id: "sent-1", mine: true, at: "2026-11-30T10:00:00Z", body: { contentType: "text", content: "Deploying now" },
      agentSend: { messageId: "sent-1", chatId: "chat-a", sessionId: "sess-1", text: "Deploying now", at: "2026-11-30T10:00:00Z", approval: "user" } });
    const fake = await setup([request(), request({ id: "req-2", text: "second" })], { [RPC.approveSend]: sent, [RPC.rejectSend]: true });
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    const [first, second] = screen.getAllByRole("article");
    await act(async () => fireEvent.click(first.querySelector("button.btn.primary")!));
    expect(fake.rpc).toHaveBeenCalledWith(RPC.approveSend, { id: "req-1" });
    expect(screen.getByText("Deploying now").closest(".teams-msg")).not.toBeNull();
    expect(screen.getByText(/approved by you/)).toBeTruthy();
    await act(async () => fireEvent.click(second.querySelector("button.btn.text")!));
    expect(fake.rpc).toHaveBeenCalledWith(RPC.rejectSend, { id: "req-2" });
    expect(screen.queryAllByRole("article")).toHaveLength(0);
  });

  it("a failed approval keeps the request with the reason", async () => {
    await setup([request()], { [RPC.approveSend]: () => Promise.reject(new Error("403 Forbidden")) });
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Approve and send" })));
    expect(screen.getByRole("alert").textContent).toBe("Not sent — 403 Forbidden");
    expect(screen.getByRole("article")).toBeTruthy();
  });

  it("live: requests come and go with the daemon's events; one that expired elsewhere is said once", async () => {
    const fake = await setup([]);
    act(() => fake.emit(EVENTS.sendRequest, request()));
    expect(useTeams.getState().requests.map((r) => r.id)).toEqual(["req-1"]);
    act(() => fake.emit(EVENTS.sendRequestResolved, { id: "req-1", outcome: "expired" }));
    expect(useTeams.getState().requests).toEqual([]);
    expect(fake.toasts.at(-1)?.message).toContain("not sent");
    act(() => fake.emit(EVENTS.sendRequestResolved, { id: "req-1", outcome: "expired" }));
    expect(fake.toasts).toHaveLength(1);
  });

  it("the sidebar says how many wait and opens the chat", async () => {
    const fake = await setup([request(), request({ id: "r2", chatId: "chat-b" })]);
    render(<TeamsSection focused />);
    fireEvent.click(screen.getByRole("button", { name: "2 agent messages waiting for approval" }));
    expect(fake.views.at(-1)).toMatchObject({ id: "chat", props: { chatId: "chat-a" } });
  });

  it("inbox items of either kind open the chat", async () => {
    const fake = await setup([]);
    openInboxItem({ id: "x", title: "t", at: "2026-11-30T10:00:00Z", unread: true, data: { kind: "sendRequest", requestId: "req-1", chatId: "chat-r" } });
    openInboxItem({ id: "y", title: "t", at: "2026-11-30T10:00:00Z", unread: true, data: { kind: "chat", chatId: "chat-c" } });
    expect(fake.views.map((v) => v.props.chatId)).toEqual(["chat-r", "chat-c"]);
  });

  it("signing out drops the requests", async () => {
    const fake = await setup([request()]);
    act(() => fake.emit(EVENTS.status, status({ state: "signedOut" })));
    expect(useTeams.getState().requests).toEqual([]);
  });
});
