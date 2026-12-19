/**
 * JSON-RPC over WebSocket client for the Aura daemon.
 * Text frames: requests/responses/notifications. Binary frames: PTY bytes
 * `[kind:1][session_id:36][payload]` (kind 1 = output, 2 = input).
 */
import type {
  ApprovalDecision,
  CreateSessionOpts,
  Event,
  Input,
  ModelInfo,
  NativeSession,
  ProviderInfo,
  ProviderKind,
  SearchHit,
  AirlockAction,
  AirlockStatus,
  Collision,
  Envelope,
  EnvelopeRaise,
  EnvelopeScope,
  Recap,
  Session,
  TurnResult,
  SystemPrompts,
  AgentFile,
  AgentFileSaved,
  Behaviour,
  EffectivePrompt,
  PromptContext,
  RenderedPrompt,
  LoadBalancer,
  LoadBalancerUpdate,
  SessionMode,
  Setting,
  SlashCommand,
  StoredEvent,
  UserInputResponse,
  DirEntry,
  FileStatus,
  DiffStat,
  LogEntry,
  Worktree,
  BaseStatus,
  WorktreeCleanupListing,
  WorktreeRemoval,
  WorktreeRemovalResult,
  CleanupReport,
  CleanupResult,
  Approval,
  UserInputRequest,
  DaemonInfo,
  Group,
  PairingInfo,
  RemoteConfigure,
  RemoteDevice,
  RemoteStatus,
  BranchStatus,
  Autonomy,
  Feature,
  MeetingMode,
  MeetingSettings,
  Project,
  Specialist,
  SpecialistInput,
  SpecialistScope,
  SpecialistSuggestion,
  SuggestionRun,
  SuggestionSettings,
  Workspace,
  BulkDeleteResult,
} from "../gen";

export const FRAME_PTY_OUTPUT = 1;
export const FRAME_PTY_INPUT = 2;
const SESSION_ID_LEN = 36;

export type ConnectionState = "connecting" | "open" | "closed";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string };

export class RpcError extends Error {
  constructor(message: string, public code: number, public data?: unknown) {
    super(message);
  }
}

/** The stable code a daemon error carries in `data.code` (`pending_open`, `needs_force`, …), if any. */
export function errorCode(e: unknown): string | null {
  const data = e instanceof RpcError ? e.data : null;
  return data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string" ? (data as { code: string }).code : null;
}

export class RpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private inflight = new Map<number, Pending>();
  private notificationListeners = new Set<(method: string, params: unknown) => void>();
  onNotification(listener: (method: string, params: unknown) => void) {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  private eventListeners = new Set<(ev: Event) => void>();
  private ptyListeners = new Map<string, Set<(data: Uint8Array) => void>>();
  private stateListeners = new Set<(s: ConnectionState) => void>();
  private encoder = new TextEncoder();
  private decoder = new TextDecoder();
  state: ConnectionState = "closed";
  private closedByUser = false;
  private backoff = 250;

  constructor(private port: number, private token: string) {}

  connect(): Promise<void> {
    this.closedByUser = false;
    return new Promise((resolve, reject) => {
      this.setState("connecting");
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?token=${encodeURIComponent(this.token)}`);
      ws.binaryType = "arraybuffer";
      let settled = false;
      ws.onopen = () => {
        settled = true;
        this.backoff = 250;
        this.setState("open");
        resolve();
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error("websocket connection failed"));
        }
      };
      ws.onclose = () => {
        this.setState("closed");
        for (const p of this.inflight.values()) p.reject(new Error("connection closed"));
        this.inflight.clear();
        if (!this.closedByUser) this.scheduleReconnect();
      };
      ws.onmessage = (m) => this.onMessage(m);
      this.ws = ws;
    });
  }

  private scheduleReconnect() {
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 5000);
    setTimeout(() => {
      if (!this.closedByUser) this.connect().catch(() => {});
    }, delay);
  }

  close() {
    this.closedByUser = true;
    this.ws?.close();
  }

  private setState(s: ConnectionState) {
    this.state = s;
    for (const l of this.stateListeners) l(s);
  }

  onState(l: (s: ConnectionState) => void): () => void {
    this.stateListeners.add(l);
    return () => {
      this.stateListeners.delete(l);
    };
  }

  onEvent(l: (ev: Event) => void): () => void {
    this.eventListeners.add(l);
    return () => {
      this.eventListeners.delete(l);
    };
  }

  onPty(sessionId: string, l: (data: Uint8Array) => void): () => void {
    let set = this.ptyListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.ptyListeners.set(sessionId, set);
    }
    set.add(l);
    return () => {
      set!.delete(l);
    };
  }

  private onMessage(m: MessageEvent) {
    if (typeof m.data === "string") {
      let v: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
      try {
        v = JSON.parse(m.data);
      } catch {
        return;
      }
      if (v.method) {
        for (const listener of this.notificationListeners) listener(v.method, v.params);
        if (v.method === "event") for (const l of this.eventListeners) l(v.params as Event);
        return;
      }
      if (typeof v.id === "number") {
        const p = this.inflight.get(v.id);
        if (!p) return;
        this.inflight.delete(v.id);
        if (v.error) p.reject(new RpcError(v.error.message, v.error.code, v.error.data));
        else p.resolve(v.result);
      }
    } else if (m.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(m.data);
      if (bytes.length < 1 + SESSION_ID_LEN || bytes[0] !== FRAME_PTY_OUTPUT) return;
      const sid = this.decoder.decode(bytes.subarray(1, 1 + SESSION_ID_LEN)).trim();
      const payload = bytes.subarray(1 + SESSION_ID_LEN);
      const set = this.ptyListeners.get(sid);
      if (set) for (const l of set) l(payload);
    }
  }

  call<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("not connected"));
        return;
      }
      const id = this.nextId++;
      this.inflight.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  ptyInput(sessionId: string, data: string | Uint8Array) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const payload = typeof data === "string" ? this.encoder.encode(data) : data;
    const frame = new Uint8Array(1 + SESSION_ID_LEN + payload.length);
    frame[0] = FRAME_PTY_INPUT;
    const idBytes = this.encoder.encode(sessionId.padEnd(SESSION_ID_LEN, " ").slice(0, SESSION_ID_LEN));
    frame.set(idBytes, 1);
    frame.set(payload, 1 + SESSION_ID_LEN);
    this.ws.send(frame);
  }

  // ---- typed API -----------------------------------------------------------

  daemonInfo() {
    return this.call<DaemonInfo>("daemon.info");
  }
  providers() {
    return this.call<ProviderInfo[]>("provider.list");
  }
  nativeSessions(provider: ProviderKind) {
    return this.call<NativeSession[]>("provider.native_sessions", { provider });
  }
  models(provider: ProviderKind) {
    return this.call<ModelInfo[]>("provider.models", { provider });
  }
  commands(provider: ProviderKind, cwd: string) {
    return this.call<SlashCommand[]>("provider.commands", { provider, cwd });
  }
  sessions() {
    return this.call<Session[]>("session.list");
  }
  session(id: string) {
    return this.call<Session>("session.get", { id });
  }
  createSession(opts: Partial<CreateSessionOpts> & { provider: ProviderKind; cwd: string }) {
    return this.call<Session>("session.create", opts);
  }
  fork(id: string) {
    return this.call<Session>("session.fork", { id });
  }
  send(id: string, input: Partial<Input> & { text: string }) {
    return this.call<boolean>("session.send", { id, input });
  }
  interrupt(id: string) {
    return this.call<boolean>("session.interrupt", { id });
  }
  /** Dismiss the notices of one session, or of all sessions without an id. */
  clearNotices(id?: string) {
    return this.call<boolean>("session.clear_notices", id ? { id } : {});
  }
  respondApproval(id: string, approval_id: string, decision: ApprovalDecision) {
    return this.call<boolean>("session.respond_approval", { id, approval_id, decision });
  }
  respondInput(id: string, response: UserInputResponse) {
    return this.call<boolean>("session.respond_input", { id, response });
  }
  set(id: string, setting: Setting) {
    return this.call<boolean>("session.set", { id, setting });
  }
  action(id: string, name: string, params: unknown = {}) {
    return this.call<unknown>("session.action", { id, name, params });
  }
  rename(id: string, title: string) {
    return this.call<Session>("session.rename", { id, title });
  }
  /** Make a session an orchestrator, or a regular session again. */
  setOrchestrator(id: string, on: boolean) {
    return this.call<Session>("session.set_orchestrator", { id, on });
  }
  /** This session's own system prompt; `null` removes it. */
  setSystemPrompt(id: string, prompt: string | null) {
    return this.call<Session>("session.set_system_prompt", { id, prompt });
  }
  systemPrompts() {
    return this.call<SystemPrompts>("prompts.get");
  }
  /** `null` goes back to Aura's default global prompt. */
  setGlobalPrompt(prompt: string | null) {
    return this.call<SystemPrompts>("prompts.set_global", { prompt });
  }
  /** `agent`: `claude`, `codex` or `acp:<agent id>`. `null` removes its prompt. */
  setAgentPrompt(agent: string, prompt: string | null) {
    return this.call<SystemPrompts>("prompts.set_agent", { agent, prompt });
  }
  /** Replaces every behaviour; built-in ones left out go back to empty. */
  setBehaviours(behaviours: Behaviour[]) {
    return this.call<SystemPrompts>("prompts.set_behaviours", { behaviours });
  }
  /** The global instruction files of the installed agents (`~/.claude/CLAUDE.md` and so on). */
  agentFiles() {
    return this.call<AgentFile[]>("agent_files.list");
  }
  /** Save agent instruction file `id`. `expected` is the text as loaded (`null`: it did not exist); unless `force`, a file changed on disk since is not written. */
  saveAgentFile(id: string, content: string, expected: string | null, force = false) {
    return this.call<AgentFileSaved>("agent_files.write", { id, content, expected, force });
  }
  loadBalancer() {
    return this.call<LoadBalancer>("load_balancer.get");
  }
  /** Replaces every setting of the load balancer; `policy: null` goes back to Aura's default. */
  setLoadBalancer(update: LoadBalancerUpdate) {
    return this.call<LoadBalancer>("load_balancer.set", update);
  }
  /** The autonomy every feature owner follows unless its feature has its own. */
  autonomy() {
    return this.call<Autonomy>("autonomy.get");
  }
  setAutonomy(autonomy: Autonomy) {
    return this.call<Autonomy>("autonomy.set", autonomy);
  }
  /** The features of every feature owner. */
  features() {
    return this.call<Feature[]>("feature.list");
  }
  feature(id: string) {
    return this.call<Feature>("feature.get", { id });
  }
  /** Answer a feature owner's question: an option's label, words of one's own, or both. */
  answerQuestion(id: string, question: string, option: string | null, text: string) {
    return this.call<Feature>("feature.answer", { id, question, option, text });
  }
  /** Accept (as proposed, or as edited in `specialist`) or dismiss a feature owner's specialist suggestion. */
  resolveSuggestion(id: string, suggestion: string, accept: boolean, specialist: SpecialistInput | null = null) {
    return this.call<Feature>("feature.resolve_suggestion", { id, suggestion, accept, specialist });
  }
  /** A feature's own autonomy; `null` follows the setting again. */
  setFeatureAutonomy(id: string, autonomy: Autonomy | null) {
    return this.call<Feature>("feature.set_autonomy", { id, autonomy });
  }
  /** How every feature owner's team meets unless its feature has its own mode. */
  meetingSettings() {
    return this.call<MeetingSettings>("meetings.get");
  }
  setMeetingSettings(settings: MeetingSettings) {
    return this.call<MeetingSettings>("meetings.set", settings);
  }
  /** A feature's own meeting mode; `null` follows the setting again. */
  setFeatureMeetingMode(id: string, mode: MeetingMode | null) {
    return this.call<Feature>("feature.set_meeting_mode", { id, mode });
  }
  /** Whether, and with which model, Aura suggests specialists from repeated ad-hoc work. */
  suggestionSettings() {
    return this.call<SuggestionSettings>("suggestions.settings");
  }
  setSuggestionSettings(settings: SuggestionSettings) {
    return this.call<SuggestionSettings>("suggestions.set_settings", settings);
  }
  /** The specialists Aura suggested from repeated ad-hoc work, pending and resolved. */
  roleSuggestions() {
    return this.call<SpecialistSuggestion[]>("suggestions.list");
  }
  /** Look for recurring ad-hoc roles now; with `owner`, the suggestions also show in its chat. */
  suggestSpecialists(owner: string | null = null) {
    return this.call<SuggestionRun>("suggestions.run", { owner });
  }
  /** Accept (as found, or as edited in `specialist`) or dismiss a suggestion Aura found. */
  resolveRoleSuggestion(id: string, accept: boolean, specialist: SpecialistInput | null = null) {
    return this.call<SpecialistSuggestion>("suggestions.resolve", { id, accept, specialist });
  }
  /** The global specialists, or with `project` those that apply there: its own and the global ones it does not override. */
  specialists(project: string | null = null) {
    return this.call<Specialist[]>("specialists.list", { project });
  }
  /** Built-in specialists the user deleted, which resetting brings back. */
  hiddenSpecialists() {
    return this.call<Specialist[]>("specialists.hidden");
  }
  saveSpecialist(input: SpecialistInput) {
    return this.call<Specialist>("specialists.save", input);
  }
  deleteSpecialist(id: string, scope: SpecialistScope, project: string | null = null) {
    return this.call<boolean>("specialists.delete", { id, scope, project });
  }
  /** Bring a built-in specialist back as Aura ships it. */
  resetSpecialist(id: string) {
    return this.call<Specialist>("specialists.reset", { id });
  }
  /** The folders and repositories the user's sessions work in, most recently used first. */
  projects() {
    return this.call<Project[]>("orchestrator.projects");
  }
  /** The complete system prompt the session's agent starts with, part by part. */
  effectivePrompt(id: string) {
    return this.call<EffectivePrompt>("prompts.effective", { id });
  }
  /** A prompt being written, with its conditional blocks evaluated for `context`, and what is wrong with them. */
  renderPrompt(text: string, context: PromptContext) {
    return this.call<RenderedPrompt>("prompts.render", { text, context });
  }
  setGroup(id: string, group: string | null) {
    return this.call<Session>("session.set_group", { id, group });
  }
  groups() {
    return this.call<Group[]>("group.list");
  }
  /** The group last used in the repository containing `cwd`, if any. */
  groupForDir(cwd: string) {
    return this.call<string | null>("group.for_dir", { cwd });
  }
  /** Forget a group and take its sessions out of it. */
  deleteGroup(name: string) {
    return this.call<boolean>("group.delete", { name });
  }
  remoteStatus() {
    return this.call<RemoteStatus>("remote.status");
  }
  remoteConfigure(config: RemoteConfigure) {
    return this.call<RemoteStatus>("remote.configure", config);
  }
  remoteStartPairing() {
    return this.call<PairingInfo>("remote.startPairing");
  }
  remoteListDevices() {
    return this.call<RemoteDevice[]>("remote.listDevices");
  }
  remoteRevokeDevice(deviceId: string) {
    return this.call<boolean>("remote.revokeDevice", { deviceId });
  }
  /** Every workspace, in order (`position`). Never empty: the daemon makes "Default" when there is none. */
  workspaces() {
    return this.call<Workspace[]>("workspace.list");
  }
  /** The name is trimmed and must be 1–40 characters, unique ignoring case; the error says which rule failed. */
  createWorkspace(name: string) {
    return this.call<Workspace>("workspace.create", { name });
  }
  renameWorkspace(id: string, name: string) {
    return this.call<Workspace>("workspace.rename", { id, name });
  }
  /**
   * Delete a workspace. Its sessions and scheduled tasks move to `move_to`, which is required when it
   * holds any; no session is deleted. The last workspace cannot be deleted. Returns the workspaces left.
   */
  deleteWorkspace(id: string, move_to: string | null = null) {
    return this.call<Workspace[]>("workspace.delete", { id, move_to });
  }
  /** The user is now working in workspace `id`: sessions created without a workspace (API, MCP, mods) go there. */
  touchWorkspace(id: string) {
    return this.call<boolean>("workspace.touch", { id });
  }
  /**
   * Move a session to `workspace` with every worker under it. Fails for a worker whose orchestrator
   * exists: workers stay with their orchestrator. Returns the session and its workers, the session first.
   */
  setWorkspace(id: string, workspace: string) {
    return this.call<Session[]>("session.set_workspace", { id, workspace });
  }
  setPinned(id: string, pinned: boolean) {
    return this.call<Session>("session.set_pinned", { id, pinned });
  }
  /** Mark the session unread again (`m`): it shows as news until opened. */
  markUnread(id: string) {
    return this.call<Session>("session.mark_unread", { id });
  }
  /** The user opened the session: clear what it wanted them to see (`Session.attention`). */
  markSeen(id: string) {
    return this.call<Session>("session.mark_seen", { id });
  }
  /**
   * Accept the session's work (`work.accept`). `force` accepts over a blocker (never over something
   * pending); `acknowledged_gaps` are the Proof gap kinds the user accepted with, `checked_criteria`
   * the criteria they ticked.
   */
  workAccept(id: string, opts: { force?: boolean; acknowledged_gaps?: string[]; checked_criteria?: number[] } = {}) {
    return this.call<Session>("work.accept", { id, force: !!opts.force, acknowledged_gaps: opts.acknowledged_gaps ?? [], checked_criteria: opts.checked_criteria ?? [] });
  }
  /** Tick or untick criterion `index` of a turn's result; returns the updated result. */
  workSetCriterion(id: string, turn_id: string, index: number, checked: boolean) {
    return this.call<TurnResult>("work.set_criterion", { id, turn_id, index, checked });
  }
  /** Turn the session's critic on or off (Proof v1); `model` null uses the setting `proof.critic_model`. */
  workSetCritic(id: string, enabled: boolean, provider: ProviderKind | null = null, model: string | null = null) {
    return this.call<Session>("work.set_critic", { id, enabled, provider, model });
  }
  /** Review what is there: the last completed turn's result becomes the one to review (after an envelope stopped it, say). */
  workResultFromLastTurn(id: string) {
    return this.call<Session>("work.result_from_last_turn", { id });
  }
  /** Undo the user's Accept: the result is back in Ready for review. */
  workUnaccept(id: string) {
    return this.call<Session>("work.unaccept", { id });
  }
  /** Park the session until `until` (RFC 3339), or until brought back when null. */
  workLater(id: string, until: string | null) {
    return this.call<Session>("work.later", { id, until });
  }
  workBringBack(id: string) {
    return this.call<Session>("work.bring_back", { id });
  }
  /** Clear the blocker (a failed turn, a crash, …) that holds the session in Needs you. */
  workDismiss(id: string) {
    return this.call<Session>("work.dismiss", { id });
  }
  /** The full Result card of a turn: the latest result's when `turn_id` is absent. */
  workResult(id: string, turn_id?: string) {
    return this.call<TurnResult>("work.result", turn_id ? { id, turn_id } : { id });
  }
  /** What happened to the leaders since `since` (RFC 3339), the latest change per session. */
  workRecap(since: string) {
    return this.call<Recap>("work.recap", { since });
  }
  /** Staged and decided external actions (the Airlock), by session, leader or status. */
  airlockList(filter: { session_id?: string; leader_id?: string; status?: AirlockStatus } = {}) {
    return this.call<AirlockAction[]>("airlock.list", filter);
  }
  /** Run a staged action as it was staged: `fingerprint` must still match (else `stale`). Aura's window only. */
  airlockConfirm(id: string, fingerprint: string) {
    return this.call<AirlockAction>("airlock.confirm", { id, fingerprint });
  }
  airlockDecline(id: string, note: string | null) {
    return this.call<AirlockAction>("airlock.decline", { id, note });
  }
  /** Stage a stale action again from its argv: a new card. */
  airlockRestage(id: string) {
    return this.call<AirlockAction>("airlock.restage", { id });
  }
  envelopeList() {
    return this.call<Envelope[]>("envelope.list", {});
  }
  /** Set the caps of `scope`; null clears a cap, absent leaves it. */
  envelopeSet(scope: EnvelopeScope, caps: { cap_usd?: number | null; cap_minutes?: number | null }) {
    return this.call<Envelope | null>("envelope.set", { scope, ...caps });
  }
  /** Raise a reached envelope and, with `resume`, continue the sessions it stopped. */
  envelopeRaise(raise: EnvelopeRaise) {
    return this.call<Envelope>("envelope.raise", raise);
  }
  collisionList(filter: { repo_root?: string; session_id?: string } = {}) {
    return this.call<Collision[]>("collision.list", filter);
  }
  setArchived(id: string, archived: boolean) {
    return this.call<Session>("session.set_archived", { id, archived });
  }
  stop(id: string) {
    return this.call<boolean>("session.stop", { id });
  }
  restart(id: string) {
    return this.call<Session>("session.restart", { id });
  }
  deleteSession(id: string, remove_worktree = false) {
    return this.call<boolean>("session.delete", { id, remove_worktree });
  }
  /**
   * Delete each session, with the workers under it, on its own; one that fails does not stop the rest.
   * `deleted` lists every session removed (workers included); `failed` each one that could not be, with why.
   * An id already deleted with an earlier one's workers is skipped.
   */
  deleteSessions(ids: string[], remove_worktree = false) {
    return this.call<BulkDeleteResult>("session.delete_many", { ids, remove_worktree });
  }
  switchMode(id: string, mode: SessionMode) {
    return this.call<Session>("session.switch_mode", { id, mode });
  }
  history(id: string, after_seq = 0, limit = 5000) {
    return this.call<StoredEvent[]>("session.history", { id, after_seq, limit });
  }
  /** A sent image the daemon kept (see `data.attachments` on user messages). */
  attachment(id: string, attachment: string) {
    return this.call<{ data: string; media_type: string }>("session.attachment", { id, attachment });
  }
  pending() {
    return this.call<{ approvals: Approval[]; inputs: UserInputRequest[] }>("session.pending");
  }
  ptyAttach(id: string) {
    return this.call<{ scrollback: string }>("pty.attach", { id });
  }
  ptyDetach(id: string) {
    return this.call<boolean>("pty.detach", { id });
  }
  ptyResize(id: string, cols: number, rows: number) {
    return this.call<boolean>("pty.resize", { id, cols, rows });
  }
  search(query: string, limit = 50) {
    return this.call<SearchHit[]>("search", { query, limit });
  }
  getSetting(key: string) {
    return this.call<string | null>("settings.get", { key });
  }
  setSetting(key: string, value: string) {
    return this.call<boolean>("settings.set", { key, value });
  }
  home() {
    return this.call<string | null>("fs.home");
  }
  listDir(path: string, show_hidden = false) {
    return this.call<DirEntry[]>("fs.list_dir", { path, show_hidden });
  }
  /** An image file an agent's message shows, by absolute path; only image files are read. */
  readImage(path: string) {
    return this.call<{ data: string; media_type: string }>("fs.read_image", { path });
  }
  searchFiles(cwd: string, query: string, limit = 30) {
    return this.call<string[]>("fs.search_files", { cwd, query, limit });
  }
  gitRepoRoot(cwd: string) {
    return this.call<string | null>("git.repo_root", { cwd });
  }
  gitBranchStatus(cwd: string) {
    return this.call<BranchStatus | null>("git.branch_status", { cwd });
  }
  /** The repository's remotes (name and fetch URL). */
  gitRemotes(cwd: string) {
    return this.call<Array<{ name: string; url: string }>>("git.remotes", { cwd });
  }
  gitStatus(cwd: string) {
    return this.call<FileStatus[]>("git.status", { cwd });
  }
  gitDiff(cwd: string, opts: { path?: string; staged?: boolean; base?: string } = {}) {
    return this.call<string>("git.diff", { cwd, ...opts });
  }
  gitDiffStat(cwd: string, base?: string) {
    return this.call<DiffStat[]>("git.diff_stat", { cwd, base });
  }
  gitBranches(cwd: string) {
    return this.call<string[]>("git.branches", { cwd });
  }
  gitCurrentBranch(cwd: string) {
    return this.call<string>("git.current_branch", { cwd });
  }
  gitCommit(cwd: string, message: string, all = true) {
    return this.call<string>("git.commit", { cwd, message, all });
  }
  gitPush(cwd: string, set_upstream = true) {
    return this.call<string>("git.push", { cwd, set_upstream });
  }
  gitLog(cwd: string, limit = 20) {
    return this.call<LogEntry[]>("git.log", { cwd, limit });
  }
  gitWorktrees(cwd: string) {
    return this.call<Worktree[]>("git.worktrees", { cwd });
  }
  gitSessionBaseStatus(id: string) {
    return this.call<BaseStatus | null>("git.session_base_status", { id });
  }
  /** Fetch the session's base remote in the background (at most every 10 minutes per repository; `opened`: the Inspector just opened) and read the status again. */
  gitFetchSessionBase(id: string, opened = false) {
    return this.call<BaseStatus | null>("git.fetch_session_base", { id, opened });
  }
  gitUpdateSessionBase(id: string) {
    return this.call<BaseStatus | null>("git.update_session_base", { id });
  }
  gitListWorktreeCleanup(cwd: string) {
    return this.call<WorktreeCleanupListing>("git.worktree_cleanup_list", { cwd });
  }
  gitRemoveWorktree(cwd: string, worktree: WorktreeRemoval) {
    return this.call<WorktreeRemovalResult>("git.worktree_cleanup_remove", { cwd, worktree });
  }
  gitMainRepoRoot(cwd: string) {
    return this.call<string | null>("git.main_repo_root", { cwd });
  }
  /** Stale local branches; `fetch` prunes deleted remote branches first, which takes a network round trip. */
  gitCleanupCandidates(cwd: string, fetch = true) {
    return this.call<CleanupReport>("git.cleanup_candidates", { cwd, fetch });
  }
  gitCleanup(cwd: string, branches: string[], prune_worktrees: boolean) {
    return this.call<CleanupResult>("git.cleanup", { cwd, branches, prune_worktrees });
  }
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
