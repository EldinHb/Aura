/** Core commands: sessions, navigation, focus, approvals. Registered once from App. */
import { registerCommands, type Command } from "../lib/commands";
import { useStore, selectVisibleSessions, selectSelected, activeWorkspaceId, leaderOf } from "../state/store";
import type { ApprovalOption, SessionMode } from "../gen";
import { isTauri } from "../lib/connection";
import { setPlanView, usePlanViews } from "../state/planView";
import { closeWorkerThreads, openTeam, openWorkerThread } from "../state/workerThreads";
import { folderOf, workersUnder } from "../lib/sessionFolder";
import { openWorkspaceMenu } from "../components/WorkspaceSwitcher";
import { actedOn, positionOf } from "../state/workQueue";
import { confirmDeleteWorkspace } from "../components/dialogs/WorkspaceDialogs";

function st() {
  return useStore.getState();
}
function client() {
  const c = st().client;
  if (!c) throw new Error("not connected to the daemon");
  return c;
}
/** Worker reports only reach an orchestrator in the structured view, which is its chat. */
function orchestratorsStayStructured() {
  st().toast("Orchestrators stay in the structured view, where their workers report", "warn");
}

function selected() {
  const s = selectSelected(st());
  if (!s) throw new Error("no session selected");
  return s;
}

/** The first `selector` match that is not in a hidden main-area tab. */
export function shownElement<E extends Element = HTMLElement>(selector: string, root: ParentNode = document): E | null {
  return [...root.querySelectorAll<E>(selector)].find((e) => !e.closest("[data-tab-pane][hidden]")) ?? null;
}

export function focusRegionEl(region: string) {
  const regionEl = shownElement(`[data-region="${region}"]`);
  if (!regionEl) return;
  // In the main area, the tab shown; the others stay mounted, hidden.
  const el = (region === "main" ? regionEl.querySelector<HTMLElement>("[data-tab-pane]:not([hidden])") : null) ?? regionEl;
  // A question waiting on the user takes the keyboard before the transcript does.
  const target = (region === "main" ? shownElement("[data-input-id]", el) : null) ?? shownElement("[data-autofocus]", el) ?? regionEl;
  if (region === "main" && selectSelected(st())?.mode === "terminal") {
    const xt = el.querySelector<HTMLElement>(".xterm-helper-textarea");
    if (xt) {
      xt.focus();
      return;
    }
  }
  target.focus({ preventScroll: false });
}

export function setFocus(region: "sidebar" | "main" | "composer" | "inspector") {
  st().setFocus(region);
  requestAnimationFrame(() => focusRegionEl(region));
}

async function respondOldest(option: ApprovalOption) {
  const s = selected();
  const t = st().transcripts[s.id];
  const approvals = Object.values(t?.approvals ?? {}).sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (approvals.length === 0) {
    // maybe another session has one
    const all = await client().pending();
    const first = all.approvals[0];
    if (!first) throw new Error("nothing pending");
    st().select(first.session_id);
    await client().respondApproval(first.session_id, first.id, { option, updated_input: null, message: null });
    return;
  }
  const a = approvals[0];
  if (option === "edit_input") {
    st().openDialog({ kind: "confirm", title: "Edit input", message: "Use the approval card to edit the input (press e on the card).", onConfirm: () => {} });
    return;
  }
  const from = positionOf(s.id);
  await client().respondApproval(s.id, a.id, { option, updated_input: null, message: null });
  actedOn(s.id, from);
}

function visible() {
  return selectVisibleSessions(st());
}

function moveSession(delta: number) {
  const list = visible();
  if (list.length === 0) return;
  // From a worker, step from its leader: workers have no place among the leaders.
  const here = st().selectedId ? st().sessions[st().selectedId!] : undefined;
  const leader = here ? leaderOf(here, st().sessions) : undefined;
  const cur = list.findIndex((s) => s.id === leader?.id);
  const next = cur < 0 ? 0 : (cur + delta + list.length) % list.length;
  st().select(list[next].id);
}

export const coreCommands: Command[] = [
  { id: "palette.open", title: "Command palette", group: "Aura", run: () => st().setPalette(true) },
  { id: "help.open", title: "Keyboard shortcuts help", group: "Aura", run: () => st().openDialog({ kind: "help" }) },
  { id: "settings.open", title: "Settings", group: "Aura", run: () => st().openDialog({ kind: "settings" }) },
  { id: "settings.groups", title: "Manage groups…", group: "Aura", keywords: ["delete group"], run: () => st().openDialog({ kind: "settings", tab: "groups" }) },
  { id: "settings.prompts", title: "System prompts…", group: "Aura", keywords: ["global prompt", "agent prompt", "instructions"], run: () => st().openDialog({ kind: "settings", tab: "prompts" }) },
  { id: "settings.orchestrators", title: "Orchestrator load balancer…", group: "Aura", keywords: ["routing", "model", "effort", "tokens"], run: () => st().openDialog({ kind: "settings", tab: "orchestrators" }) },
  { id: "settings.feature-owners", title: "Feature owner autonomy…", group: "Aura", keywords: ["autonomy", "checkpoints", "decisions", "feature owner"], run: () => st().openDialog({ kind: "settings", tab: "orchestrators" }) },
  {
    id: "specialists.suggest",
    title: "Suggest specialists from repeated ad-hoc work",
    group: "Aura",
    keywords: ["specialist", "suggestion", "ad-hoc", "feature owner", "team", "role"],
    run: async () => {
      const s = selectSelected(st());
      const owner = s?.feature_owner ? s.id : null;
      st().toast("Looking for roles feature owners keep starting ad-hoc workers for…");
      const r = await client().suggestSpecialists(owner);
      st().toast(r.suggestions.length > 0 && !owner ? `${r.note} See Settings → Specialists.` : r.note);
    },
  },
  { id: "settings.specialists", title: "Specialists…", group: "Aura", keywords: ["team", "persona", "designer", "engineer", "tester", "reviewer", "feature owner"], run: () => st().openDialog({ kind: "settings", tab: "specialists" }) },
  { id: "search.open", title: "Search across sessions", group: "Aura", run: () => st().openDialog({ kind: "search" }) },
  { id: "inbox.open", title: "Inbox", group: "Aura", keywords: ["approvals", "questions", "pull request changes"], run: () => st().openDialog({ kind: "inbox" }) },
  { id: "import.open", title: "Import existing CLI sessions", group: "Session", run: () => st().openDialog({ kind: "import" }) },
  { id: "hints.enter", title: "Show hint labels (click anything by keyboard)", group: "Aura", run: () => st().setHintMode(true) },
  {
    id: "ui.escape",
    title: "Escape / back",
    group: "Aura",
    hidden: true,
    run: () => {
      const s = st();
      if (s.hintMode) return s.setHintMode(false);
      if (s.paletteOpen) return s.setPalette(false);
      if (s.dialog.kind !== "none") return s.closeDialog();
      if (s.whichKey) return s.setWhichKey(null);
      // from composer -> main; from main -> sidebar stays
      if (s.focus === "composer") setFocus("main");
      else if (document.activeElement instanceof HTMLElement && !document.activeElement.closest(".terminal-wrap")) {
        // Leaving a question card goes to the transcript; the region focus would land back on the card.
        const transcript = document.activeElement.closest("[data-input-id]")?.closest<HTMLElement>(".transcript");
        document.activeElement.blur();
        if (transcript) return transcript.focus();
        focusRegionEl(s.focus);
      }
    },
  },
  { id: "sidebar.toggle", title: "Toggle sidebar", group: "View", run: () => st().setSidebarCollapsed(!st().sidebarCollapsed) },
  { id: "inspector.toggle", title: "Toggle inspector", group: "View", run: () => st().setInspectorOpen(!st().inspectorOpen) },
  { id: "sidebar.filter", title: "Filter sessions", group: "View", run: () => { st().setSidebarCollapsed(false); st().setSidebarModTab(null); setFocus("sidebar"); requestAnimationFrame(() => document.querySelector<HTMLInputElement>("[data-sidebar-filter]")?.focus()); } },
  { id: "focus.sidebar", title: "Focus sidebar", group: "Focus", run: () => { st().setSidebarCollapsed(false); setFocus("sidebar"); } },
  { id: "focus.main", title: "Focus transcript / terminal", group: "Focus", run: () => setFocus("main") },
  { id: "focus.composer", title: "Focus composer", group: "Focus", when: "hasSelection", run: () => setFocus(st().sessions[st().selectedId!]?.mode === "terminal" ? "main" : "composer") },
  { id: "focus.inspector", title: "Focus inspector", group: "Focus", run: () => { st().setInspectorOpen(true); setFocus("inspector"); } },
  {
    id: "focus.left",
    title: "Focus region to the left",
    group: "Focus",
    hidden: true,
    run: () => {
      const f = st().focus;
      if (f === "inspector") setFocus("main");
      else if (f === "main" || f === "composer") setFocus("sidebar");
    },
  },
  {
    id: "focus.right",
    title: "Focus region to the right",
    group: "Focus",
    hidden: true,
    run: () => {
      const f = st().focus;
      if (f === "sidebar") setFocus("main");
      else if ((f === "main" || f === "composer") && st().inspectorOpen) setFocus("inspector");
    },
  },
  // sessions
  { id: "session.new", title: "New session…", group: "Session", run: () => st().openDialog({ kind: "new-session" }) },
  { id: "session.new-worktree", title: "New session in git worktree…", group: "Session", run: () => st().openDialog({ kind: "new-session", provider: "worktree" }) },
  { id: "session.new-feature-owner", title: "New feature owner…", group: "Session", keywords: ["feature", "team", "specialists", "product owner", "orchestrator"], run: () => st().openDialog({ kind: "new-session", featureOwner: true }) },
  {
    id: "session.new-terminal",
    title: "New terminal here",
    group: "Session",
    run: async () => {
      const here = selectSelected(st());
      const cwd = (here && folderOf(here)) || st().settings.defaultCwd || (await client().home()) || "/";
      const s = await client().createSession({ provider: "terminal", cwd, workspace: activeWorkspaceId(st()) });
      st().select(s.id);
      setFocus("main");
    },
  },
  { id: "session.next", title: "Next session", group: "Session", run: () => moveSession(1) },
  { id: "session.prev", title: "Previous session", group: "Session", run: () => moveSession(-1) },
  {
    id: "session.select-nth",
    title: "Select session by number",
    group: "Session",
    hidden: true,
    run: (n) => {
      const list = visible();
      const idx = Number(n) - 1;
      if (list[idx]) st().select(list[idx].id);
    },
  },
  { id: "session.move-up", title: "Move session up", group: "Session", when: "hasSelection", run: () => st().moveSessionBy(selected().id, -1) },
  { id: "session.move-down", title: "Move session down", group: "Session", when: "hasSelection", run: () => st().moveSessionBy(selected().id, 1) },
  { id: "session.clear-notices", title: "Clear warnings in this session", group: "Session", when: "hasSelection", run: async () => { await client().clearNotices(selected().id); } },
  { id: "session.clear-all-notices", title: "Clear warnings in all sessions", group: "Session", run: async () => { await client().clearNotices(); st().toast("Cleared warnings in all sessions"); } },
  { id: "session.fork", title: "Fork session", group: "Session", when: "hasSelection", run: async () => { const s = await client().fork(selected().id); st().select(s.id); } },
  { id: "session.rename", title: "Rename session…", group: "Session", when: "hasSelection", run: () => st().openDialog({ kind: "rename", sessionId: selected().id }) },
  { id: "session.system-prompt", title: "Session system prompt…", group: "Session", keywords: ["instructions"], when: "hasSelection", run: () => st().openDialog({ kind: "system-prompt", sessionId: selected().id }) },
  { id: "session.full-system-prompt", title: "Show full system prompt…", group: "Session", keywords: ["instructions", "effective prompt", "orchestrator prompt"], when: "hasSelection", run: () => st().openDialog({ kind: "system-prompt", sessionId: selected().id, view: "full" }) },
  {
    id: "session.toggle-orchestrator",
    title: "Make orchestrator / regular session",
    group: "Session",
    keywords: ["orchestrator", "workers", "multi-agent"],
    when: "hasSelection",
    run: async () => {
      const s = selected();
      if (s.provider === "terminal") return st().toast("Terminal sessions cannot orchestrate", "error");
      if (s.folderless) return st().toast(`“${s.title}” belongs to no folder, so it stays an orchestrator`, "error");
      const updated = await client().setOrchestrator(s.id, !s.orchestrator);
      st().toast(updated.orchestrator ? `“${s.title}” is an orchestrator from its next message` : `“${s.title}” is a regular session again; its workers are on their own`);
    },
  },
  { id: "orchestrator.workers", title: "Show the orchestrator's workers and their threads", group: "Session", keywords: ["orchestrator", "workers", "conversation"], when: "orchestrator", run: () => openWorkerThread(selected().id) },
  { id: "orchestrator.chat", title: "Show the orchestrator's chat", group: "Session", keywords: ["orchestrator", "chat"], when: "orchestrator", run: () => closeWorkerThreads(selected().id) },
  { id: "orchestrator.team", title: "Show the feature owner's team: members, meetings, one-on-ones, decisions", group: "Session", keywords: ["feature", "team", "meeting", "one-on-one", "decisions", "specialists"], when: "featureOwner", run: () => openTeam(selected().id) },
  {
    id: "orchestrator.thread",
    title: "Show this worker's thread with its orchestrator",
    group: "Session",
    keywords: ["orchestrator", "worker", "conversation"],
    when: "worker",
    run: () => {
      const s = selected();
      if (s.orchestrator_id) openWorkerThread(s.orchestrator_id, s.id);
    },
  },
  { id: "session.plan.toggle", title: "Show / hide session plan", group: "Session", when: "hasSelection", run: () => {
    const id = selected().id;
    const open = !st().inspectorOpen || !(usePlanViews.getState().views[id]?.open ?? true);
    setPlanView(id, { open });
    st().setInspectorOpen(true);
  } },
  { id: "session.group", title: "Set session group…", group: "Session", when: "hasSelection", run: () => st().openDialog({ kind: "group", sessionId: selected().id }) },
  { id: "session.pin", title: "Pin / unpin session", group: "Session", when: "hasSelection", run: async () => { const s = selected(); await client().setPinned(s.id, !s.pinned); } },
  {
    id: "session.archive",
    title: "Archive / unarchive session",
    group: "Session",
    when: "hasSelection",
    run: async () => {
      const s = selected();
      await client().setArchived(s.id, !s.archived);
      if (!s.archived) st().toast(`Archived “${s.title}”`);
    },
  },
  { id: "session.stop", title: "Stop session process (keep resumable)", group: "Session", when: "hasSelection", run: async () => { await client().stop(selected().id); } },
  { id: "session.restart", title: "Restart terminal session", group: "Session", when: "hasSelection,mode:terminal", run: async () => { await client().restart(selected().id); setFocus("main"); } },
  {
    id: "session.delete",
    title: "Delete session…",
    group: "Session",
    when: "hasSelection",
    run: () => {
      const s = selected();
      // The daemon deletes an orchestrator's workers with it, and theirs.
      const workers = workersUnder(s.id, st().sessions).length;
      const along = workers === 1 ? "the worker session it started" : `the ${workers} worker sessions it started`;
      const doIt = async () => {
        await client().deleteSession(s.id, false);
        st().toast(workers ? `Deleted “${s.title}” and ${along}` : `Deleted “${s.title}”`);
      };
      if (!st().settings.confirmDelete) return doIt();
      const message = workers
        ? `Delete “${s.title}”, ${along} and their history? The providers' own transcripts and the workers' worktrees are kept.`
        : `Delete “${s.title}” and its history? The provider's own transcript is kept.`;
      st().openDialog({ kind: "confirm", title: workers ? "Delete orchestrator and workers" : "Delete session", message, danger: true, onConfirm: () => void doIt() });
    },
  },
  {
    id: "session.toggle-mode",
    title: "Toggle terminal / structured mode",
    group: "Session",
    // An orchestrator left in terminal mode can still go back.
    when: "hasSelection,!modeLocked,provider:claude|codex",
    run: async () => {
      const s = selected();
      const mode: SessionMode = s.mode === "terminal" ? "structured" : "terminal";
      if (s.orchestrator && mode === "terminal") return orchestratorsStayStructured();
      await client().switchMode(s.id, mode);
      setFocus("main");
    },
  },
  { id: "session.mode-terminal", title: "Switch to terminal mode", group: "Session", when: "hasSelection,!orchestrator,mode:structured,provider:claude|codex", run: async () => { if (selected().orchestrator) return orchestratorsStayStructured(); await client().switchMode(selected().id, "terminal"); setFocus("main"); } },
  { id: "session.mode-structured", title: "Switch to structured mode", group: "Session", when: "hasSelection,mode:terminal,provider:claude|codex", run: async () => { await client().switchMode(selected().id, "structured"); setFocus("main"); } },
  { id: "session.interrupt", title: "Interrupt running turn", group: "Session", when: "hasSelection", run: async () => { await client().interrupt(selected().id); } },
  { id: "session.compact", title: "Compact context", group: "Session", when: "hasSelection,mode:structured,provider:claude|codex", run: async () => { await client().action(selected().id, "compact"); st().toast("Compaction requested"); } },
  { id: "session.review", title: "Start code review (Codex)", group: "Session", when: "hasSelection,provider:codex", run: async () => { await client().action(selected().id, "review"); } },
  { id: "session.pick-model", title: "Change model…", group: "Session", when: "hasSelection,mode:structured", run: () => st().openDialog({ kind: "models", sessionId: selected().id }) },
  { id: "session.pick-effort", title: "Change effort…", group: "Session", when: "hasSelection,mode:structured", run: () => st().openDialog({ kind: "effort", sessionId: selected().id }) },
  { id: "session.pick-permission", title: "Change permission mode…", group: "Session", when: "hasSelection,mode:structured", run: () => st().openDialog({ kind: "permission", sessionId: selected().id }) },
  { id: "session.pick-sandbox", title: "Change sandbox mode…", group: "Session", when: "hasSelection,provider:codex", run: () => st().openDialog({ kind: "sandbox", sessionId: selected().id }) },
  {
    id: "session.open-window",
    title: "Open session in new window",
    group: "Session",
    when: "hasSelection",
    run: async () => {
      const s = selected();
      if (isTauri()) {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("open_session_window", { sessionId: s.id });
      } else {
        window.open(`${location.pathname}?session=${s.id}&window=session`, "_blank");
      }
    },
  },
  { id: "session.copy-id", title: "Copy session id", group: "Session", when: "hasSelection", run: async () => { await navigator.clipboard.writeText(selected().id); st().toast("Session id copied"); } },
  { id: "session.copy-cwd", title: "Copy working directory", group: "Session", when: "hasSelection,hasFolder", run: async () => { const cwd = folderOf(selected()); if (cwd === null) return st().toast("This orchestrator belongs to no folder", "warn"); await navigator.clipboard.writeText(cwd); st().toast("Path copied"); } },
  // approvals
  { id: "approval.accept-oldest", title: "Accept oldest pending approval", group: "Approvals", when: "pending", run: () => respondOldest("accept") },
  { id: "approval.accept-session-oldest", title: "Accept oldest approval for the session", group: "Approvals", when: "pending", run: () => respondOldest("accept_for_session") },
  { id: "approval.decline-oldest", title: "Decline oldest pending approval", group: "Approvals", when: "pending", run: () => respondOldest("decline") },
  { id: "approval.edit-oldest", title: "Edit oldest pending approval", group: "Approvals", when: "pending", hidden: true, run: () => respondOldest("edit_input") },
  // daemon
  {
    id: "daemon.restart",
    title: "Restart daemon (sessions are resumed)",
    group: "Aura",
    run: async () => {
      if (!isTauri()) throw new Error("only available in the desktop app");
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("restart_daemon");
      location.reload();
    },
  },
  { id: "app.reload", title: "Reload UI", group: "Aura", run: () => location.reload() },
  // workspaces
  { id: "workspace.switch", title: "Workspace: Switch…", group: "Workspace", keywords: ["workspace", "switch"], run: () => openWorkspaceMenu() },
  {
    id: "workspace.go-nth",
    title: "Workspace: go to by number",
    group: "Workspace",
    hidden: true,
    run: (n) => {
      const w = st().workspaces[Number(n) - 1];
      if (w) st().switchWorkspace(w.id);
    },
  },
  { id: "workspace.new", title: "Workspace: New…", group: "Workspace", keywords: ["create workspace"], run: () => st().openDialog({ kind: "workspace-edit" }) },
  { id: "workspace.rename", title: "Workspace: Rename…", group: "Workspace", run: () => { const id = activeWorkspaceId(st()); if (id) st().openDialog({ kind: "workspace-edit", id }); } },
  { id: "workspace.delete", title: "Workspace: Delete…", group: "Workspace", keywords: ["remove workspace"], run: () => { const id = activeWorkspaceId(st()); if (id) confirmDeleteWorkspace(id); } },
  { id: "workspace.gather", title: "Workspace: Move sessions here…", group: "Workspace", keywords: ["move", "bring"], run: () => st().openDialog({ kind: "workspace-gather" }) },
  {
    id: "session.move-workspace",
    title: "Move to workspace…",
    group: "Workspace",
    keywords: ["workspace", "move session"],
    when: "hasSelection",
    run: () => {
      const s = selected();
      // Orchestras stay whole: a worker goes where its orchestrator goes.
      if (s.orchestrator_id && st().sessions[s.orchestrator_id]) return st().toast("Workers stay with their orchestrator. Move the orchestrator.", "warn");
      st().openDialog({ kind: "workspace-move", sessionId: s.id });
    },
  },
  { id: "workers.cleanup", title: "Clean up worker sessions…", group: "Workspace", keywords: ["delete workers", "bulk delete", "cleanup"], run: () => st().openDialog({ kind: "workers-cleanup", scope: "workspace" }) },
  { id: "git.worktree-cleanup", title: "Clean up worktrees…", group: "Workspace", keywords: ["git", "remove worktrees", "cleanup"], run: () => {
    const s = st();
    const current = s.selectedId ? s.sessions[s.selectedId] : undefined;
    s.openDialog({ kind: "worktree-cleanup", cwd: current?.worktree?.repo_root ?? (current ? folderOf(current) ?? undefined : undefined) });
  } },
  {
    id: "workers.cleanup-orchestrator",
    title: "Clean up this orchestrator's workers…",
    group: "Workspace",
    keywords: ["delete workers", "cleanup"],
    when: "hasSelection,orchestrator,hasWorkers",
    run: () => st().openDialog({ kind: "workers-cleanup", orchestratorId: selected().id }),
  },
];

export function registerCoreCommands() {
  return registerCommands(coreCommands);
}
