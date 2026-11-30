// What the UI half knows of the daemon half: the sign-in status, the chat list, a sign-in in
// progress, and which chat the open view shows. One store for the sidebar section, the chat view,
// the status-bar item and the commands; `connect` keeps it in step with the daemon's events.
import { create } from "zustand";
import { openExternal } from "@aura/host";
import { EVENTS, RPC, type AuthEvent, type ChatsSnapshot, type ChatSummary, type SendRequest, type SendRequestResolved, type SignInStart, type TeamsMessage, type TeamsStatus, type ViewingParams } from "../shared/types";
import { getCtx } from "./ctx";

export interface TeamsState {
  status: TeamsStatus | null;
  chats: ChatSummary[];
  lastSync: string | null;
  /** The chat list has been read at least once (from the daemon's cache or Graph). */
  loaded: boolean;
  /** Reading the status or the chat list failed (the daemon is not there, or Graph answered an error). */
  loadError: string | null;
  refreshing: boolean;
  /** The sign-in started from this window: its redirect address and whether a listener waits for it. */
  signIn: SignInStart | null;
  /** Why the last sign-in failed or the user was signed out; cleared by a new sign-in. */
  authError: string | null;
  /** The chat shown by the active chat view (the sidebar's selected row). */
  activeChatId: string | null;
  /** Bumped on sign-out and on a sign-in as another account: chat views start over. */
  account: number;
  /** Agents' messages waiting for the user's approval, oldest first. */
  requests: SendRequest[];
}

export const initialState: TeamsState = {
  status: null,
  chats: [],
  lastSync: null,
  loaded: false,
  loadError: null,
  refreshing: false,
  signIn: null,
  authError: null,
  activeChatId: null,
  account: 0,
  requests: [],
};

export const useTeams = create<TeamsState>(() => initialState);

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const set = (patch: Partial<TeamsState>) => useTeams.setState(patch);

/**
 * Which account the UI is showing: it changes on sign-out and when another account signs in.
 * Answers asked for under an earlier one are dropped, so no chat of the last account comes back.
 */
let account = 0;
let accountUser: string | null = null;
export const currentAccount = () => account;

function takeChats(s: ChatsSnapshot, asked = account) {
  if (asked !== account || !s || !Array.isArray(s.chats)) return;
  set({ chats: s.chats, lastSync: s.lastSync, loaded: true, loadError: null });
}

function takeStatus(status: TeamsStatus) {
  if (!status || typeof status.state !== "string") return;
  const user = status.state === "signedOut" || status.state === "unconfigured" ? null : (status.user?.id ?? accountUser);
  const patch: Partial<TeamsState> = { status };
  if (user !== accountUser) {
    account++;
    accountUser = user;
    // Another account (or none): nothing of the last one stays on screen.
    Object.assign(patch, { chats: [], lastSync: null, loaded: false, loadError: null, account, requests: [] });
  }
  // A sign-in that ended elsewhere (another window, the pasted address, a time-out).
  if (status.state !== "signingIn") patch.signIn = null;
  if (status.signedIn) patch.authError = null;
  // Signed out: nothing of the last account stays on screen.
  if (status.state === "signedOut" || status.state === "unconfigured") Object.assign(patch, { chats: [], lastSync: null, loaded: false });
  set(patch);
  getCtx()?.context.set("signedIn", status.signedIn);
}

async function loadChats(refresh = false) {
  const ctx = getCtx();
  if (!ctx) return;
  const asked = account;
  try {
    takeChats(await ctx.rpc<ChatsSnapshot>(RPC.chats, refresh ? { refresh: true } : {}), asked);
  } catch (e) {
    if (asked === account) set({ loadError: message(e) });
  }
}

async function loadRequests() {
  const ctx = getCtx();
  if (!ctx) return;
  const asked = account;
  try {
    const list = await ctx.rpc<SendRequest[]>(RPC.pendingSends);
    if (asked === account && Array.isArray(list)) set({ requests: list });
  } catch {
    // An older daemon half, or signed out: nothing waits.
  }
}

function addRequest(r: SendRequest) {
  if (!r?.id) return;
  const list = useTeams.getState().requests.filter((x) => x.id !== r.id);
  set({ requests: [...list, r].sort((a, b) => a.at.localeCompare(b.at)) });
}

const dropRequest = (id: string) => set({ requests: useTeams.getState().requests.filter((r) => r.id !== id) });

/** Sends an agent's waiting message as it is. Rejects with the daemon's reason (it stays waiting). */
export async function approveSend(id: string): Promise<TeamsMessage | undefined> {
  const ctx = getCtx();
  if (!ctx) return;
  const sent = await ctx.rpc<TeamsMessage>(RPC.approveSend, { id });
  dropRequest(id);
  return sent;
}

export async function rejectSend(id: string) {
  const ctx = getCtx();
  if (!ctx) return;
  await ctx.rpc(RPC.rejectSend, { id });
  dropRequest(id);
}

/** Reads the status (and the chats when signed in or starting up with a kept sign-in). */
export async function load() {
  const ctx = getCtx();
  if (!ctx) return;
  try {
    const status = await ctx.rpc<TeamsStatus>(RPC.status);
    takeStatus(status);
    if (status.signedIn || status.state === "connecting") await Promise.all([loadChats(), loadRequests()]);
  } catch (e) {
    set({ loadError: message(e) });
  }
}

/** Subscribes the store to the daemon half's events; returns the disposer. */
export function connect(): () => void {
  const ctx = getCtx();
  if (!ctx) return () => {};
  const offs = [
    ctx.on(EVENTS.status, (s: TeamsStatus) => {
      const was = useTeams.getState().status;
      takeStatus(s);
      // Signed in just now (here or in another window): read the list the daemon has.
      if (s?.signedIn && !was?.signedIn) {
        void loadChats();
        void loadRequests();
      }
    }),
    ctx.on(EVENTS.auth, (ev: AuthEvent) => {
      if (!ev) return;
      if (ev.status) takeStatus(ev.status);
      if (!ev.ok && ev.error) set({ authError: ev.error });
      if (ev.ok) void loadChats();
    }),
    ctx.on(EVENTS.chats, (s: ChatsSnapshot) => takeChats(s)),
    ctx.on(EVENTS.sendRequest, (r: SendRequest) => addRequest(r)),
    ctx.on(EVENTS.sendRequestResolved, (r: SendRequestResolved) => {
      const request = useTeams.getState().requests.find((x) => x.id === r?.id);
      if (!request) return;
      dropRequest(request.id);
      // Approved or rejected here: said already. Told elsewhere (another window, a time-out, a failure): say it once.
      if (ctx.window === "main" && (r.outcome === "failed" || r.outcome === "expired")) {
        ctx.toast(`An agent's message to “${request.chatTitle}” was not sent: ${r.error ?? (r.outcome === "expired" ? "nobody approved it in time" : "it failed")}`, "warn");
      }
    }),
    ctx.onConnection((state) => {
      if (state === "open") void load();
    }),
  ];
  void load();
  return () => offs.forEach((off) => off());
}

export async function refresh() {
  const ctx = getCtx();
  if (!ctx || useTeams.getState().refreshing) return;
  set({ refreshing: true });
  const asked = account;
  try {
    takeChats(await ctx.rpc<ChatsSnapshot>(RPC.refresh), asked);
  } catch (e) {
    if (asked === account) set({ loadError: message(e) });
  } finally {
    set({ refreshing: false });
  }
}

/** Starts the sign-in and opens Microsoft's page in the browser. Rejects with the daemon's reason. */
export async function signIn() {
  const ctx = getCtx();
  if (!ctx) return;
  set({ authError: null });
  const start = await ctx.rpc<SignInStart>(RPC.signIn);
  set({ signIn: start });
  await openExternal(start.authUrl);
}

/** Finishes the sign-in with the address the browser ended on. Rejects when it is not that address. */
export async function completeSignIn(redirectUrl: string) {
  const ctx = getCtx();
  if (!ctx) return;
  takeStatus(await ctx.rpc<TeamsStatus>(RPC.completeSignIn, { redirectUrl }));
  void loadChats();
}

export async function cancelSignIn() {
  const ctx = getCtx();
  if (!ctx) return;
  set({ signIn: null });
  takeStatus(await ctx.rpc<TeamsStatus>(RPC.cancelSignIn));
}

export async function signOut() {
  const ctx = getCtx();
  if (!ctx) return;
  takeStatus(await ctx.rpc<TeamsStatus>(RPC.signOut));
}

/**
 * Marks a chat read: the dot goes at once, and comes back (with a warning) when the daemon
 * half could not mark it.
 */
export async function markRead(chatId: string) {
  const ctx = getCtx();
  const before = useTeams.getState().chats.find((c) => c.id === chatId);
  if (!ctx || !before || (!before.unread && !before.unreadCount)) return;
  const patch = (fn: (c: ChatSummary) => ChatSummary) => set({ chats: useTeams.getState().chats.map((c) => (c.id === chatId ? fn(c) : c)) });
  patch((c) => ({ ...c, unread: false, unreadCount: 0 }));
  try {
    await ctx.rpc(RPC.markRead, { chatId });
  } catch (e) {
    patch((c) => ({ ...c, unread: before.unread, unreadCount: before.unreadCount }));
    ctx.toast(`Could not mark “${before.title}” read: ${message(e)}`, "warn");
  }
}

/** Makes a chat's last message unread again: the dot comes at once, and goes again (with a warning) on failure. */
export async function markUnread(chatId: string) {
  const ctx = getCtx();
  const before = useTeams.getState().chats.find((c) => c.id === chatId);
  if (!ctx || !before || before.unread) return;
  const patch = (fn: (c: ChatSummary) => ChatSummary) => set({ chats: useTeams.getState().chats.map((c) => (c.id === chatId ? fn(c) : c)) });
  patch((c) => ({ ...c, unread: true, unreadCount: Math.max(1, c.unreadCount ?? 0) }));
  try {
    await ctx.rpc(RPC.markUnread, { chatId });
  } catch (e) {
    patch((c) => ({ ...c, unread: before.unread, unreadCount: before.unreadCount }));
    ctx.toast(`Could not mark “${before.title}” unread: ${message(e)}`, "warn");
  }
}

/** Read → unread, unread → read. */
export function toggleRead(chatId: string) {
  const chat = useTeams.getState().chats.find((c) => c.id === chatId);
  if (chat) void (chat.unread ? markRead(chatId) : markUnread(chatId));
}

/** Tells the daemon half which chat a view (`viewerId`) has on screen, so it does not notify about it. */
export function reportViewing(viewerId: string, chatId: string | null, focused: boolean) {
  const params: ViewingParams = { viewerId, chatId, focused };
  void getCtx()?.rpc(RPC.viewing, params).catch(() => {});
}

/** How often a shown chat is reported again: within the daemon's poll interval (`pollSeconds`, at least 10). */
export function viewingEveryMs(): number {
  const s = Number(getCtx()?.settings.get("pollSeconds"));
  return (Math.max(10, Number.isFinite(s) ? s : 30) * 1000) / 2;
}

/** Chats with unread messages, newest activity first (the list's own order). */
export const unreadChats = (chats: ChatSummary[]) => chats.filter((c) => c.unread);

export const CHAT_VIEW = "chat";

/** Opens a chat in the main area: the preview tab, or a tab of its own with `own`. */
export function openChat(chatId: string, own = false) {
  const ctx = getCtx();
  if (!ctx) return;
  const chat = useTeams.getState().chats.find((c) => c.id === chatId);
  ctx.openView(CHAT_VIEW, { key: chatId, chatId, ...(chat ? { title: chat.title } : {}) }, own ? { preview: false } : undefined);
}
