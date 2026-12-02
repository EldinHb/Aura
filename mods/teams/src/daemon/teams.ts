// The teams mod's state: the sign-in (auth code + PKCE through a local listener, refresh token
// in the Keychain, access token in memory only), the chat list kept in sync by polling, and the
// actions the UI half and agents take (read, send, mark read).
//
// Secrets: the refresh token lives in the Keychain and in `refreshToken` below; the access token
// only in `access`. Neither goes into storage, RPC answers, events, notifications or logs.
import type { DaemonApi, InboxItem } from "@aura/mod-sdk/daemon";
import type {
  AgentSendApproval,
  ApprovedBy,
  AgentSend,
  AgentSending,
  AuthEvent,
  AuthState,
  ChatsSnapshot,
  ChatSummary,
  ErrorKind,
  MessagesChangedEvent,
  HostedContent,
  HostedContentParams,
  MessagesPage,
  InboxData,
  SendRequest,
  SendRequestOutcome,
  SendRequestResolved,
  SignInStart,
  TeamsMessage,
  TeamsStatus,
  TeamsUser,
} from "../shared/types";
import { EVENTS, MAX_HOSTED_CONTENT_BYTES, MAX_WATCHED_CHATS } from "../shared/types";
import { byActivity, toMessage, toSummary, unreadMessages, type GraphChat, type GraphMessage } from "./chats";
import type { AppConfig, ConfigResult } from "./env";
import { AuthError, Graph, GRAPH, GraphError, TokenClient, type Tokens } from "./graph";
import { textToHtml, truncate } from "./html";
import type { SecretStore } from "./keychain";
import { ListenerUnavailable, startListener, sweepAuthFolders, type ListenerOptions, type ListenerResult, type RunningListener } from "./listener";
import { authorizeUrl, newPkce, parseRedirectUrl, randomPort, type Pkce, type RandomUuid, type RedirectQuery } from "./pkce";
import { platformFor, type Platform } from "./platform";
import { hostedContentPath, ImageCache, ImageRefused, toHostedContent, validHostedIds } from "./media";

export const NOT_SIGNED_IN = "Teams is not signed in — ask the user to sign in in Aura's Teams tab.";
/** An agent's message stopped because the session it was asked under ended. */
export const ACCOUNT_CHANGED = "Teams was signed out or switched to another account after the message was asked for; it was not sent.";
const EXPIRED = "Your Teams sign-in has expired or was revoked. Sign in again in Aura's Teams tab.";

/** Chats read per sync: two pages of 50, newest activity first (unread ones are near the top). */
export const CHAT_PAGES = 2;
/** Refresh the access token this long before it expires. */
export const REFRESH_EARLY_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 10 * 60_000;
/** How long a started sign-in can still be finished (with a pasted URL). Entra codes last ~10 min. */
export const FLOW_TTL_MS = 15 * 60_000;
export const MAX_AGENT_SENDS = 1000;
/** Teams' limit is about 28 KB of HTML; leave room for escaping. */
export const MAX_TEXT = 20_000;
/** Hosted images fetched at the same time, at most (the others wait). */
export const MAX_IMAGE_FETCHES = 4;
/** A `viewing` report counts for this many poll intervals (the UI repeats it while it stays). */
export const VIEWING_TTL_POLLS = 2;
/** At most this many viewers are tracked (the oldest report goes first). */
export const MAX_VIEWERS = 50;
/** Edit baselines are kept for this many chats (the least recently read goes first). */
export const MAX_BASELINES = 50;

const KV_SNAPSHOT = "snapshot";
const KV_USER = "user";
const KV_MARKED_UNREAD = "markedUnread";

/**
 * A chat the user marked unread in Aura while its last message was their own. Graph's unread rule
 * here ignores the user's own last message (whether sending advances the sender's
 * viewpoint.lastMessageReadDateTime is not documented), so without this the mark would be undone
 * by the next read of the list. Dropped when the last message changes, when the chat's
 * viewpoint changes from the one seen after the mark (read elsewhere), or on markRead.
 */
interface UnreadMark {
  lastMessageId: string;
  /** `markSeq` when made: only reads that started after it can record `readAt`. */
  seq: number;
  /** The viewpoint seen by the first read after the mark; undefined until then. */
  readAt?: string | null;
}
const AGENT_SENDS = "agentSends";
/** Every agent send attempt, written before the message goes out (see agentSendAudited). */
const AGENT_AUDIT = "agentSendAudit";
/** How long an agent's message waits for the user's approval (setting agentSending "ask"). */
export const APPROVAL_MS = 15 * 60_000;
/**
 * How long `teams_send_message` itself waits for the answer before it returns "waiting": agent
 * clients give MCP tool calls their own timeouts (Codex about 60 s), so it must not block longer.
 */
export const TOOL_WAIT_MS = 40_000;
/** Answered requests are remembered (for teams_send_status) this long, at most MAX_FINISHED. */
export const FINISHED_TTL_MS = 60 * 60_000;
const MAX_FINISHED = 500;

/** What `sendStatus` says about a request. */
export type SendStatus =
  | { state: "pending"; request: SendRequest }
  | { state: "sent"; request: SendRequest; messageId: string; auditError: string | null }
  | { state: "rejected" | "expired" | "failed"; request: SendRequest; error: string };

interface AuditRecord {
  id: string;
  chatId: string;
  sessionId: string;
  text: string;
  at: string;
  approval: AgentSendApproval;
  /** For `approval: "remote"`: the paired computer that approved it. */
  approvedBy?: ApprovedBy;
  status: "pending" | "sent" | "failed";
  messageId?: string;
  error?: string;
}

/** What became of an agent's message. */
export type AgentSendResult =
  | { outcome: "sent"; message: TeamsMessage; auditError: string | null }
  | { outcome: Exclude<SendRequestOutcome, "sent">; error: string };

interface PendingRequest {
  req: SendRequest;
  gen: number;
  resolve: (r: AgentSendResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Thrown before a polling request while an earlier failure's back-off still runs: nothing was sent. */
export class BackingOff extends Error {
  constructor(public remainingMs: number) {
    super(`Teams is waiting ${Math.ceil(remainingMs / 1000)} s before asking Microsoft Graph again.`);
  }
}

export class TeamsError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new TeamsError("invalid", message);

interface Flow {
  pkce: Pkce;
  redirectUri: string;
  port: number;
  listener: RunningListener | null;
  expiresAt: number;
  completing: boolean;
  /** The listener is still starting: the flow is registered, but has no port yet. */
  starting: boolean;
}

interface StoredSnapshot extends ChatsSnapshot {
  userId: string | null;
}

export interface TeamsOptions {
  now?: () => number;
  uuid?: RandomUuid;
  /** The system's ways (default: from aura.mod.platform). */
  platform?: Platform;
  /** The secret store for a config (default: the platform's). */
  store?: (config: AppConfig) => SecretStore;
  listener?: ListenerOptions;
  /** Read the config (default: the platform's). */
  config?: () => Promise<ConfigResult>;
  /** Run the poll loop (default true). Tests drive `sync` themselves. */
  loop?: boolean;
  /** How long a send request waits for the user (default APPROVAL_MS). */
  approvalMs?: number;
  /** How long the send tool waits before it answers "waiting" (default TOOL_WAIT_MS). */
  toolWaitMs?: number;
}

/** What changes when a message is edited, deleted or otherwise modified. */
export function messageVersion(m: GraphMessage): string {
  return `${m.lastModifiedDateTime ?? ""}|${m.lastEditedDateTime ?? ""}|${m.deletedDateTime ?? ""}`;
}

export function validChatId(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw invalid("chatId is required");
  if (v.length > 512 || /[\s/?#]/.test(v)) throw invalid("chatId is not a Teams chat id");
  return v;
}

export class Teams {
  readonly now: () => number;
  private uuid: RandomUuid;
  private config: AppConfig | null = null;
  private configListeners = new Set<(configured: boolean) => void>();
  /** Told, synchronously, when an account's session ends (sign-out, expiry, another sign-in). */
  private sessionEndListeners = new Set<() => void>();
  private configError: string | null = null;
  private store: SecretStore | null = null;
  private platform: Platform | null = null;
  private tokens: TokenClient | null = null;
  readonly graph: Graph;

  private state: AuthState = "signedOut";
  private user: TeamsUser | null = null;
  private error: string | null = null;
  private errorKind: ErrorKind | null = null;
  /** The next automatic retry while polling backs off (rate limited, failing). */
  private retryAt: string | null = null;
  private snapshot: StoredSnapshot = { chats: [], lastSync: null, userId: null };

  private refreshToken: string | null = null;
  private access: { token: string; expiresAt: number } | null = null;
  private refreshing: { gen: number; p: Promise<string> } | null = null;
  /**
   * The auth generation: bumped synchronously by signOut, by an expired sign-in, and when a
   * finished sign-in takes in new tokens. Work that started under another generation (a refresh,
   * a code redemption, a poll) checks it after every wait and touches nothing — tokens, Keychain,
   * storage, inbox, notifications, events, state — once it changed.
   */
  private gen = 0;
  /** The clean-up of the last expired sign-in, while it runs. */
  private expiring: Promise<void> | null = null;
  /** Credential writes and deletions, one at a time in order (see `withCredentials`). */
  private credentials: Promise<unknown> = Promise.resolve();

  private flow: Flow | null = null;
  /** Bumped by every signIn, cancelSignIn and signOut: a starting sign-in checks it after each wait. */
  private signInSeq = 0;
  private syncing: Promise<ChatsSnapshot> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  /**
   * The shared retry deadline (epoch ms): polls, edit checks and the check on showing a chat ask
   * nothing of Graph before it. `backoffSeq` counts the back-offs, so a poll can tell whether one
   * was set by other work while it ran.
   */
  private backoffUntil = 0;
  private backoffSeq = 0;
  private stopped = false;
  /**
   * Whether a chat list has been read since start-up or the last sign-in. The read that sets it
   * announces nothing: only messages that arrive after it are notified.
   */
  private baselined = false;
  private marks: Record<string, UnreadMark> = {};
  private markSeq = 0;
  /** What each viewer (window or view) last reported showing (`viewing` RPC), by viewer id. */
  private viewers = new Map<string, { chatId: string | null; focused: boolean; at: number }>();
  /** Agents' messages waiting for the user, by request id. In memory: a restart drops them. */
  private requests = new Map<string, PendingRequest>();
  /** Approved requests whose message is being sent. */
  private sending = new Map<string, PendingRequest>();
  /** How answered requests ended, for teams_send_status. */
  private finished = new Map<string, { status: SendStatus; at: number }>();
  /**
   * Per chat, its newest messages as last read: id → version (see messageVersion). Kept for the
   * MAX_BASELINES chats read most recently, so a chat shown again is compared with what was read
   * of it before it was hidden.
   */
  private baselines = new Map<string, Map<string, string>>();
  /** Hosted images fetched for this account (cleared with it). */
  private images = new ImageCache();
  /** Image fetches under way, by cache key: the same image asked twice is fetched once. */
  private imageFetches = new Map<string, Promise<HostedContent>>();
  /** At most MAX_IMAGE_FETCHES at once; the others wait their turn here. */
  private imageSlots = 0;
  private imageQueue: Array<() => void> = [];
  /** The last edit check `viewing` started (tests wait for it). */
  editCheck: Promise<void> = Promise.resolve();
  private ready: Promise<void>;

  constructor(
    private aura: DaemonApi,
    private opts: TeamsOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.uuid = opts.uuid ?? (() => crypto.randomUUID());
    this.graph = new Graph(aura, (force) => this.accessToken(force));
    this.ready = this.init();
  }

  /** The auth generation now (it changes with every sign-out and every new sign-in). */
  authGeneration(): number {
    return this.gen;
  }

  /** A chat's title from the chat list, else its id. */
  chatTitle(chatId: string): string {
    return this.snapshot.chats.find((c) => c.id === chatId)?.title ?? chatId;
  }

  /** The chat's newest `n` messages (at most 200), oldest first, paging back as needed. */
  async recentMessages(chatId: string, n: number): Promise<TeamsMessage[]> {
    const want = Math.max(0, Math.min(200, Math.floor(n)));
    if (!want) return [];
    let page = await this.messages(chatId);
    let all = page.messages;
    for (let pages = 1; all.length < want && page.before && pages < 5; pages++) {
      page = await this.messages(chatId, page.before);
      all = [...page.messages, ...all];
    }
    return all.slice(-want);
  }

  /** Throws when the auth generation moved on from `g` (signed out or replaced meanwhile). */
  private check(g: number) {
    if (g !== this.gen) throw new TeamsError("signed_out", NOT_SIGNED_IN);
  }

  /** Runs `fn` after every earlier credential write or deletion finished. */
  private withCredentials<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.credentials.then(fn, fn);
    this.credentials = run.catch(() => {});
    return run;
  }

  /** Resolves once start-up (config, Keychain, first token) is done. */
  started(): Promise<void> {
    return this.ready;
  }

  // ---- status ----

  status(): TeamsStatus {
    return {
      state: this.state,
      signedIn: this.state === "signedIn",
      user: this.user,
      lastSync: this.snapshot.lastSync,
      error: this.error,
      errorKind: this.errorKind,
      retryAt: this.retryAt,
    };
  }

  private set(state: AuthState, error: string | null = null, errorKind: ErrorKind | null = null) {
    this.state = state;
    this.error = error;
    this.errorKind = error ? errorKind : null;
    this.retryAt = null;
    this.aura.emit(EVENTS.status, this.status());
  }

  private setError(error: string | null, kind: ErrorKind | null, retryAt: string | null = null) {
    if (this.error === error && this.errorKind === kind && this.retryAt === retryAt) return;
    this.error = error;
    this.errorKind = error ? kind : null;
    this.retryAt = error ? retryAt : null;
    this.aura.emit(EVENTS.status, this.status());
  }

  private authEvent(ok: boolean, error: string | null) {
    const ev: AuthEvent = { ok, error, status: this.status() };
    this.aura.emit(EVENTS.auth, ev);
  }

  // ---- start-up ----

  private storeName(): string {
    return this.platform?.storeName ?? "the Keychain";
  }

  /** Env vars present and valid on macOS or Windows: the mod can be used (signed in or not). */
  configured(): boolean {
    return this.config !== null;
  }

  /** `fn(configured)` whenever that changes. Returns a disposer. */
  onConfigured(fn: (configured: boolean) => void): () => void {
    this.configListeners.add(fn);
    return () => this.configListeners.delete(fn);
  }

  private setConfig(config: AppConfig | null, error: string | null) {
    const was = this.config !== null;
    this.config = config;
    this.configError = error;
    if (was !== (config !== null)) for (const fn of [...this.configListeners]) fn(config !== null);
  }

  private async loadConfig(): Promise<boolean> {
    const platform = this.opts.platform ?? platformFor(this.aura);
    if ("unsupported" in platform) {
      this.setConfig(null, platform.unsupported);
      return false;
    }
    this.platform = platform;
    const r = await (this.opts.config ?? (() => platform.readConfig()))();
    if (!r.ok) {
      this.setConfig(null, r.error);
      return false;
    }
    this.store = this.opts.store ? this.opts.store(r.config) : platform.secretStore(r.config);
    this.tokens = new TokenClient(this.aura, r.config, this.now);
    this.setConfig(r.config, null);
    return true;
  }

  private async init(): Promise<void> {
    await sweepAuthFolders(this.aura);
    const [snap, user] = await Promise.all([
      this.aura.storage.kv.get<StoredSnapshot>(KV_SNAPSHOT).catch(() => undefined),
      this.aura.storage.kv.get<TeamsUser>(KV_USER).catch(() => undefined),
    ]);
    if (snap && Array.isArray(snap.chats)) this.snapshot = { chats: snap.chats, lastSync: snap.lastSync ?? null, userId: snap.userId ?? null };
    if (user?.id) this.user = user;
    // Marks from before a restart: every read from now on started after them.
    const marks = await this.aura.storage.kv.get<Record<string, UnreadMark>>(KV_MARKED_UNREAD).catch(() => undefined);
    if (marks && typeof marks === "object") for (const [id, m] of Object.entries(marks)) this.marks[id] = { ...m, seq: 0 };
    if (!(await this.loadConfig())) {
      this.set("unconfigured", this.configError, "config");
      return;
    }
    let stored: string | null = null;
    try {
      stored = await this.store!.load();
    } catch (e) {
      this.set("signedOut", `Teams could not read its sign-in from ${this.storeName()} (${(e as Error).message}).`, "system");
      return;
    }
    if (!stored) {
      await this.forgetData();
      this.set("signedOut");
      return;
    }
    const g = this.gen;
    this.refreshToken = stored;
    this.set("connecting");
    try {
      await this.accessToken(true);
      await this.loadMe(g);
      this.check(g);
      this.set("signedIn");
    } catch (e) {
      if (g !== this.gen) return;
      if (e instanceof AuthError && e.kind === "auth") {
        await this.expire(e.message, g);
        return;
      }
      // Offline or Graph trouble: keep the sign-in and let polling retry.
      this.set("signedIn", (e as Error).message, "network");
    }
    await this.syncInbox();
    this.schedule(0);
  }

  // ---- tokens ----

  private async accessToken(force = false): Promise<string> {
    if (!force && this.access && this.access.expiresAt - REFRESH_EARLY_MS > this.now()) return this.access.token;
    if (!this.refreshing || this.refreshing.gen !== this.gen) {
      const entry = { gen: this.gen, p: Promise.resolve("") };
      entry.p = this.refreshAccess(entry.gen).finally(() => {
        if (this.refreshing === entry) this.refreshing = null;
      });
      this.refreshing = entry;
    }
    return this.refreshing.p;
  }

  private async refreshAccess(g: number): Promise<string> {
    if (!this.refreshToken || !this.tokens) throw new TeamsError("signed_out", NOT_SIGNED_IN);
    let tokens: Tokens;
    try {
      tokens = await this.tokens.refresh(this.refreshToken);
    } catch (e) {
      this.check(g);
      if (e instanceof AuthError && e.kind === "auth" && this.state === "signedIn") void this.expire(e.message, g);
      throw e;
    }
    // Signed out (or replaced) while Entra answered: the new tokens are dropped unseen.
    this.check(g);
    await this.keep(tokens, g);
    return tokens.accessToken;
  }

  /** Takes in new tokens: the access token in memory, a rotated refresh token in the Keychain too. */
  private async keep(tokens: Tokens, g: number) {
    this.check(g);
    this.access = { token: tokens.accessToken, expiresAt: tokens.expiresAt };
    if (tokens.refreshToken && tokens.refreshToken !== this.refreshToken) {
      this.refreshToken = tokens.refreshToken;
      const token = tokens.refreshToken;
      try {
        // In line with deletions: a sign-out that started meanwhile wins, and its clear() runs after.
        await this.withCredentials(async () => {
          this.check(g);
          await this.store!.save(token);
        });
      } catch (e) {
        this.check(g);
        this.setError(
          `Signed in, but the sign-in could not be kept in ${this.storeName()} (${(e as Error).message}); you will have to sign in again after Aura restarts.`,
          "system",
        );
      }
    }
  }

  private async loadMe(g: number) {
    const me = await this.graph.get<{ id: string; displayName?: string; mail?: string | null; userPrincipalName?: string | null }>(
      "/me?$select=id,displayName,mail,userPrincipalName",
    );
    this.check(g);
    this.user = { id: me.id, displayName: me.displayName || me.userPrincipalName || "You", mail: me.mail || me.userPrincipalName || null };
    await this.aura.storage.kv.set(KV_USER, this.user);
    if (this.snapshot.userId && this.snapshot.userId !== me.id) await this.saveSnapshot({ chats: [], lastSync: null, userId: me.id });
  }

  /** Drops the session's secrets and stops its work: the start of every sign-out. Synchronous. */
  private endSession(): number {
    this.gen++;
    this.stopPolling();
    this.refreshToken = null;
    this.access = null;
    this.refreshing = null;
    this.baselines.clear();
    this.images.clear();
    this.backoffUntil = 0;
    this.failAllRequests("expired", "Teams was signed out before the user answered.");
    for (const fn of [...this.sessionEndListeners]) {
      try {
        fn();
      } catch (e) {
        console.warn("teams: a session-end listener failed", (e as Error).message);
      }
    }
    return this.gen;
  }

  /** `fn` runs whenever an account's session ends. Returns a disposer. */
  onSessionEnd(fn: () => void): () => void {
    this.sessionEndListeners.add(fn);
    return () => this.sessionEndListeners.delete(fn);
  }

  /** Removes the stored sign-in, after any write in progress. Throws when it is still there. */
  private clearCredentials(): Promise<void> {
    return this.withCredentials(async () => {
      await this.store?.clear();
    });
  }

  /** The sign-in is gone (invalid_grant and the like): signed out, with why. */
  private expire(reason: string, g: number): Promise<void> {
    if (g !== this.gen) return this.expiring ?? Promise.resolve();
    const mine = this.endSession();
    // Signed out at once; the clean-up follows.
    this.set("signedOut", `${EXPIRED} (${reason})`, "auth");
    this.expiring = (async () => {
      await this.clearCredentials().catch((e) => console.warn("teams: could not remove the expired sign-in", (e as Error).message));
      if (mine !== this.gen) return;
      await this.forgetData();
      if (mine !== this.gen) return;
      this.authEvent(false, this.error);
    })();
    return this.expiring;
  }

  /** Drops what was cached about the account: the chat list, the user, the inbox items. */
  private async forgetData() {
    this.user = null;
    await this.aura.storage.kv.delete(KV_USER).catch(() => {});
    await this.saveMarks({});
    if (this.snapshot.chats.length || this.snapshot.lastSync) {
      await this.saveSnapshot({ chats: [], lastSync: null, userId: null });
      this.aura.emit(EVENTS.chats, this.chatsSnapshot());
    }
    await this.aura.inbox.set([]).catch(() => {});
  }

  // ---- sign-in ----

  private async requireConfig(): Promise<AppConfig> {
    await this.ready;
    if (!this.config && this.state === "unconfigured" && (await this.loadConfig())) this.set("signedOut");
    if (!this.config) throw new TeamsError("unconfigured", this.configError ?? "Teams is not configured.");
    return this.config;
  }

  /** Throws when the sign-in that took `seq` was cancelled or replaced meanwhile. */
  private checkSignIn(seq: number) {
    if (seq !== this.signInSeq) throw invalid("The sign-in was cancelled.");
  }

  async signIn(): Promise<SignInStart> {
    // Taken before any wait: a sign-out, a cancel or a newer sign-in from here on ends this one.
    const seq = ++this.signInSeq;
    const config = await this.requireConfig();
    this.checkSignIn(seq);
    await this.dropFlow();
    this.checkSignIn(seq);
    const pkce = newPkce(this.uuid);
    // Registered before the listener starts: a sign-out, a cancel or a newer sign-in meanwhile
    // replaces it, and this start then stops its listener at once.
    const flow: Flow = { pkce, redirectUri: "", port: 0, listener: null, expiresAt: this.now() + FLOW_TTL_MS, completing: false, starting: true };
    this.flow = flow;
    let listener: RunningListener | null = null;
    try {
      listener = await startListener(this.aura, pkce.state, {
        uuid: this.uuid,
        runners: this.platform?.listeners(),
        separator: this.platform?.separator,
        ...this.opts.listener,
      });
    } catch (e) {
      if (!(e instanceof ListenerUnavailable)) {
        if (this.flow === flow) this.flow = null;
        throw e;
      }
      console.warn(`teams: ${e.message}; the sign-in needs the pasted address`);
    }
    if (this.flow !== flow || seq !== this.signInSeq) {
      if (this.flow === flow) this.flow = null;
      await listener?.cancel();
      throw invalid("The sign-in was cancelled before it started.");
    }
    const port = listener?.port ?? randomPort(this.uuid);
    const redirectUri = `http://localhost:${port}`;
    Object.assign(flow, { port, redirectUri, listener, starting: false });
    if (listener) void listener.done.then((r) => this.onListener(flow, r));
    if (this.state !== "signedIn") this.set("signingIn");
    return { authUrl: authorizeUrl({ tenantId: config.tenantId, clientId: config.clientId, redirectUri, pkce }), redirectUri, listening: !!listener };
  }

  private async onListener(flow: Flow, r: ListenerResult) {
    if (this.flow !== flow || flow.completing) return;
    if (r.ok) {
      await this.complete(flow, r.query).catch(() => {});
      return;
    }
    if (r.error === "cancelled") return;
    if (r.error === "timeout") {
      this.flow = null;
      if (this.state === "signingIn") this.set("signedOut", "The sign-in timed out. Start it again.", "auth");
      this.authEvent(false, "The sign-in timed out. Start it again.");
      return;
    }
    // The helper died: the user can still paste the address the browser ends up on.
    flow.listener = null;
    this.setError(`Aura stopped listening for the browser (${r.error}). After signing in, paste the address from the browser's address bar.`, "system");
  }

  async completeSignIn(redirectUrl: unknown): Promise<TeamsStatus> {
    await this.requireConfig();
    const flow = this.flow;
    if (!flow || flow.expiresAt < this.now()) {
      this.flow = null;
      throw invalid("No sign-in is waiting to be finished. Start the sign-in again.");
    }
    if (flow.starting) throw invalid("The sign-in is still starting. Wait for the browser to open, then try again.");
    if (typeof redirectUrl !== "string") throw invalid("redirectUrl is required");
    const q = parseRedirectUrl(redirectUrl, flow.port);
    await this.complete(flow, q);
    return this.status();
  }

  async cancelSignIn(): Promise<TeamsStatus> {
    this.signInSeq++;
    await this.ready;
    await this.dropFlow();
    if (this.state === "signingIn") this.set("signedOut");
    return this.status();
  }

  private async dropFlow() {
    const flow = this.flow;
    this.flow = null;
    await flow?.listener?.cancel();
  }

  private async complete(flow: Flow, q: RedirectQuery): Promise<void> {
    if (this.flow !== flow) throw invalid("That sign-in was replaced by a newer one. Use the newest sign-in.");
    if (flow.completing) throw invalid("The sign-in is already being finished.");
    if (q.state !== flow.pkce.state) throw invalid("That address belongs to another sign-in attempt (its state does not match). Start the sign-in again.");
    flow.completing = true;
    this.flow = null;
    const g0 = this.gen;
    await flow.listener?.cancel();
    const fail = (message: string, kind: ErrorKind) => {
      if (this.state !== "signedIn") this.set("signedOut", message, kind);
      this.authEvent(false, message);
      return new TeamsError("sign_in_failed", message);
    };
    if (q.error || !q.code) throw fail(`Sign-in did not finish: ${q.error_description?.split(/\r?\n/)[0] || q.error || "no code"}`, "auth");
    let tokens: Tokens;
    try {
      tokens = await this.tokens!.redeem(q.code, flow.redirectUri, flow.pkce.verifier);
    } catch (e) {
      throw fail(`Sign-in failed: ${(e as Error).message}`, e instanceof AuthError && e.kind === "network" ? "network" : "auth");
    }
    // Signed out while Entra answered: the tokens are dropped unseen.
    if (g0 !== this.gen) throw new TeamsError("signed_out", "Teams was signed out while the sign-in was being finished.");
    if (!tokens.refreshToken) throw fail("Sign-in failed: Microsoft returned no refresh token (offline_access was not granted).", "auth");
    // A new session: whatever the previous one still had under way is now stale.
    const g = this.endSession();
    this.baselined = false;
    await this.keep(tokens, g);
    const keepError = this.errorKind === "system" ? this.error : null;
    try {
      await this.loadMe(g);
    } catch (e) {
      if (g !== this.gen) throw new TeamsError("signed_out", "Teams was signed out while the sign-in was being finished.");
      this.endSession();
      await this.clearCredentials().catch(() => {});
      throw fail(`Signed in, but Microsoft Graph could not be read: ${(e as Error).message}`, "network");
    }
    this.check(g);
    this.failures = 0;
    this.set("signedIn", keepError, keepError ? "system" : null);
    this.authEvent(true, null);
    this.schedule(0);
  }

  async signOut(): Promise<TeamsStatus> {
    // Synchronously, before any wait: everything under way from here on is stale, a sign-in
    // that is starting included.
    this.signInSeq++;
    const mine = this.endSession();
    const flow = this.flow;
    this.flow = null;
    await this.ready;
    await flow?.listener?.cancel();
    let error: string | null = null;
    try {
      await this.clearCredentials();
    } catch (e) {
      error = `Signed out, but the saved sign-in could not be removed (${(e as Error).message}).`;
    }
    await this.forgetData();
    if (mine !== this.gen) return this.status();
    if (this.config) this.set("signedOut", error, error ? "system" : null);
    else this.set("unconfigured", this.configError, "config");
    this.authEvent(false, null);
    return this.status();
  }

  // ---- reads and writes ----

  /** Throws the message agents and the UI show when Teams cannot be used now. */
  async requireSignedIn(): Promise<TeamsUser> {
    await this.ready;
    if (this.state === "unconfigured") throw new TeamsError("unconfigured", this.configError ?? "Teams is not configured.");
    if (this.state !== "signedIn" || !this.refreshToken) throw new TeamsError("signed_out", NOT_SIGNED_IN);
    if (!this.user) await this.loadMe(this.gen);
    return this.user!;
  }

  chatsSnapshot(): ChatsSnapshot {
    return { chats: this.snapshot.chats, lastSync: this.snapshot.lastSync };
  }

  async chats(refresh = false): Promise<ChatsSnapshot> {
    await this.ready;
    if (refresh && this.state === "signedIn") return this.sync();
    return this.chatsSnapshot();
  }

  private async agentSendsOf(chatId: string): Promise<AgentSend[]> {
    const all = await this.aura.storage.collection<AgentSend>(AGENT_SENDS).all();
    return all.map(([, v]) => v).filter((s) => s.chatId === chatId).sort((a, b) => a.at.localeCompare(b.at));
  }

  async agentSends(chatId: unknown): Promise<AgentSend[]> {
    return this.agentSendsOf(validChatId(chatId));
  }

  async messages(chatIdRaw: unknown, before?: unknown): Promise<MessagesPage> {
    const chatId = validChatId(chatIdRaw);
    const me = await this.requireSignedIn();
    let path = `/me/chats/${encodeURIComponent(chatId)}/messages?$top=50&$orderby=createdDateTime desc`;
    if (before !== undefined && before !== null) {
      if (typeof before !== "string" || !before.startsWith(`${GRAPH}/`)) throw invalid("before is not a cursor from an earlier page");
      path = before;
    }
    const g = this.gen;
    const page = await this.graph.get<{ value?: GraphMessage[]; "@odata.nextLink"?: string }>(path, () => this.check(g));
    this.check(g);
    const sends = new Map((await this.agentSendsOf(chatId)).map((s) => [s.messageId, s]));
    // Signed out (or another account) while the labels were read: nothing of this one goes out.
    this.check(g);
    // A chat's newest page, whoever reads it (the UI, an agent): what changed since the chat was
    // last read goes out first, then this read becomes what later reads compare with.
    if (path.startsWith("/")) this.advanceBaseline(chatId, page?.value ?? [], me.id, sends);
    const messages = (page?.value ?? [])
      .map((m) => toMessage(m, chatId, me.id, sends.get(m.id) ?? null))
      .filter((m): m is TeamsMessage => m !== null)
      .sort((a, b) => a.at.localeCompare(b.at));
    return { chatId, messages, before: page?.["@odata.nextLink"] ?? null };
  }

  /**
   * Sends as the signed-in user. `html` is sent as is; `text` is escaped. With `gen`, only while
   * that auth generation lasts: a sign-out or another account meanwhile stops it before the
   * request goes out (also on Graph's 401 retry).
   */
  async send(chatIdRaw: unknown, text: unknown, html?: unknown, gen?: number): Promise<TeamsMessage> {
    const g0 = gen ?? this.gen;
    const chatId = validChatId(chatIdRaw);
    let content: string;
    if (typeof html === "string" && html.trim()) content = html;
    else if (typeof text === "string" && text.trim()) content = textToHtml(text.trim());
    else throw invalid("text is required (the message to send)");
    if (content.length > MAX_TEXT) throw invalid(`the message is too long (at most ${MAX_TEXT} characters)`);
    this.check(g0);
    const me = await this.requireSignedIn();
    this.check(g0);
    const g = g0;
    const sent = await this.graph.post<GraphMessage>(`/chats/${encodeURIComponent(chatId)}/messages`, { body: { contentType: "html", content } }, () => this.check(g));
    const message = toMessage(sent, chatId, me.id) ?? {
      id: sent?.id ?? "",
      chatId,
      kind: "message",
      from: { id: me.id, name: me.displayName, kind: "user" },
      mine: true,
      at: new Date(this.now()).toISOString(),
      editedAt: null,
      deleted: false,
      body: { contentType: "html", content },
      text: typeof text === "string" ? text : "",
      attachments: [],
      images: [],
      mentions: [],
      importance: "normal",
      agentSend: null,
    };
    // Sent; but after a sign-out nothing local is updated.
    if (g !== this.gen) return message;
    await this.updateChat(chatId, (c) => ({
      ...c,
      unread: false,
      unreadCount: 0,
      lastMessage: { id: message.id, from: me.displayName, fromId: me.id, text: truncate(message.text, 200), at: message.at, system: false },
    }));
    return message;
  }

  /** Records a message an agent sent, for the UI's label. */
  async recordAgentSend(send: AgentSend): Promise<void> {
    const col = this.aura.storage.collection<AgentSend>(AGENT_SENDS);
    await col.put(`${send.chatId}/${send.messageId}`, send);
    this.aura.emit(EVENTS.agentSent, send);
    const all = await col.all();
    if (all.length > MAX_AGENT_SENDS) {
      const old = all.sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(0, all.length - MAX_AGENT_SENDS);
      for (const [key] of old) await col.delete(key);
    }
  }

  // ---- agents' messages ----

  /** Setting `agentSending`; an old `agentsMaySend: false` still means "off". */
  agentSending(): AgentSending {
    if (this.aura.settings.get("agentsMaySend") === false) return "off";
    const v = this.aura.settings.get("agentSending");
    return v === "allow" || v === "off" ? v : "ask";
  }

  /** How long the send tool waits for an answer before it says "waiting". */
  toolWaitMs(): number {
    return this.opts.toolWaitMs ?? TOOL_WAIT_MS;
  }

  /**
   * An agent's message: sent at once ("allow": `request` null) or held for the user's approval
   * ("ask": `request` set, `outcome` resolves when it is answered or expires). The caller refuses
   * "off" first.
   */
  async requestAgentSend(sessionId: string, chatIdRaw: unknown, text: string): Promise<{ request: SendRequest | null; outcome: Promise<AgentSendResult> }> {
    const chatId = validChatId(chatIdRaw);
    await this.requireSignedIn();
    if (this.agentSending() === "allow") return { request: null, outcome: this.agentSendAudited(sessionId, chatId, text, "setting", this.gen) };
    const at = this.now();
    const ms = this.opts.approvalMs ?? APPROVAL_MS;
    const req: SendRequest = {
      id: this.uuid(),
      chatId,
      chatTitle: this.snapshot.chats.find((c) => c.id === chatId)?.title ?? chatId,
      text,
      sessionId,
      at: new Date(at).toISOString(),
      expiresAt: new Date(at + ms).toISOString(),
    };
    const result = new Promise<AgentSendResult>((resolve) => {
      const timer = setTimeout(() => this.finishRequest(req.id, { outcome: "expired", error: `The user did not answer within ${Math.round(ms / 60_000)} minutes.` }), ms);
      this.requests.set(req.id, { req, gen: this.gen, resolve, timer });
    });
    this.aura.emit(EVENTS.sendRequest, req);
    this.aura.notify({ title: `Agent session ${req.sessionId.slice(0, 8)} wants to send to ${req.chatTitle}`, body: truncate(text, 180), target: chatId });
    await this.syncInbox();
    return { request: req, outcome: result };
  }

  /**
   * Where a request of `sessionId` stands. Only the session that made it may ask: another
   * session's id answers as unknown.
   */
  sendStatus(sessionId: string, requestId: unknown): SendStatus {
    const id = typeof requestId === "string" ? requestId : "";
    const p = this.requests.get(id) ?? this.sending.get(id);
    if (p && p.req.sessionId === sessionId) return { state: "pending", request: p.req };
    const f = this.finished.get(id);
    if (f && f.status.request.sessionId === sessionId) return f.status;
    throw invalid("No send request with that id from this session (Aura forgets them an hour after they end, and when it restarts).");
  }

  private remember(status: SendStatus) {
    const now = this.now();
    this.finished.set(status.request.id, { status, at: now });
    for (const [id, f] of this.finished) {
      if (now - f.at > FINISHED_TTL_MS || this.finished.size > MAX_FINISHED) this.finished.delete(id);
    }
  }

  /** Takes a request off the list (so no second answer finds it) and stops its timer. */
  private takeRequest(id: unknown): PendingRequest | null {
    const p = typeof id === "string" ? this.requests.get(id) : undefined;
    if (!p) return null;
    this.requests.delete(p.req.id);
    clearTimeout(p.timer);
    return p;
  }

  private finishRequest(id: string, r: AgentSendResult): boolean {
    const p = this.takeRequest(id);
    if (!p) return false;
    this.settle(p, r);
    return true;
  }

  /** Tells the agent and the UI how a request ended. */
  private settle(p: PendingRequest, r: AgentSendResult) {
    const id = p.req.id;
    this.sending.delete(id);
    this.remember(
      r.outcome === "sent"
        ? { state: "sent", request: p.req, messageId: r.message.id, auditError: r.auditError }
        : { state: r.outcome, request: p.req, error: r.error },
    );
    p.resolve(r);
    const ev: SendRequestResolved = { id, outcome: r.outcome };
    if (r.outcome === "sent") ev.messageId = r.message.id;
    else if (r.outcome !== "rejected") ev.error = r.error;
    this.aura.emit(EVENTS.sendRequestResolved, ev);
    void this.syncInbox();
  }

  private failAllRequests(outcome: "expired" | "failed", error: string) {
    for (const id of [...this.requests.keys()]) this.finishRequest(id, { outcome, error });
  }

  pendingSends(): SendRequest[] {
    return [...this.requests.values()].map((p) => p.req).sort((a, b) => a.at.localeCompare(b.at));
  }

  /**
   * The user approves: exactly the stored text goes to the stored chat. `by`: the paired computer
   * the user approved it on (recorded as `approval: "remote"`); null on this computer.
   */
  async approveSend(idRaw: unknown, by: ApprovedBy | null = null): Promise<TeamsMessage> {
    // Off the list at once: a second approve, a reject or the timer finds nothing.
    const p = this.takeRequest(idRaw);
    if (!p) throw invalid("No agent message is waiting with that id: it was answered, it expired, or Aura restarted.");
    // Still "pending" for teams_send_status while it is being sent.
    this.sending.set(p.req.id, p);
    const done = (r: AgentSendResult) => this.settle(p, r);
    if (p.gen !== this.gen) {
      done({ outcome: "expired", error: "Teams was signed out before the user answered." });
      throw new TeamsError("signed_out", NOT_SIGNED_IN);
    }
    let r: AgentSendResult;
    try {
      // Only for the account it was asked under (p.gen): checked again before it goes out.
      r = await this.agentSendAudited(p.req.sessionId, p.req.chatId, p.req.text, by ? "remote" : "user", p.gen, by);
    } catch (e) {
      done({ outcome: "failed", error: (e as Error).message });
      throw e;
    }
    done(r);
    return (r as Extract<AgentSendResult, { outcome: "sent" }>).message;
  }

  rejectSend(idRaw: unknown): boolean {
    const p = this.takeRequest(idRaw);
    if (!p) throw invalid("No agent message is waiting with that id: it was answered, it expired, or Aura restarted.");
    this.settle(p, { outcome: "rejected", error: "The user declined to send it." });
    return true;
  }

  /**
   * Sends an agent's message with an audit trail: a pending record is stored before anything goes
   * out (no record, no send), then marked sent or failed. A send that went out but whose record
   * could not be finished is still "sent", with `auditError`, so the agent does not send it twice.
   */
  async agentSendAudited(
    sessionId: string,
    chatId: string,
    text: string,
    approval: AgentSendApproval,
    gen: number,
    approvedBy: ApprovedBy | null = null,
  ): Promise<AgentSendResult> {
    const audit = this.aura.storage.collection<AuditRecord>(AGENT_AUDIT);
    const by = approvedBy ? { approvedBy: { deviceId: approvedBy.deviceId, deviceName: approvedBy.deviceName } } : {};
    const rec: AuditRecord = { id: this.uuid(), chatId, sessionId, text, at: new Date(this.now()).toISOString(), approval, ...by, status: "pending" };
    try {
      await audit.put(rec.id, rec);
    } catch (e) {
      throw new TeamsError("audit_failed", `Not sent: Aura could not record the message in its audit log (${(e as Error).message}).`);
    }
    let message: TeamsMessage;
    try {
      // The audit write took a while: the account may have changed meanwhile.
      if (gen !== this.gen) throw new TeamsError("signed_out", ACCOUNT_CHANGED);
      message = await this.send(chatId, text, undefined, gen);
    } catch (err) {
      const e = gen !== this.gen ? new TeamsError("signed_out", ACCOUNT_CHANGED) : err;
      await audit.put(rec.id, { ...rec, status: "failed", error: (e as Error).message }).catch(() => {});
      throw e;
    }
    let auditError: string | null = null;
    try {
      await audit.put(rec.id, { ...rec, status: "sent", messageId: message.id });
      await this.recordAgentSend({ messageId: message.id, chatId, sessionId, text, at: message.at || rec.at, approval, ...by });
    } catch (e) {
      auditError = (e as Error).message;
    }
    void this.pruneAudit();
    return { outcome: "sent", message, auditError };
  }

  private async pruneAudit() {
    try {
      const col = this.aura.storage.collection<AuditRecord>(AGENT_AUDIT);
      const all = await col.all();
      if (all.length <= MAX_AGENT_SENDS) return;
      const old = all.sort((a, b) => a[1].at.localeCompare(b[1].at)).slice(0, all.length - MAX_AGENT_SENDS);
      for (const [key] of old) await col.delete(key);
    } catch {
      // best effort
    }
  }

  /**
   * A Teams-hosted image's bytes (`hostedContent` RPC), for the signed-in user: ids checked
   * strictly, answered from the cache when it can be, else fetched under the auth generation and
   * the shared retry deadline; only PNG, JPEG, GIF or WebP (by their bytes) up to 5 MB.
   */
  async hostedContent(params: unknown): Promise<HostedContent> {
    let ids: HostedContentParams;
    try {
      ids = validHostedIds(params);
    } catch (e) {
      throw invalid((e as Error).message);
    }
    await this.requireSignedIn();
    const key = ImageCache.key(ids);
    const hit = this.images.get(key);
    if (hit) return hit;
    // Shared only within this account's session: a fetch of the one before never answers this one.
    const fetchKey = `${this.gen}\n${key}`;
    const running = this.imageFetches.get(fetchKey);
    if (running) return running;
    const fetch = this.withImageSlot(() => this.fetchHostedContent(ids, key)).finally(() => this.imageFetches.delete(fetchKey));
    this.imageFetches.set(fetchKey, fetch);
    return fetch;
  }

  /** Runs `fn` once fewer than MAX_IMAGE_FETCHES image fetches are under way. */
  private async withImageSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.imageSlots >= MAX_IMAGE_FETCHES) await new Promise<void>((resolve) => this.imageQueue.push(resolve));
    else this.imageSlots++;
    try {
      return await fn();
    } finally {
      // Hand the slot straight to the next one waiting, or give it back.
      const next = this.imageQueue.shift();
      if (next) next();
      else this.imageSlots--;
    }
  }

  private async fetchHostedContent(ids: HostedContentParams, key: string): Promise<HostedContent> {
    const g = this.gen;
    this.check(g);
    let got: { base64: string | undefined };
    try {
      got = await this.graph.bytes(
        hostedContentPath(ids),
        () => {
          this.check(g);
          this.checkBackoff();
        },
        MAX_HOSTED_CONTENT_BYTES,
      );
    } catch (e) {
      if (e instanceof BackingOff) throw new TeamsError("rateLimited", e.message);
      this.check(g);
      // aurad stopped reading at 5 MB.
      if (e instanceof GraphError && e.code === "too_large") {
        throw new TeamsError("unsupported_media", `The image is larger than ${MAX_HOSTED_CONTENT_BYTES / (1024 * 1024)} MB.`);
      }
      if (e instanceof GraphError && e.status === 429) {
        this.backOff(e);
        throw new TeamsError("rateLimited", `Microsoft Graph asked Teams to slow down; the image can be loaded in ${Math.ceil(this.backoffLeft() / 1000)} s.`);
      }
      if (e instanceof GraphError && e.status === 404) throw new TeamsError("not_found", "That image is no longer in Teams.");
      throw e;
    }
    this.check(g);
    if (got.base64 === undefined) {
      throw new TeamsError("unsupported", "Showing Teams images needs a newer Aura (its mods cannot fetch images yet). Update Aura.");
    }
    let image: HostedContent;
    try {
      image = toHostedContent(got.base64);
    } catch (e) {
      throw new TeamsError(e instanceof ImageRefused ? e.code : "failed", (e as Error).message);
    }
    this.images.set(key, image);
    return image;
  }

  async markRead(chatIdRaw: unknown): Promise<boolean> {
    const chatId = validChatId(chatIdRaw);
    const me = await this.requireSignedIn();
    const g = this.gen;
    await this.graph.post(`/chats/${encodeURIComponent(chatId)}/markChatReadForUser`, { user: { id: me.id, tenantId: this.config!.tenantId } });
    this.check(g);
    if (this.marks[chatId]) {
      const { [chatId]: _dropped, ...rest } = this.marks;
      await this.saveMarks(rest);
    }
    await this.updateChat(chatId, (c) => ({ ...c, unread: false, unreadCount: 0 }));
    return true;
  }

  /** Marks the chat's last message unread for the user (Graph's default without a read time). */
  async markUnread(chatIdRaw: unknown): Promise<boolean> {
    const chatId = validChatId(chatIdRaw);
    const me = await this.requireSignedIn();
    const g = this.gen;
    await this.graph.post(`/chats/${encodeURIComponent(chatId)}/markChatUnreadForUser`, { user: { id: me.id, tenantId: this.config!.tenantId } });
    this.check(g);
    const last = this.snapshot.chats.find((c) => c.id === chatId)?.lastMessage;
    const own = !!last && last.fromId === me.id;
    if (own) await this.saveMarks({ ...this.marks, [chatId]: { lastMessageId: last!.id, seq: ++this.markSeq } });
    // Own messages never count in unreadCount: unknown (null) when the last one is the user's.
    await this.updateChat(chatId, (c) => ({ ...c, unread: true, unreadCount: own ? null : Math.max(1, c.unreadCount ?? 0) }));
    return true;
  }

  private async saveMarks(marks: Record<string, UnreadMark>) {
    this.marks = marks;
    await this.aura.storage.kv.set(KV_MARKED_UNREAD, marks).catch((e) => console.warn("teams: could not keep the unread marks", e?.message));
  }

  /**
   * Applies a local unread mark to a chat just read from Graph: keeps it unread while the mark
   * holds, and says whether the mark changed (to be saved).
   */
  private applyMark(c: ChatSummary, viewpointRead: string | null, startSeq: number, marks: Record<string, UnreadMark>): boolean {
    const m = marks[c.id];
    if (!m) return false;
    if (c.lastMessage?.id !== m.lastMessageId) {
      delete marks[c.id];
      return true;
    }
    let changed = false;
    if (startSeq >= m.seq) {
      if (m.readAt === undefined) {
        m.readAt = viewpointRead;
        changed = true;
      } else if (m.readAt !== viewpointRead) {
        delete marks[c.id];
        return true;
      }
    }
    c.unread = true;
    c.unreadCount = null;
    return changed;
  }

  private async updateChat(chatId: string, fn: (c: ChatSummary) => ChatSummary) {
    const i = this.snapshot.chats.findIndex((c) => c.id === chatId);
    if (i < 0) return;
    const chats = [...this.snapshot.chats];
    chats[i] = fn(chats[i]);
    chats.sort(byActivity);
    await this.saveSnapshot({ ...this.snapshot, chats });
    this.aura.emit(EVENTS.chats, this.chatsSnapshot());
    await this.syncInbox();
  }

  private async saveSnapshot(s: StoredSnapshot) {
    this.snapshot = s;
    await this.aura.storage.kv.set(KV_SNAPSHOT, s).catch((e) => console.warn("teams: could not cache the chat list", e?.message));
  }

  // ---- sync ----

  /** Reads the chat list now (one at a time), notifies about new messages, updates the inbox. */
  sync(): Promise<ChatsSnapshot> {
    if (!this.syncing) {
      this.syncing = this.syncOnce().finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  private async syncOnce(): Promise<ChatsSnapshot> {
    const g = this.gen;
    const me = await this.requireSignedIn();
    this.check(g);
    const startSeq = this.markSeq;
    const guard = () => {
      this.check(g);
      this.checkBackoff();
    };
    const raw = await this.graph.list<GraphChat>(
      "/me/chats?$expand=members,lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc&$top=50",
      CHAT_PAGES,
      guard,
    );
    this.check(g);
    const prev = new Map(this.snapshot.chats.map((c) => [c.id, c]));
    // The first read since start-up or sign-in is the baseline: a cached list from before a
    // restart is not, or messages that came while aurad was down would all be announced.
    const firstSync = !this.baselined;
    const chats: ChatSummary[] = [];
    const fresh: Array<{ chat: ChatSummary; readAt: string | null }> = [];
    const marks: Record<string, UnreadMark> = structuredClone(this.marks);
    let marksChanged = false;
    for (const g of raw) {
      if (g.viewpoint?.isHidden) continue;
      const c = toSummary(g, me.id);
      if (this.applyMark(c, g.viewpoint?.lastMessageReadDateTime ?? null, startSeq, marks)) marksChanged = true;
      const before = prev.get(c.id);
      const changed = before?.lastMessage?.id !== c.lastMessage?.id;
      if (c.unread && !changed && before?.unreadCount != null) c.unreadCount = before.unreadCount;
      if (c.unread && changed && !firstSync) fresh.push({ chat: c, readAt: g.viewpoint?.lastMessageReadDateTime ?? null });
      chats.push(c);
    }
    chats.sort(byActivity);
    for (const { chat, readAt } of fresh) {
      try {
        const page = await this.graph.get<{ value?: GraphMessage[] }>(
          `/me/chats/${encodeURIComponent(chat.id)}/messages?$top=50&$orderby=createdDateTime desc`,
          guard,
        );
        this.check(g);
        const all = (page?.value ?? [])
          .map((m) => toMessage(m, chat.id, me.id))
          .filter((m): m is TeamsMessage => m !== null)
          .sort((a, b) => a.at.localeCompare(b.at));
        const unread = unreadMessages(all, readAt);
        chat.unreadCount = unread.length;
        const seen = prev.get(chat.id)?.lastMessage?.at;
        const arrived = seen ? unread.filter((m) => m.at > seen) : unread;
        this.announce(chat, arrived.length ? arrived : unread.slice(-1));
      } catch (e) {
        this.check(g);
        if (e instanceof BackingOff || (e instanceof GraphError && e.status === 429)) throw e;
        // The chat list is still good: announce from its preview.
        this.announce(chat, []);
      }
    }
    this.check(g);
    if (marksChanged) {
      // Marks changed while this read was under way win: one made since is kept as it is now, one
      // removed since (markRead) stays removed.
      const merged: Record<string, UnreadMark> = {};
      for (const [id, m] of Object.entries(marks)) if (this.marks[id]) merged[id] = this.marks[id].seq > startSeq ? this.marks[id] : m;
      for (const [id, m] of Object.entries(this.marks)) if (m.seq > startSeq) merged[id] = m;
      await this.saveMarks(merged);
    }
    this.check(g);
    await this.saveSnapshot({ chats, lastSync: new Date(this.now()).toISOString(), userId: me.id });
    this.check(g);
    this.baselined = true;
    this.aura.emit(EVENTS.chats, this.chatsSnapshot());
    this.aura.emit(EVENTS.status, this.status());
    await this.syncInbox();
    return this.chatsSnapshot();
  }

  private announce(chat: ChatSummary, messages: TeamsMessage[]) {
    if (messages.length) this.aura.emit(EVENTS.newMessages, { chatId: chat.id, chatTitle: chat.title, messages });
    if (this.aura.settings.get<boolean>("notify") === false) return;
    // The user is looking at this chat in a focused window: the UI shows it (and marks it read).
    if (this.isViewing(chat.id)) return;
    const last = messages[messages.length - 1];
    const from = last?.from?.name ?? chat.lastMessage?.from ?? "Teams";
    const text = last ? last.text : (chat.lastMessage?.text ?? "");
    const title = chat.kind === "oneOnOne" || chat.title === from ? from : `${from} in ${chat.title}`;
    const more = messages.length > 1 ? ` (+${messages.length - 1} more)` : "";
    this.aura.notify({ title, body: `${truncate(text, 180)}${more}`, target: chat.id });
  }

  private viewingTtl(): number {
    return VIEWING_TTL_POLLS * this.pollMs();
  }

  /** Viewers whose last report is still fresh; stale ones are dropped. */
  private liveViewers(): Array<{ chatId: string | null; focused: boolean; at: number }> {
    const now = this.now();
    for (const [id, v] of this.viewers) if (now - v.at > this.viewingTtl()) this.viewers.delete(id);
    return [...this.viewers.values()];
  }

  /** The chats live viewers show, most recently reported first, at most MAX_WATCHED_CHATS. */
  watchedChats(): string[] {
    const chats: string[] = [];
    for (const v of this.liveViewers().sort((a, b) => b.at - a.at)) {
      if (v.chatId && !chats.includes(v.chatId)) chats.push(v.chatId);
    }
    return chats.slice(0, MAX_WATCHED_CHATS);
  }

  /**
   * One viewer's report of what it shows (a lease of VIEWING_TTL_POLLS poll intervals). A chat
   * that no live viewer showed before is checked for edits made while it was hidden, at once.
   */
  setViewing(viewerIdRaw: unknown, chatIdRaw: unknown, focused: unknown): boolean {
    const viewerId = viewerIdRaw === undefined || viewerIdRaw === null ? "default" : viewerIdRaw;
    if (typeof viewerId !== "string" || !viewerId || viewerId.length > 200) throw invalid("viewerId must be a short string");
    const chatId = chatIdRaw === null || chatIdRaw === undefined ? null : validChatId(chatIdRaw);
    if (typeof focused !== "boolean") throw invalid("focused is required (true or false)");
    const wasWatched = !!chatId && this.watchedChats().includes(chatId);
    this.viewers.delete(viewerId);
    if (chatId !== null) this.viewers.set(viewerId, { chatId, focused, at: this.now() });
    // Bounded: a UI that never sends `chatId: null` cannot grow this without end.
    while (this.viewers.size > MAX_VIEWERS) this.viewers.delete(this.viewers.keys().next().value!);
    const throttled = this.backoffLeft() > 0;
    if (chatId && !wasWatched && this.baselines.has(chatId) && this.state === "signedIn" && !throttled) {
      const g = this.gen;
      this.editCheck = this.checkEdits(chatId, g).catch((e) => {
        if (g !== this.gen || e instanceof BackingOff) return;
        if (e instanceof GraphError && e.status >= 400 && e.status < 500 && e.status !== 429) {
          console.warn(`teams: could not check the shown chat for edits (${e.message})`);
          return;
        }
        // Throttled or failing: the same back-off as a poll (Retry-After, retryAt, the next poll moved).
        this.schedule(this.backOff(e));
      });
    }
    return true;
  }

  isViewing(chatId: string): boolean {
    return this.liveViewers().some((v) => v.focused && v.chatId === chatId);
  }

  // ---- edits and deletions in the chats on screen ----

  private rememberVersions(chatId: string, page: GraphMessage[]) {
    const versions = new Map<string, string>();
    for (const m of page) versions.set(m.id, messageVersion(m));
    this.baselines.delete(chatId);
    this.baselines.set(chatId, versions);
    while (this.baselines.size > MAX_BASELINES) this.baselines.delete(this.baselines.keys().next().value!);
  }

  /**
   * Reads every watched chat's newest page and emits `messagesChanged` with what was edited,
   * modified or deleted since that chat was last read (a chat's first read only remembers).
   * Throttling, server and network errors propagate, so the poll backs off (Retry-After
   * included); a chat Graph refuses (403, 404) is skipped with a log line.
   */
  async watchViewed(g: number): Promise<void> {
    for (const chatId of this.watchedChats()) {
      try {
        await this.checkEdits(chatId, g);
      } catch (e) {
        this.check(g);
        if (e instanceof GraphError && e.status >= 400 && e.status < 500 && e.status !== 429) {
          console.warn(`teams: could not check a shown chat for edits (${e.message})`);
          continue;
        }
        throw e;
      }
    }
  }

  private async checkEdits(chatId: string, g: number): Promise<void> {
    const me = await this.requireSignedIn();
    this.check(g);
    const page = await this.graph.get<{ value?: GraphMessage[] }>(`/me/chats/${encodeURIComponent(chatId)}/messages?$top=50&$orderby=createdDateTime desc`, () => {
      this.check(g);
      this.checkBackoff();
    });
    this.check(g);
    const value = page?.value ?? [];
    const sends = this.changedSince(chatId, value).length ? new Map((await this.agentSendsOf(chatId)).map((s) => [s.messageId, s])) : new Map();
    this.check(g);
    this.advanceBaseline(chatId, value, me.id, sends);
  }

  /** The messages of `page` whose version moved since the chat's last read (none without one). */
  private changedSince(chatId: string, page: GraphMessage[]): GraphMessage[] {
    const before = this.baselines.get(chatId);
    if (!before) return [];
    return page.filter((m) => before.has(m.id) && before.get(m.id) !== messageVersion(m));
  }

  /**
   * Emits `messagesChanged` for what moved since the chat's last read, then makes `page` its last
   * read. Every read of a chat's newest page goes through here, so none can swallow a change.
   */
  private advanceBaseline(chatId: string, page: GraphMessage[], meId: string, sends: Map<string, AgentSend>) {
    const changed = this.changedSince(chatId, page);
    this.rememberVersions(chatId, page);
    const messages = changed
      .map((m) => toMessage(m, chatId, meId, sends.get(m.id) ?? null))
      .filter((m): m is TeamsMessage => m !== null)
      .sort((a, b) => a.at.localeCompare(b.at));
    if (messages.length) this.aura.emit(EVENTS.messagesChanged, { chatId, messages } satisfies MessagesChangedEvent);
  }

  private async syncInbox() {
    const requests: InboxItem[] = this.pendingSends().map((r) => ({
      id: `send:${r.id}`,
      title: `Agent session ${r.sessionId.slice(0, 8)} wants to send to ${r.chatTitle}`,
      detail: truncate(r.text, 200),
      at: r.at,
      unread: true,
      data: { kind: "sendRequest", requestId: r.id, chatId: r.chatId } satisfies InboxData,
    }));
    const chats: InboxItem[] = this.snapshot.chats
      .filter((c) => c.unread)
      .map((c) => ({
        id: c.id,
        title: c.title,
        detail: c.lastMessage ? `${c.lastMessage.from ?? "Someone"}: ${c.lastMessage.text}` : undefined,
        at: c.lastMessage?.at || this.snapshot.lastSync || new Date(this.now()).toISOString(),
        unread: true,
        data: { kind: "chat", chatId: c.id } satisfies InboxData,
      }));
    const items = [...requests, ...chats];
    await this.aura.inbox.set(items).catch((e) => console.warn("teams: could not update the inbox", e?.message));
  }

  // ---- polling ----

  pollMs(): number {
    const s = Number(this.aura.settings.get("pollSeconds"));
    return Math.max(10, Number.isFinite(s) ? s : 30) * 1000;
  }

  /** The wait after `failures` failures in a row: doubling from the poll interval, capped. */
  backoffMs(failures: number, retryAfterMs: number | null): number {
    const doubled = Math.min(MAX_BACKOFF_MS, this.pollMs() * 2 ** Math.max(0, failures - 1));
    return Math.max(doubled, retryAfterMs ?? 0);
  }

  /** One poll: sync, then say when the next should be (ms). */
  async poll(): Promise<number> {
    if (this.state !== "signedIn") return -1;
    const g = this.gen;
    const left = this.backoffLeft();
    if (left > 0) return left;
    const seq = this.backoffSeq;
    try {
      await this.sync();
      if (g !== this.gen) return -1;
      await this.watchViewed(g);
      if (g !== this.gen) return -1;
      // Other work backed off while this poll ran: its deadline and status stand.
      if (this.backoffSeq !== seq) return Math.max(this.backoffLeft(), this.pollMs());
      // Only when every request of the poll went through.
      this.failures = 0;
      this.backoffUntil = 0;
      if (this.errorKind === "network" || this.errorKind === "rateLimited" || this.retryAt) this.setError(null, null);
      return this.pollMs();
    } catch (e) {
      if (g !== this.gen || this.state !== "signedIn") {
        await this.expiring;
        return -1;
      }
      if (e instanceof AuthError && e.kind === "auth") return -1; // expire() took over
      // Stopped before asking: another failure's back-off still runs.
      if (e instanceof BackingOff) return Math.max(e.remainingMs, 1);
      return this.backOff(e);
    }
  }

  private backoffLeft(): number {
    return Math.max(0, this.backoffUntil - this.now());
  }

  /** Throws BackingOff while the shared retry deadline is ahead. */
  private checkBackoff() {
    const left = this.backoffLeft();
    if (left > 0) throw new BackingOff(left);
  }

  /**
   * Counts a failure, sets the shared retry deadline, says so in the status (with retryAt) and
   * returns how long to wait.
   */
  private backOff(e: unknown): number {
    this.failures++;
    const retry = e instanceof GraphError ? e.retryAfterMs : null;
    const wait = this.backoffMs(this.failures, retry);
    this.backoffUntil = Math.max(this.backoffUntil, this.now() + wait);
    this.backoffSeq++;
    const retryAt = new Date(this.backoffUntil).toISOString();
    if (e instanceof GraphError && e.status === 429) {
      this.setError(`Microsoft Graph asked Teams to slow down; checking again in ${Math.round(wait / 1000)} s.`, "rateLimited", retryAt);
    } else {
      this.setError(`${(e as Error).message} Trying again in ${Math.round(wait / 1000)} s.`, "network", retryAt);
    }
    return wait;
  }

  schedule(delayMs: number) {
    if (this.opts.loop === false || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = null;
      const next = await this.poll();
      if (next >= 0 && !this.timer) this.schedule(next);
    }, delayMs);
  }

  private stopPolling() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The poll interval setting changed. */
  rescheduleIfPolling() {
    if (this.state === "signedIn" && this.timer) this.schedule(this.pollMs());
  }

  dispose() {
    this.stopped = true;
    this.failAllRequests("expired", "Aura's Teams mod stopped before the user answered.");
    this.stopPolling();
    void this.flow?.listener?.cancel();
  }
}
