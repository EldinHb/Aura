// The API a mod's daemon half receives in `activate(aura)`.
//
// The daemon half runs inside aurad in a QuickJS runtime of its own. It has
// no Node APIs and no ambient file or network access: everything goes through
// `aura`, and what `aura` lets it do is limited by the permissions in mod.json.
//
// Available globals besides `aura`: setTimeout/clearTimeout,
// setInterval/clearInterval, queueMicrotask, console, TextEncoder/TextDecoder,
// URL, URLSearchParams, atob/btoa, structuredClone, crypto.randomUUID.

import type { CoreEvent, CreateSessionOpts, PrFact, Session } from "./core";

export type Disposer = () => void;
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A paired computer that (directly or through other mods) made a call. `deviceId` identifies it; `deviceName` is its own claim, for people. */
export type RemoteOrigin = { deviceId: string; deviceName: string };

/** Who called an `aura.rpc.handle` method. */
export type Caller =
  | { kind: "user" } // the desktop app or the `aura` CLI
  | { kind: "mod"; id: string; via?: RemoteOrigin } // another mod through aura.mods.call; `via`: a paired computer's call led to it (set by Aura, not by that mod)
  | { kind: "session"; sessionId: string } // an orchestrator tool call
  | ({ kind: "remote" } & RemoteOrigin); // a paired computer, for a name in this mod's `remote.rpc`

/** The paired computer behind a call, directly or through other mods; null for the user, a session or a local mod. */
export function remoteOrigin(caller: Caller | undefined | null): RemoteOrigin | null {
  if (!caller) return null;
  if (caller.kind === "remote") return { deviceId: caller.deviceId, deviceName: caller.deviceName };
  if (caller.kind === "mod" && caller.via) return caller.via;
  return null;
}

/** Error thrown by host calls. `code` is stable; `message` is for people. */
export interface HostError extends Error {
  code:
    | "permission_denied"
    | "not_found"
    | "invalid"
    | "timeout"
    | "failed"
    | "unavailable"
    /** An answer larger than `maxBytes` (http.fetch). */
    | "too_large";
}

export interface ModInfo {
  id: string;
  version: string;
  /** `<data dir>/mod-data/<id>/`, created on first use. The mod's own writable directory. */
  dataDir: string;
  /** Platform aurad runs on. */
  platform: "windows" | "macos" | "linux";
}

export interface Collection<T = Json> {
  get(id: string): Promise<T | undefined>;
  put(id: string, doc: T): Promise<void>;
  delete(id: string): Promise<void>;
  all(): Promise<Array<[string, T]>>;
  /** Removes every document in the collection. */
  clear(): Promise<void>;
}

export interface Storage {
  /** Small values (settings, cursors, snapshots). */
  kv: {
    get<T = Json>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    keys(prefix?: string): Promise<string[]>;
  };
  /** Named document collections. */
  collection<T = Json>(name: string): Collection<T>;
}

export interface Settings {
  /** Current value of a setting declared in mod.json (its default when unset). */
  get<T = Json>(key: string): T;
  all(): Record<string, Json>;
  set(key: string, value: unknown): Promise<void>;
  onChange(fn: (key: string, value: Json) => void): Disposer;
}

export interface SessionData {
  get<T = Json>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every key this mod stored for the session. */
  all(): Promise<Record<string, Json>>;
}

export interface Sessions {
  list(): Promise<Session[]>;
  get(id: string): Promise<Session | null>;
  /** The agent's last complete reply, if any. */
  lastReply(id: string): Promise<string | null>;
  /** Start a session. Needs `sessions: "write"`. */
  create(opts: CreateSessionOpts): Promise<Session>;
  /**
   * Send a message to a session's agent. Resolves true once sent. With `whenFree`, it is
   * sent only if the session is free to take it now (no turn running, nothing waiting on
   * the user); otherwise nothing is sent and it resolves false: keep the message and try
   * again later (after its `turn_completed`, say). Needs `sessions: "write"`.
   */
  send(id: string, text: string, opts?: { whenFree?: boolean }): Promise<boolean>;
  /**
   * Put a note in a session's chat without starting a turn (a `system` item titled
   * `title`, "Note" by default). The user sees it, the agent does not. Needs `sessions: "write"`.
   */
  note(id: string, text: string, opts?: { title?: string }): Promise<void>;
  interrupt(id: string): Promise<void>;
  stop(id: string): Promise<void>;
  /**
   * Report a pull request's state for the session that owns it (a worker, if a worker opened
   * it: Aura rolls it up). Drives the session's work state: a merged PR counts as accepted.
   * The key is (session, `pr.url`); a report with an older `checked_at` than the last one is
   * ignored. `pr.source` is set to this mod's id. Needs `work: ["pr"]`.
   */
  reportPr(id: string, pr: PrFact): Promise<void>;
  /** Forget a pull request reported for the session (Unlink). Needs `work: ["pr"]`. */
  clearPr(id: string, url: string): Promise<void>;
  /** Data this mod keeps per session; deleted with the session. */
  data(id: string): SessionData;
  /** Session ids that have data from this mod for `key`, with the value. */
  withData<T = Json>(key: string): Promise<Array<[string, T]>>;
}

export interface GitRemote {
  name: string;
  url: string;
}

export interface Git {
  repoRoot(cwd: string): Promise<string>;
  mainRepoRoot(cwd: string): Promise<string>;
  currentBranch(cwd: string): Promise<string | null>;
  remotes(cwd: string): Promise<GitRemote[]>;
  /** `git.branch_status` from core. */
  branchStatus(cwd: string): Promise<Json>;
  /** Run git with these args in `cwd`. Resolves with stdout; rejects on a non-zero exit. */
  run(
    cwd: string,
    args: string[],
    opts?: { okCodes?: number[]; timeoutMs?: number; env?: Record<string, string | null>; stdin?: string },
  ): Promise<string>;
}

/**
 * Files in the mod's own data folder (`aura.mod.dataDir`). Paths are relative
 * to it (or absolute inside it); anything outside is refused.
 */
export interface Fs {
  exists(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  /** Creates missing parent folders. */
  writeText(path: string, text: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** A file or a whole folder; nothing when it does not exist. */
  remove(path: string): Promise<void>;
  rename(path: string, to: string): Promise<void>;
  list(path: string): Promise<Array<{ name: string; dir: boolean }>>;
}

export interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Process {
  /**
   * Run a program listed in `permissions.process`, found the way Aura finds
   * CLIs (PATH plus the usual install directories). No window is shown on
   * Windows. Rejects only when the program cannot be started or times out.
   */
  run(
    bin: string,
    args: string[],
    opts?: {
      cwd?: string;
      env?: Record<string, string | null>; // null removes a variable
      stdin?: string;
      timeoutMs?: number; // default 60s
    },
  ): Promise<ProcessResult>;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>; // lower-case names
  /** The body as UTF-8 text; empty with `responseType: "base64"`. */
  text: string;
  /**
   * The body's raw bytes, base64-encoded: only with `responseType: "base64"` (on an Aura without
   * it the field is missing).
   */
  base64?: string;
  json<T = Json>(): T;
  /** True when the answer came from the ETag cache (`cache: "etag"`). */
  cached: boolean;
}

export interface Http {
  /** Requests to hosts listed in `permissions.net`. Bodies are text. */
  fetch(
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number; // default 30s
      /** Revalidate with the ETag of an earlier 200 for the same URL and auth. */
      cache?: "etag";
      /**
       * "text" (default): the body in `text`. "base64": its bytes in `base64`, for images and
       * other binary answers (text decoding would corrupt them); never from the ETag cache.
       */
      responseType?: "text" | "base64";
      /**
       * The most bytes the answer's body may have (default and upper limit 64 MB). A larger
       * Content-Length is refused before reading, a body growing past it is cut off; the call
       * rejects with code "too_large".
       */
      maxBytes?: number;
    },
  ): Promise<HttpResponse>;
}

export interface AgentRunOptions {
  /**
   * "opencode" runs OpenCode through ACP (`opencode acp`, binary found on PATH or in
   * `AURA_OPENCODE_BIN`): only reading, globbing and grepping inside `cwd` are allowed; its own
   * project config and Claude Code files are not loaded; any permission it asks for is refused
   * (the run then fails). Its `model` is an OpenCode `provider/model` id from `models("opencode")`.
   */
  provider: "claude" | "codex" | "opencode";
  model?: string;
  /** Claude and Codex: their effort levels. OpenCode: one of the model's variants when it offers them, else ignored. */
  effort?: string;
  /** Sent on stdin (OpenCode: as the prompt). */
  prompt: string;
  cwd: string;
  /**
   * JSON schema the answer must match. The parsed answer is in `output`. OpenCode has no schema
   * option: the schema is added to the prompt and the reply checked against it (type, properties,
   * required, additionalProperties, items, enum, const, lengths, ranges, anyOf/oneOf/allOf); a
   * reply that does not match rejects with code "failed".
   */
  jsonSchema?: Json;
  /**
   * What the agent may do. It never gets GitHub credentials, MCP servers or web access.
   * - `read-only` (default): read files. Claude: Read/Grep/Glob. OpenCode: read/glob/grep
   *   inside `cwd`. Codex: its read-only sandbox, in which shell commands still run and can
   *   read files anywhere the user can.
   * - `none`: no tools at all; the agent answers from the prompt alone. Use it when the prompt
   *   carries text from other people (a chat, an email), which could otherwise steer the agent
   *   into reading local files and passing them to its provider. Claude: no tools. Codex: its
   *   tool features turned off (an older or newer Codex without one of those switches rejects
   *   with code "unsupported"). OpenCode: every permission denied. A run that still used a
   *   tool rejects with code "failed".
   */
  access?: "read-only" | "none";
  timeoutMs?: number; // default 30 min
  /** Lets `aura.agents.cancel(id)` stop the run (it then rejects with code "cancelled"). */
  id?: string;
  onProgress?: (line: string) => void;
}

export interface AgentRunResult {
  /** The schema-constrained answer, when `jsonSchema` was given. */
  output: Json | null;
  /** The agent's final text answer. */
  text: string;
  /** The exact model that ran, when the CLI reports it. */
  modelId: string | null;
}

export interface Agents {
  /**
   * Core's providers, then `{kind: "opencode", …}` (available when the binary is found).
   * `access`: the `runOnce` access modes the provider supports; empty when `runOnce` cannot
   * use it. Codex lists "none" only when its CLI has every switch a tool-free run needs
   * (when that cannot be told, it is listed and such a run may still reject "unsupported").
   * Missing from an Aura older than this field: treat as unknown (try, and handle "unsupported").
   */
  providers(): Promise<Array<{ kind: string; available: boolean; version: string | null; access?: Array<"read-only" | "none"> }>>;
  /** `{id, display_name, description, efforts, default_effort, is_default}` per model. For "opencode", ids are `provider/model`, read from an OpenCode session (it starts briefly). */
  models(provider: string): Promise<Json[]>;
  /** One headless agent run. Needs `permissions.agents`. */
  runOnce(opts: AgentRunOptions): Promise<AgentRunResult>;
  /** Stop a run started with this `id`; resolves false when none was running. */
  cancel(id: string): Promise<boolean>;
}

export interface ToolDef {
  /** Becomes `<modId>_<name>` for the agent. [a-z0-9_]+ */
  name: string;
  description: string;
  inputSchema: Json;
  /** MCP tool annotations, e.g. { readOnlyHint: true } or { destructiveHint: true }. */
  annotations?: Record<string, Json>;
  /**
   * Which sessions' agents get the tool. "orchestrators" (the default): orchestrator
   * sessions only. "all": every session, also plain sessions and workers. Either way
   * `fn` learns the calling session from its token, never from the arguments.
   */
  audience?: "orchestrators" | "all";
}

export interface Orchestrator {
  /**
   * An MCP tool offered to agents: orchestrator sessions, or every session with
   * `audience: "all"`. `fn` gets the calling session's id. Needs
   * `permissions.orchestratorTools`.
   */
  tool(def: ToolDef, fn: (args: any, ctx: { sessionId: string }) => unknown): Disposer;
}

export interface InboxItem {
  id: string;
  title: string;
  detail?: string;
  /** ISO time. */
  at: string;
  unread: boolean;
  /** Passed to the UI half's inbox renderer when opened. */
  data?: Json;
}

export interface DaemonApi {
  readonly mod: ModInfo;
  rpc: {
    /**
     * Expose `mod.<id>.<name>` to the desktop, the CLI and (with permission)
     * other mods. The return value is sent as JSON.
     */
    handle(name: string, fn: (params: any, caller: Caller) => unknown): Disposer;
  };
  /** Broadcast `mod.<id>.<name>` to connected UIs. */
  emit(name: string, payload?: unknown): void;
  storage: Storage;
  settings: Settings;
  events: {
    /** Core events (needs `sessions: "read"`). `"*"` receives all of them. */
    on<K extends CoreEvent["type"] | "*">(
      type: K,
      fn: (event: K extends "*" ? CoreEvent : Extract<CoreEvent, { type: K }>) => void,
    ): Disposer;
  };
  sessions: Sessions;
  git: Git;
  process: Process;
  http: Http;
  agents: Agents;
  fs: Fs;
  orchestrator: Orchestrator;
  mods: {
    /** Call another mod's rpc method. Needs the mod in `permissions.mods`. */
    call<T = Json>(modId: string, name: string, params?: unknown): Promise<T>;
    /** Notifications another mod emits (needs the mod in `permissions.mods`). */
    on(modId: string, name: string, fn: (payload: any) => void): Disposer;
  };
  inbox: {
    /** Replace this mod's items in Aura's inbox. */
    set(items: InboxItem[]): Promise<void>;
  };
  /** A desktop notification. Clicking it calls the UI half's `onNotificationClick` with `target`. */
  notify(opts: { title: string; body?: string; target?: Json }): void;
}

/** What `daemon.js` default-exports. May return a deactivate function. */
export type DaemonActivate = (
  aura: DaemonApi,
) => void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;

export function defineDaemon(activate: DaemonActivate): DaemonActivate {
  return activate;
}
