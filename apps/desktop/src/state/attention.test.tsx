import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Item, Session } from "../gen";
import type { RpcClient } from "../lib/rpc";
import type { InboxItem } from "../mods/registry";
import { useModInbox } from "../mods/inbox";
import { Sidebar } from "../components/Sidebar";
import { InboxButton } from "../components/InboxButton";
import { StatusBar } from "../components/StatusBar";
import { useKeyboard } from "../hooks/useKeyboard";
import { registerCoreCommands } from "../commands/core";
import { formatKeys, normalizeChord } from "../lib/keymap";
import { isMac } from "../lib/platform";
import { inboxCount, quietReportTurn, useInboxCount, useMarkViewedSeen } from "./attention";
import { defaultSettings, emptyTranscript, useStore } from "./store";

function session(id: string, patch: Partial<Session> = {}): Session {
  return { id, title: id, cwd: `/work/${id}`, provider: "claude", status: "idle", mode: "structured", archived: false, pinned: false,
    pending_count: 0, last_activity: "2026-10-15T00:00:00Z", group: null, worktree: null, model: null, orchestrator: false, orchestrator_id: null, attention: null, ...patch } as Session;
}

/** An item a mod put in the inbox. */
function inboxItem(id: string, unread = true): InboxItem {
  return { id, title: `News ${id}`, at: "2026-10-15T00:00:00Z", unread };
}

const markSeen = vi.fn(async (id: string) => session(id));
let focused = true;
let visibility: DocumentVisibilityState = "visible";
const marker = (id: string) => document.querySelector<HTMLElement>(`[data-session-id="${id}"] .title-line .attention`);
const setFocused = (on: boolean) => act(() => {
  focused = on;
  window.dispatchEvent(new Event(on ? "focus" : "blur"));
});

const setVisible = (on: boolean) => act(() => {
  visibility = on ? "visible" : "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
});

beforeEach(() => {
  focused = true;
  visibility = "visible";
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Element.prototype.scrollIntoView = vi.fn();
  markSeen.mockClear();
  useModInbox.setState({ items: [] });
  useStore.setState({
    // Settings never arrive, so rows do not re-render behind the test's back.
    client: { markSeen, getSetting: () => new Promise(() => {}) } as unknown as RpcClient,
    sessions: {
      done: session("done", { attention: "done" }),
      failed: session("failed", { attention: "failed", status: "error" }),
      waiting: session("waiting", { attention: "waiting", status: "waiting_approval", pending_count: 2 }),
      quiet: session("quiet"),
    },
    sessionOrder: ["done", "failed", "waiting", "quiet"], transcripts: {}, sidebarFilter: "", showArchived: false,
    expandedOrchestras: [], collapsedSubOrchestras: [], workspaces: [], selectedId: null, sidebarCursor: null, modView: null, settings: defaultSettings,
    dialog: { kind: "none" }, paletteOpen: false,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("marks sessions that stopped since they were opened, each kind its own way", () => {
  render(<Sidebar />);
  expect(marker("done")?.className).toBe("attention done");
  expect(marker("failed")?.className).toBe("attention failed");
  expect(marker("waiting")?.className).toBe("attention waiting");
  expect(marker("waiting")?.getAttribute("aria-label")).toBe("Waiting on you since you last looked");
  expect(marker("quiet")).toBeNull();
  expect(document.querySelector('[data-session-id="done"]')?.classList.contains("unseen")).toBe(true);
  expect(document.querySelector('[data-session-id="quiet"]')?.classList.contains("unseen")).toBe(false);
});

it("clears the marker of the session the user opens, and keeps the others across switches", () => {
  renderHook(() => useMarkViewedSeen());
  render(<Sidebar />);
  act(() => useStore.getState().select("done"));
  expect(markSeen).toHaveBeenCalledWith("done");
  expect(useStore.getState().sessions.done.attention).toBeNull();
  expect(marker("done")).toBeNull();

  act(() => useStore.getState().select("quiet"));
  expect(markSeen).toHaveBeenCalledTimes(1);
  expect(marker("failed")).not.toBeNull();
  expect(marker("waiting")).not.toBeNull();
  // The pending approvals stay: opening a session does not answer them.
  expect(useStore.getState().sessions.waiting.pending_count).toBe(2);
});

it("does not mark a session that stops while the user looks at it, only while they look elsewhere", () => {
  renderHook(() => useMarkViewedSeen());
  render(<Sidebar />);
  act(() => useStore.getState().select("quiet"));
  act(() => useStore.getState().upsertSession(session("quiet", { attention: "done" })));
  expect(markSeen).toHaveBeenCalledWith("quiet");
  expect(useStore.getState().sessions.quiet.attention).toBeNull();

  // Another window has the focus: the selected session is not being looked at.
  setFocused(false);
  markSeen.mockClear();
  act(() => useStore.getState().upsertSession(session("quiet", { attention: "done" })));
  expect(markSeen).not.toHaveBeenCalled();
  expect(marker("quiet")).not.toBeNull();
  // Coming back to the window is looking at it.
  setFocused(true);
  expect(markSeen).toHaveBeenCalledWith("quiet");
  expect(marker("quiet")).toBeNull();
});

it("does not clear a session hidden behind a mod's view", () => {
  renderHook(() => useMarkViewedSeen());
  act(() => useStore.setState({ selectedId: "done", modView: { modId: "test-mod", id: "view" } }));
  expect(markSeen).not.toHaveBeenCalled();
  expect(useStore.getState().sessions.done.attention).toBe("done");
});

it("marks a leader's workers chip with the most urgent kind under it, and rolls up only a worker that waits", () => {
  useStore.setState({
    sessions: {
      lead: session("lead", { orchestrator: true }),
      w1: session("w1", { orchestrator_id: "lead", attention: "done" }),
      w2: session("w2", { orchestrator_id: "lead", attention: "waiting", pending_count: 1 }),
    },
    sessionOrder: ["lead", "w1", "w2"],
  });
  render(<Sidebar />);
  const chip = document.querySelector<HTMLElement>('[data-session-id="lead"] .chip.workers');
  expect(chip?.querySelector(".attention")?.className).toBe("attention waiting");
  expect(chip?.querySelector(".attention")?.getAttribute("aria-label")).toBe("Workers: waiting on you since you last looked");
  expect(chip?.title).toBe("w1 · finished\nw2 · waiting on you");
  // The leader's row carries the tree's marker and pending count.
  expect(marker("lead")?.className).toBe("attention waiting");
  expect(document.querySelector('[data-session-id="lead"] .title-line .badge')?.getAttribute("title")).toBe("1 waiting on you: 1 in w2");

  // A finished worker alone does not put its leader in Waiting for you.
  act(() => useStore.getState().upsertSession(session("w2", { orchestrator_id: "lead" })));
  expect([...document.querySelectorAll(".section-label")].map((el) => el.textContent)).toEqual(["Idle"]);
  expect(marker("lead")?.className).toBe("attention done");
});

it("counts what the inbox lists: waiting approvals and questions, and what mods report unread", () => {
  useModInbox.setState({ items: [
    { modId: "one", computer: "local", items: [inboxItem("1"), inboxItem("2", false)] },
    { modId: "two", computer: "local", items: [inboxItem("3")] },
  ] });
  expect(inboxCount(useStore.getState())).toBe(4);
  const { result } = renderHook(() => useInboxCount());
  expect(result.current).toBe(4);
  act(() => useModInbox.setState({ items: [{ modId: "one", computer: "local", items: [inboxItem("1"), inboxItem("2", false)] }] }));
  expect(result.current).toBe(3);
  act(() => useStore.getState().upsertSession(session("waiting", { pending_count: 0 })));
  expect(result.current).toBe(1);
  act(() => useModInbox.setState({ items: [] }));
  expect(result.current).toBe(0);
});

it("does not count a session as looked at while the window is hidden", () => {
  renderHook(() => useMarkViewedSeen());
  setVisible(false);
  act(() => useStore.getState().select("done"));
  expect(markSeen).not.toHaveBeenCalled();
  setVisible(true);
  expect(markSeen).toHaveBeenCalledWith("done");
});

it("does not count a session as looked at while a dialog or the palette covers it", () => {
  renderHook(() => useMarkViewedSeen());
  render(<Sidebar />);
  act(() => useStore.setState({ dialog: { kind: "inbox" } }));
  act(() => useStore.getState().select("done"));
  expect(markSeen).not.toHaveBeenCalled();
  expect(marker("done")).not.toBeNull();
  act(() => useStore.setState({ dialog: { kind: "none" }, paletteOpen: true }));
  expect(markSeen).not.toHaveBeenCalled();
  act(() => useStore.setState({ paletteOpen: false }));
  expect(markSeen).toHaveBeenCalledWith("done");
  expect(marker("done")).toBeNull();
});

it("warns when the daemon could not mark a session seen", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  markSeen.mockRejectedValueOnce(new Error("gone"));
  renderHook(() => useMarkViewedSeen());
  act(() => useStore.getState().select("done"));
  await act(async () => {});
  expect(warn).toHaveBeenCalledWith("Could not mark session done seen:", expect.any(Error));
});

/** A default binding as the app shows it. */
const keys = (chord: string) => formatKeys(normalizeChord(chord, isMac, defaultSettings.leader), isMac);

/** The top bar's button as the app shows it, with the keymap installed. */
function TopBar() {
  useKeyboard();
  return <InboxButton />;
}

it("keeps the inbox button in the top bar and badges it with what the inbox lists", async () => {
  const unregister = registerCoreCommands();
  useStore.setState({ sessions: { quiet: session("quiet") }, sessionOrder: ["quiet"] });
  render(<TopBar />);
  const button = screen.getByRole("button", { name: "Inbox" });
  expect(button.querySelector(".badge")).toBeNull();
  expect(button.title).toBe(`Inbox: nothing waiting (${keys("mod+i")})`);

  // Approvals waiting in a session and an unread item from a mod.
  act(() => {
    useStore.getState().upsertSession(session("waiting", { pending_count: 2 }));
    useModInbox.setState({ items: [{ modId: "one", computer: "local", items: [inboxItem("1"), inboxItem("2", false)] }] });
  });
  expect(button.getAttribute("aria-label")).toBe("Inbox, 3 items");
  expect(button.querySelector(".badge")?.textContent).toBe("3");
  expect(button.title).toBe(`Inbox: 3 waiting on you or unread (${keys("mod+i")})`);
  await act(async () => { fireEvent.click(button); });
  expect(useStore.getState().dialog).toEqual({ kind: "inbox" });
  unregister();
});

it("shows the shortcuts the keymap has, also after they are rebound", () => {
  function Bars() {
    useKeyboard();
    return <><InboxButton /><StatusBar /></>;
  }
  useStore.setState({ sessions: { waiting: session("waiting", { pending_count: 1 }) }, sessionOrder: ["waiting"] });
  render(<Bars />);
  const statusbar = document.querySelector(".statusbar")!;
  const kbds = () => [...statusbar.querySelectorAll("kbd")].map((k) => k.textContent);
  expect(kbds()).toEqual([keys("mod+i"), keys("ctrl+space"), keys("mod+k"), "?"]);
  act(() => useStore.getState().setSettings({ keymapOverrides: [{ keys: "mod+i", command: "" }, { keys: "mod+shift+i", command: "inbox.open" }] }));
  expect(kbds()[0]).toBe(keys("mod+shift+i"));
  expect(screen.getByRole("button", { name: /^Inbox/ }).title).toContain(keys("mod+shift+i"));
});

it("keeps quiet about a turn on a worker report while other workers still work", () => {
  const message = (id: string, text: string): Item =>
    ({ id, session_id: "o", turn_id: null, kind: "user_message", status: "completed", title: null, text, data: {}, parent_id: null, started_at: "", ended_at: null });
  const reply: Item = { ...message("a", "Noted."), kind: "agent_message" };
  const transcript = (...items: Item[]) => ({ o: { ...emptyTranscript(), order: items.map((i) => i.id), items: Object.fromEntries(items.map((i) => [i.id, i])) } });
  const report = message("r", "[Aura] Worker report. This message comes from Aura, not the user.\n\n### Builder");
  const sessions = (status: Session["status"]) => ({ o: session("o", { orchestrator: true }), w: session("w", { orchestrator_id: "o", status }) });

  useStore.setState({ sessions: sessions("running"), transcripts: transcript(report, reply) });
  expect(quietReportTurn(useStore.getState(), "o")).toBe(true);
  // The last worker stopped: the turn on its report is news.
  useStore.setState({ sessions: sessions("idle") });
  expect(quietReportTurn(useStore.getState(), "o")).toBe(false);
  // The user's own turn always is.
  useStore.setState({ sessions: sessions("running"), transcripts: transcript(report, message("u", "and now?"), reply) });
  expect(quietReportTurn(useStore.getState(), "o")).toBe(false);
});
