// @vitest-environment jsdom
// Teams on a paired computer (`ctx.computer.remote`) and this computer's Teams shown under one
// (`ctx.computer.fallback`): docs/design/remote-mods.md §7 and §9.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RPC, type SendRequest, type TeamsStatus } from "../shared/types";
import { chat, fakeCtx, status } from "../test/ctx";
import { useStore } from "../test/host";
import { activate } from "../ui";
import { ChatView } from "./ChatView";
import { setCtx } from "./ctx";
import { connect, initialState, useTeams } from "./store";
import { TeamsSection } from "./TeamsSection";

const MAC = { id: "server-1", name: "Studio Mac", remote: true, fallback: false };
let off: (() => void) | null = null;

async function section(s: TeamsStatus) {
  const fake = fakeCtx({ [RPC.status]: s, [RPC.chats]: { chats: [], lastSync: null } });
  fake.setComputer(MAC);
  off = connect();
  render(<TeamsSection focused />);
  await act(async () => {});
  return fake;
}

describe("Teams on a paired computer", () => {
  beforeEach(() => useTeams.setState(initialState));
  afterEach(() => {
    cleanup();
    off?.();
    off = null;
    setCtx(null);
  });

  it("signed out: says to sign in on that computer, offers no sign-in here", async () => {
    const f = await section(status({ state: "signedOut" }));
    expect(screen.getByText("Sign in to Teams on Studio Mac. Its chats then show here.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(f.rpc).not.toHaveBeenCalledWith(RPC.signIn, expect.anything());
  });

  it("unconfigured or signing in: points there too", async () => {
    await section(status({ state: "unconfigured", error: "AURA_TEAMS_CLIENT_ID is not set", errorKind: "config" }));
    expect(screen.getByText(/Teams is not set up on Studio Mac/)).toBeTruthy();
    expect(screen.getByText("AURA_TEAMS_CLIENT_ID is not set")).toBeTruthy();
    cleanup();
    off?.();
    useTeams.setState(initialState);
    await section(status({ state: "signingIn" }));
    expect(screen.getByText("Signing in to Teams on Studio Mac… finish it there.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an expired sign-in: sign in again there", async () => {
    await section(status({ state: "signedIn", errorKind: "auth", error: "The sign-in expired" }));
    expect(screen.getByText("Sign in again on Studio Mac.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
  });

  it("its Sign in and Sign out commands are hidden and refuse", async () => {
    const f = fakeCtx({ [RPC.status]: status({ state: "signedOut" }), [RPC.chats]: { chats: [], lastSync: null } });
    f.setComputer(MAC);
    const dispose = activate(f.api);
    await act(async () => {});
    expect(f.context.get("remote")).toBe(true);
    expect(f.commands.get("signIn")!.when).toContain("!mod.teams.remote");
    expect(f.commands.get("signOut")!.when).toContain("!mod.teams.remote");
    await act(async () => f.commands.get("signIn")!.run());
    await act(async () => f.commands.get("signOut")!.run());
    expect(f.rpc).not.toHaveBeenCalledWith(RPC.signIn, undefined);
    expect(f.rpc).not.toHaveBeenCalledWith(RPC.signOut, undefined);
    expect(f.toasts.at(-1)?.message).toBe("Teams signs in and out on Studio Mac: do it in Aura there.");
    dispose();
  });
});

describe("this computer's Teams shown under a paired computer", () => {
  const NOW = Date.parse("2026-11-30T10:00:00Z");
  const request: SendRequest = {
    id: "req-1", chatId: "chat-a", chatTitle: "Platform team", text: "Deploying now", sessionId: "sess-1",
    at: new Date(NOW - 60_000).toISOString(), expiresAt: new Date(NOW + 4 * 60_000).toISOString(),
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(NOW);
    useTeams.setState(initialState);
    useStore.setState({ sessions: {}, selectedId: null });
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

  it("sends and approves only after this computer's Teams was chosen for the view", async () => {
    const f = fakeCtx({
      [RPC.status]: status(), [RPC.chats]: { chats: [chat({ id: "chat-a", title: "Platform team" })], lastSync: null },
      [RPC.pendingSends]: [request], [RPC.messages]: { chatId: "chat-a", messages: [], before: null }, [RPC.markRead]: true,
    });
    f.setComputer({ id: "local", name: "This computer", remote: false, fallback: true });
    off = connect();
    await act(async () => {});
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    expect(screen.getByText("This chat is in Teams on this computer, not on the computer this window shows.")).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send from this computer" }));
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve and send" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shown as itself again: no choice needed", async () => {
    const f = fakeCtx({
      [RPC.status]: status(), [RPC.chats]: { chats: [chat({ id: "chat-a", title: "Platform team" })], lastSync: null },
      [RPC.messages]: { chatId: "chat-a", messages: [], before: null }, [RPC.markRead]: true,
    });
    f.setComputer({ id: "local", name: "This Mac", remote: false, fallback: true });
    off = connect();
    await act(async () => {});
    render(<ChatView props={{ key: "chat-a", chatId: "chat-a" }} close={() => {}} active />);
    await act(async () => {});
    expect(screen.queryByRole("textbox")).toBeNull();
    act(() => f.setComputer({ fallback: false }));
    expect(screen.getByRole("textbox")).toBeTruthy();
  });
});
