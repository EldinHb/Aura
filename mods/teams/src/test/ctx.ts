// A stand-in `ctx` (UiApi) for the teams mod's UI tests: daemon calls through a vi.fn whose
// answers a test sets per RPC, events delivered with `emit`, and the views, dialogs, toasts,
// context keys, sidebar tab badges and tabs shown it was asked for recorded for the test to read.
import { vi } from "vitest";
import type { CommandDef, UiApi } from "@aura/mod-sdk/ui";
import type { ChatSummary, TeamsMessage, TeamsStatus } from "../shared/types";
import { setCtx } from "../ui/ctx";

type Fn = (payload: any) => void;
type Answer = unknown | ((params: any) => unknown);

export function fakeCtx(answers: Record<string, Answer> = {}) {
  const listeners = new Map<string, Set<Fn>>();
  const connection = new Set<(state: "open" | "closed" | "connecting") => void>();
  const clicks = new Set<(target: any) => void>();
  const storage = new Map<string, unknown>();
  const toasts: { message: string; level?: string }[] = [];
  const views: { id: string; props: any; opts?: { preview?: boolean } }[] = [];
  const dialogs: { id: string; props: any }[] = [];
  const context = new Map<string, unknown>();
  const commands = new Map<string, CommandDef>();
  const slots: Record<string, any[]> = {};
  const badges = new Map<string, { badge: number | string | null; label?: string }>();
  const shownTabs: string[] = [];
  const rpc = vi.fn(async (name: string, params?: any): Promise<any> => {
    const a = answers[name];
    return typeof a === "function" ? (a as (p: any) => unknown)(params) : a;
  });
  const confirm = vi.fn(async () => true);
  const settings: Record<string, unknown> = { pollSeconds: 30, notify: true, agentsMaySend: true };
  let computer = { id: "local", name: "This computer", remote: false, fallback: false };
  const computerListeners = new Set<(c: typeof computer) => void>();
  const slot = (name: string) => (def: unknown) => {
    (slots[name] ??= []).push(def);
    return () => { slots[name] = slots[name].filter((d) => d !== def); };
  };
  const api = {
    mod: { id: "teams", version: "0.1.0" },
    get computer() {
      return computer;
    },
    onComputerChange: (fn: (c: typeof computer) => void) => { computerListeners.add(fn); return () => { computerListeners.delete(fn); }; },
    window: "main",
    rpc: (name: string, params?: unknown) => rpc(name, params),
    on: (name: string, fn: Fn) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(fn);
      return () => { listeners.get(name)!.delete(fn); };
    },
    onConnection: (fn: (state: "open" | "closed" | "connecting") => void) => { connection.add(fn); return () => { connection.delete(fn); }; },
    storage: { get: (k: string) => storage.get(k), set: (k: string, v: unknown) => void storage.set(k, v), delete: (k: string) => void storage.delete(k) },
    commands: {
      register: (cmd: CommandDef) => { commands.set(cmd.id, cmd); return () => { commands.delete(cmd.id); }; },
      run: (id: string, arg?: unknown) => void commands.get(id)?.run(arg),
    },
    settings: { get: (k: string) => settings[k], set: async () => {}, onChange: () => () => {} },
    context: { set: (k: string, v: unknown) => void context.set(k, v) },
    ui: {
      sidebarTab: slot("sidebarTab"),
      setSidebarTabBadge: (id: string, badge: number | string | null, label?: string) => void badges.set(id, { badge, label }),
      showSidebarTab: (id: string) => void shownTabs.push(id),
      view: slot("view"),
      statusBarItem: slot("statusBarItem"),
      dialog: slot("dialog"),
      inboxRenderer: slot("inboxRenderer"),
    },
    openView: (id: string, props?: any, opts?: { preview?: boolean }) => void views.push({ id, props, opts }),
    openDialog: (id: string, props?: any) => void dialogs.push({ id, props }),
    toast: (message: string, level?: string) => void toasts.push({ message, level }),
    confirm,
    onNotificationClick: (fn: (target: any) => void) => { clicks.add(fn); return () => { clicks.delete(fn); }; },
  };
  setCtx(api as unknown as UiApi);
  return {
    api: api as unknown as UiApi,
    rpc,
    confirm,
    toasts,
    views,
    dialogs,
    context,
    commands,
    slots,
    badges,
    shownTabs,
    storage,
    settings,
    answers,
    emit: (name: string, payload: unknown) => listeners.get(name)?.forEach((fn) => fn(payload)),
    connect: (state: "open" | "closed" | "connecting") => connection.forEach((fn) => fn(state)),
    click: (target: unknown) => clicks.forEach((fn) => fn(target)),
    /** What `ctx.computer` says from now on; listeners hear of it. */
    setComputer: (c: Partial<typeof computer>) => {
      computer = { ...computer, ...c };
      computerListeners.forEach((fn) => fn(computer));
    },
  };
}

export const ME_ID = "user-me";

export function status(over: Partial<TeamsStatus> = {}): TeamsStatus {
  const state = over.state ?? "signedIn";
  return {
    state,
    signedIn: state === "signedIn",
    user: state === "signedIn" ? { id: ME_ID, displayName: "Me Myself", mail: "me@example.test" } : null,
    lastSync: state === "signedIn" ? "2026-11-30T09:59:00Z" : null,
    error: null,
    errorKind: null,
    retryAt: null,
    ...over,
  };
}

let n = 0;
export function chat(over: Partial<ChatSummary> & { id?: string } = {}): ChatSummary {
  const id = over.id ?? `chat-${++n}`;
  return {
    id,
    title: "Alice Lee",
    kind: "oneOnOne",
    members: [{ userId: "user-alice", displayName: "Alice Lee", me: false }, { userId: ME_ID, displayName: "Me Myself", me: true }],
    lastMessage: { id: `${id}-last`, from: "Alice Lee", fromId: "user-alice", text: "Can you review the PR?", at: "2026-11-30T09:55:00Z", system: false },
    unread: false,
    unreadCount: 0,
    webUrl: `https://teams.microsoft.com/l/chat/${id}/0`,
    ...over,
  };
}

export function msg(over: Partial<TeamsMessage> & { id: string }): TeamsMessage {
  const mine = over.mine ?? false;
  return {
    chatId: "chat-a",
    kind: "message",
    from: mine ? { id: ME_ID, name: "Me Myself", kind: "user" } : { id: "user-alice", name: "Alice Lee", kind: "user" },
    mine,
    at: "2026-11-30T09:00:00Z",
    editedAt: null,
    deleted: false,
    body: { contentType: "html", content: "<p>Hello</p>" },
    text: "Hello",
    attachments: [],
    images: [],
    mentions: [],
    importance: "normal",
    agentSend: null,
    ...over,
  };
}
