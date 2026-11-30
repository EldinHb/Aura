/**
 * Loads mods' UI halves into this window and gives each its `ctx` (the UiApi
 * of packages/mod-sdk/src/ui.ts). A UI half is fetched from a daemon, imported
 * from a blob: URL, and activated; unloading it disposes everything it
 * registered.
 *
 * One set of instances per computer (docs/design/remote-mods.md §7): this
 * computer's mods (`mods.list` / `mods.ui_source`), and for each connected
 * paired computer the mods it offers (`mods.remote_list` / `mods.remote_ui`),
 * loaded in the background so their inbox items and notifications arrive while
 * another computer is shown. A remote's window code runs only once the user
 * trusts that exact code (§6, see `mayLoad`). Each instance is its own blob:
 * module, so a mod's module state is per computer.
 */
import { create } from "zustand";
import { useEffect } from "react";
import { LOCAL, useStore, selectLocalClient } from "../state/store";
import { closeModTabsEverywhere, computerName, localName, onRemoteClientsChange, remoteClientsNow, switchComputer, useComputers } from "../state/computers";
import { onOpenSessionsChange, openSessionIds } from "./openSessions";
import { openModView } from "./views";
import { registerCommand, runCommand, type Command } from "../lib/commands";
import { desktopNotify, onModNotificationClick } from "../lib/notify";
import { RpcError, type RpcClient } from "../lib/rpc";
import { needsPairing, remotesApi } from "../lib/remoteComputers";
import type { Session } from "../gen";
import {
  clearModContext,
  displayedComputer,
  entryKey,
  isFallback,
  onResolutionChange,
  setInstanceLive,
  setModContext,
  setShownComputer,
  setTabBadge,
  shownComputer,
  sidebarTabKey,
  slots,
  type InboxItem,
  type Registry,
} from "./registry";
import { installHostModules } from "./host";
import { showSidebarModTab } from "./sidebarTabs";
import { useModInbox, type ModInboxEntry } from "./inbox";
import { reportModUiError } from "./report";
import { openApprovalPrompt } from "./ApprovalDialog";

export { useModInbox };

/** A mod's `remote` section: what paired computers may use (docs/design/remote-mods.md §2). */
export type RemoteSpec = { rpc: string[]; events: string[]; settings: string[]; inbox: boolean; notify: boolean };

export type ModStatus = { state: "stopped" | "disabled" | "needs_approval" | "starting" | "running" | "failed"; error?: string };
export type ModSetting = { key: string; type: string; label: string; description?: string; default?: unknown; options?: Array<{ value: string; label: string }> };
export type ModInfo = {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  source: "bundled" | "user" | "dev";
  dir: string;
  status: ModStatus;
  enabled: boolean;
  approved: boolean;
  hasUi: boolean;
  hasDaemon: boolean;
  permissions: Record<string, unknown>;
  dependsOn: Record<string, string>;
  settings: ModSetting[];
  settingValues: Record<string, unknown>;
  broken?: boolean;
  /** Where ui.js does not parse (from the daemon's check), as "ui.js:3:10: SyntaxError: …". */
  uiError?: string | null;
  /** Why the files on disk were not loaded; the previous version keeps running. */
  reloadError?: string | null;
  /** The manifest's `remote` section; null when the mod never offers itself to paired computers. */
  remote?: RemoteSpec | null;
  /** The user let paired computers use it (Settings › Mods). */
  remoteEnabled?: boolean;
  /** What paired computers may use now: the manifest's section within what the user allowed. */
  remoteGranted?: RemoteSpec | null;
  /** An update asks for more than the user allowed; the rest keeps working. */
  remoteNeedsReview?: boolean;
  /** SHA-256 of its window code (ui.js ‖ 0x00 ‖ ui.css), hex. */
  uiSha256?: string | null;
  /** Its folder, version and `remote` section, as one token: consent is given for this revision. */
  remoteRevision?: string | null;
};

/** A mod a paired computer offers (`mods.remote_list`). */
export type RemoteModInfo = {
  id: string;
  name: string;
  version: string;
  description?: string;
  source: "bundled" | "user" | "dev";
  hasUi: boolean;
  uiSha256: string | null;
  /** What this window may use of it. */
  remote: RemoteSpec;
  settings: ModSetting[];
  /** Only the settings in `remote.settings`; read-only here. */
  settingValues: Record<string, unknown>;
};

/** A paired computer's mods as this window has them. */
export type RemoteMods = {
  mods: RemoteModInfo[];
  /** Offered mods whose window code waits for the user's trust: mod id → the hash it would be trusted at. */
  waiting: Record<string, string>;
  uiErrors: Record<string, string>;
  loaded: string[];
  /** Mods whose trust was taken back while their code had run: only reloading the window clears what it left. */
  untrusted: string[];
};

/** What a mod passes to a `ctx.ui.*` slot: the slot's item plus its id. */
type Def<R> = R extends Registry<infer T> ? T & { id: string; order?: number } : never;

type Loaded = { version: string; rev: number; js: string; css: string | null; dispose: () => void; uiError?: string };

/**
 * `e` as "ui.js:12:5: TypeError: …": the first place in its stack that is in
 * the mod's file (a blob: URL, as the browser names it), when the browser
 * gives one. A syntax error found while importing often has none; the
 * daemon's own check of ui.js reports those with their place.
 */
export function locateUiError(e: unknown, file = "ui.js"): string {
  const err = e instanceof Error ? e : new Error(String(e));
  const text = `${err.name}: ${err.message}`;
  const at = (err.stack ?? "").match(/blob:[^\s)]*?:(\d+):(\d+)/);
  return at ? `${file}:${at[1]}:${at[2]}: ${text}` : text;
}

/** `mods`, `uiErrors`, `loaded`: this computer's. `remotes`: each connected paired computer's. */
export const useMods = create<{ mods: ModInfo[]; uiErrors: Record<string, string>; loaded: string[]; remotes: Record<string, RemoteMods> }>(() => ({
  mods: [],
  uiErrors: {},
  loaded: [],
  remotes: {},
}));

const emptyRemote = (): RemoteMods => ({ mods: [], waiting: {}, uiErrors: {}, loaded: [], untrusted: [] });

function putRemote(computer: string, f: (r: RemoteMods) => Partial<RemoteMods>) {
  useMods.setState((s) => {
    const cur = s.remotes[computer] ?? emptyRemote();
    return { remotes: { ...s.remotes, [computer]: { ...cur, ...f(cur) } } };
  });
}

// ---- trust (§6) ------------------------------------------------------------

/** Lowercase hex SHA-256 of `js` ‖ 0x00 ‖ `css` (nothing after the 0x00 without CSS): the daemon's `uiSha256`. */
export async function uiSha256(js: string, css: string | null): Promise<string> {
  const enc = new TextEncoder();
  const a = enc.encode(js);
  const b = enc.encode(css ?? "");
  const bytes = new Uint8Array(a.length + 1 + b.length);
  bytes.set(a, 0);
  bytes[a.length] = 0;
  bytes.set(b, a.length + 1);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether window code hashing to `sha256` may run here for a remote's mod: it is
 * the same code as this computer's bundled copy of that mod (nothing new runs), or
 * the code the user approved for that computer and mod.
 */
export function mayLoad(sha256: string | null | undefined, localBundled: string | null | undefined, approved: string | null | undefined): boolean {
  if (!sha256) return false;
  return sha256 === localBundled || sha256 === approved;
}

/** This computer's bundled copy's hash of mod `id`, if it has one. */
function bundledHash(id: string): string | null {
  return useMods.getState().mods.find((m) => m.id === id && m.source === "bundled")?.uiSha256 ?? null;
}

function approvedHash(computer: string, id: string): string | null {
  return useComputers.getState().remotes.find((r) => r.id === computer)?.modTrust?.[id] ?? null;
}

// ---- instances -------------------------------------------------------------

/** One computer's instances: its client, its loaded UI halves and their setting listeners. */
type Host = {
  computer: string;
  remote: boolean;
  client: () => RpcClient | null;
  loaded: Map<string, Loaded>;
  settingListeners: Map<string, Set<(key: string, value: unknown) => void>>;
  syncing: Promise<void> | null;
  again: boolean;
  /** Stops following the client's notifications and state. */
  stop: () => void;
  /** Which start of this computer's instances it is; a later start (or a stop) makes it stale. */
  generation: number;
};

const hosts = new Map<string, Host>();
/** Per computer, bumped by every start and stop of its instances. */
const generations = new Map<string, number>();

function nextGeneration(computer: string): number {
  const g = (generations.get(computer) ?? 0) + 1;
  generations.set(computer, g);
  return g;
}

/**
 * Whether `h` is still its computer's current set of instances. Checked after every await:
 * an answer that arrives after the computer was revoked, removed or paired again changes nothing.
 */
function current(h: Host): boolean {
  return hosts.get(h.computer) === h && generations.get(h.computer) === h.generation;
}

function hostClient(h: Host): RpcClient {
  const c = h.client();
  if (!c) throw new Error(h.remote ? `${computerName(h.computer)} is not connected` : "Aura is not connected to its daemon");
  return c;
}

/** An RPC error from a mod as the mod threw it: its string code and data. */
function modError(e: unknown): Error {
  if (e instanceof RpcError && e.data && typeof e.data === "object") {
    const d = e.data as { code?: string; data?: unknown };
    const err = new Error(e.message) as Error & { code?: string; data?: unknown };
    err.code = d.code;
    if (d.data !== undefined && d.data !== null) err.data = d.data;
    return err;
  }
  return e instanceof Error ? e : new Error(String(e));
}

function callMod<T>(h: Host, modId: string, name: string, params?: unknown): Promise<T> {
  let c: RpcClient;
  try {
    c = hostClient(h);
  } catch (e) {
    return Promise.reject(e);
  }
  return c.call<T>(`mod.${modId}.${name}`, params ?? {}).catch((e) => {
    throw modError(e);
  });
}

// ---- commands: one entry per id, run by the displayed instance ------------

type ModCommand = Command & { modId: string };
/** command id → computer → that instance's command. */
const modCommands = new Map<string, Map<string, ModCommand>>();
const shownCommands = new Map<string, () => void>();

/**
 * Put in the command registry, for command `id`, the displayed instance's (§7): the shown
 * computer's when it has the mod, else this computer's, titled as this computer's under a
 * remote. Its `run` is that instance's, so a key pressed or a palette row picked runs where
 * it was displayed then.
 */
function showCommand(id: string) {
  shownCommands.get(id)?.();
  shownCommands.delete(id);
  const per = modCommands.get(id);
  if (!per?.size) return;
  const any = per.values().next().value as ModCommand;
  const computer = displayedComputer(any.modId);
  const cmd = per.get(computer);
  if (!cmd) return;
  const { modId, ...plain } = cmd;
  const title = isFallback(computer, modId) ? `${cmd.title} · ${localName()}` : cmd.title;
  shownCommands.set(id, registerCommand({ ...plain, title }));
}

function addModCommand(computer: string, cmd: ModCommand): () => void {
  const per = modCommands.get(cmd.id) ?? new Map<string, ModCommand>();
  per.set(computer, cmd);
  modCommands.set(cmd.id, per);
  showCommand(cmd.id);
  return () => {
    if (per.get(computer) !== cmd) return;
    per.delete(computer);
    if (!per.size) modCommands.delete(cmd.id);
    showCommand(cmd.id);
  };
}

onResolutionChange(() => {
  for (const id of [...modCommands.keys()]) showCommand(id);
});

// ---- ctx -------------------------------------------------------------------

type Info = { id: string; name: string; version: string };

function makeCtx(h: Host, info: Info, track: (d: () => void) => () => void) {
  const id = info.id;
  const { computer, remote } = h;
  const reg = <T,>(r: Registry<T>, key: string, item: T & { order?: number }) => track(r.register(id, key, item, computer));
  let seq = 0;
  const badgeKeys = new Set<string>();
  // A remote's instance keeps its own storage, apart from this computer's instance of the same mod.
  const storageKey = (k: string) => (remote ? `aura.mod.${id}@${computer}.${k}` : `aura.mod.${id}.${k}`);
  const onNote = (method: string, fn: (p: unknown) => void) =>
    track(
      hostClient(h).onNotification((m, p) => {
        if (m === method) {
          try {
            fn(p);
          } catch (e) {
            console.error(`[mod ${id}@${computer}] ${method} listener failed`, e);
          }
        }
      }),
    );
  const shownHere = () => useStore.getState().computer === computer;
  // This computer's instance while a remote is shown: whatever of it shows (a fallback section, a view tab bound to it) is not the shown computer's.
  const fallback = () => !remote && shownComputer() !== LOCAL;
  const describe = () => ({ id: computer, name: computerName(computer), remote, fallback: fallback() });
  const settingValues = () =>
    (remote ? useMods.getState().remotes[computer]?.mods.find((m) => m.id === id) : useMods.getState().mods.find((m) => m.id === id))?.settingValues ?? {};
  const ownsView = (v: { modId: string; computer?: string } | null) => !!v && v.modId === id && (v.computer ?? LOCAL) === computer;
  return {
    mod: { id, version: info.version },
    get computer() {
      return describe();
    },
    onComputerChange(fn: (c: ReturnType<typeof describe>) => void) {
      let last = describe().fallback;
      return track(
        onResolutionChange(() => {
          const now = describe();
          if (now.fallback === last) return;
          last = now.fallback;
          fn(now);
        }),
      );
    },
    rpc: <T,>(name: string, params?: unknown) => callMod<T>(h, id, name, params),
    call: <T,>(modId: string, name: string, params?: unknown) => callMod<T>(h, modId, name, params),
    on: (name: string, fn: (p: unknown) => void) => onNote(`mod.${id}.${name}`, fn),
    onMod: (modId: string, name: string, fn: (p: unknown) => void) => onNote(`mod.${modId}.${name}`, fn),
    onConnection: (fn: (s: "open" | "closed" | "connecting") => void) => track(hostClient(h).onState((s) => fn(s as "open" | "closed" | "connecting"))),
    client: { call: <T,>(method: string, params?: unknown) => hostClient(h).call<T>(method, params ?? {}) },
    storage: {
      get<T>(key: string): T | undefined {
        try {
          const raw = localStorage.getItem(storageKey(key));
          return raw === null ? undefined : (JSON.parse(raw) as T);
        } catch {
          return undefined;
        }
      },
      set(key: string, value: unknown) {
        try {
          localStorage.setItem(storageKey(key), JSON.stringify(value));
        } catch {
          /* storage full or unavailable */
        }
      },
      delete(key: string) {
        try {
          localStorage.removeItem(storageKey(key));
        } catch {
          /* ignore */
        }
      },
    },
    settings: {
      get: <T,>(key: string) => settingValues()[key] as T,
      set: (key: string, value: unknown) =>
        remote
          ? Promise.reject(new Error(`This setting belongs to ${computerName(computer)}: change it on ${computerName(computer)}`))
          : hostClient(h).call<void>("mods.settings.set", { id, key, value }),
      onChange(fn: (key: string, value: unknown) => void) {
        const set = h.settingListeners.get(id) ?? new Set();
        set.add(fn);
        h.settingListeners.set(id, set);
        return track(() => set.delete(fn));
      },
    },
    // The sessions open in this window are the shown computer's: none for another computer's instance.
    sessions: {
      open: () => (shownHere() ? openSessionIds() : []),
      onOpenChange: (fn: (ids: string[]) => void) => track(onOpenSessionsChange((ids) => fn(shownHere() ? ids : []))),
    },
    commands: {
      register(cmd: { id: string; title: string; group: string; keywords?: string[]; when?: string; hidden?: boolean; run: (arg?: unknown) => void | Promise<void> }) {
        const full = cmd.id.startsWith(`${id}.`) ? cmd.id : `${id}.${cmd.id}`;
        return track(addModCommand(computer, { ...cmd, id: full, modId: id }));
      },
      run: (cmdId: string, arg?: unknown) => runCommand(cmdId, arg),
    },
    keys: {
      bind: (binding: { keys: string; command: string; when?: string; arg?: unknown; label?: string }) => reg(slots.keybinding, `k${seq++}`, { binding }),
      group: (prefix: string, label: string) => reg(slots.keyGroup, `g${seq++}`, { prefix, label }),
    },
    context: { set: (key: string, value: unknown) => setModContext(`mod.${id}.${key}`, value, computer) },
    ui: {
      sidebarSection: (d: Def<typeof slots.sidebarSection>) => reg(slots.sidebarSection, d.id, d),
      sidebarTab: (d: Def<typeof slots.sidebarTab>) => reg(slots.sidebarTab, d.id, d),
      setSidebarTabBadge: (tabId: string, value: number | string | null, label?: string) => {
        const key = entryKey(computer, id, tabId);
        // Cleared with the rest of the instance when it unloads.
        if (!badgeKeys.has(key)) {
          badgeKeys.add(key);
          track(() => setTabBadge(key, null));
        }
        setTabBadge(key, value === null || value === "" ? null : { value, ...(label ? { label } : {}) });
      },
      showSidebarTab: (tabId: string) => showSidebarModTab(sidebarTabKey(id, tabId)),
      inspectorSection: (d: Def<typeof slots.inspectorSection>) => reg(slots.inspectorSection, d.id, d),
      sessionRowChips: (d: Def<typeof slots.sessionRowChips>) => reg(slots.sessionRowChips, d.id, d),
      branchDecoration: (d: Def<typeof slots.branchDecoration>) => reg(slots.branchDecoration, d.id, d),
      statusBarItem: (d: Def<typeof slots.statusBarItem>) => reg(slots.statusBarItem, d.id, d),
      settingsTab: (d: Def<typeof slots.settingsTab>) => reg(slots.settingsTab, d.id, d),
      newSessionField: (d: Def<typeof slots.newSessionField>) => reg(slots.newSessionField, d.id, d),
      inboxRenderer: (d: Def<typeof slots.inboxRenderer>) => reg(slots.inboxRenderer, "inbox", d),
      transcriptLinks: (d: Def<typeof slots.transcriptLinks>) => reg(slots.transcriptLinks, d.id, d),
      view: (d: Def<typeof slots.view>) => reg(slots.view, d.id, d),
      dialog: (d: Def<typeof slots.dialog>) => reg(slots.dialog, d.id, d),
    },
    openView: (viewId: string, props?: unknown, opts?: { preview?: boolean }) => openModView(id, viewId, props, opts, remote ? computer : undefined),
    closeView: () => {
      if (ownsView(useStore.getState().modView)) useStore.getState().closeModView();
    },
    activeView: () => {
      const v = useStore.getState().modView;
      return v && ownsView(v) ? { id: v.id, props: v.props } : null;
    },
    openDialog: (dialogId: string, props?: unknown) =>
      useStore.getState().openDialog({ kind: "mod", modId: id, id: dialogId, props, ...(remote ? { computer } : {}) }),
    window: (new URLSearchParams(location.search).get("window") === "session" ? "session" : "main") as "main" | "session",
    notify: (title: string, body?: string, target?: unknown) =>
      void desktopNotify(
        remote ? `${info.name} on ${computerName(computer)}: ${title}` : title,
        body ?? "",
        target === undefined || target === null ? undefined : { __mod: id, __computer: computer, target },
      ),
    toast: (message: string, level?: "info" | "warn" | "error") => useStore.getState().toast(message, level),
    // A fallback instance (this computer's, under a remote) says whose it is before the user confirms.
    confirm: (o: { title: string; message: string; danger?: boolean }) =>
      new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (v: boolean) => {
          if (!done) {
            done = true;
            off();
            resolve(v);
          }
        };
        const title = fallback() ? `${o.title} (${localName()})` : o.title;
        useStore.getState().openDialog({ kind: "confirm", title, message: o.message, danger: o.danger, onConfirm: () => finish(true) });
        const opened = useStore.getState().dialog;
        const off = useStore.subscribe((s) => {
          if (s.dialog !== opened) finish(false);
        });
      }),
    onNotificationClick: (fn: (target: unknown) => void) => reg(slots.notificationClick, `n${seq++}`, { handle: fn }),
    suppressTurnToast: (fn: (s: Session) => boolean) => reg(slots.turnToastFilter, `t${seq++}`, { suppress: fn }),
  };
}

// ---- loading ---------------------------------------------------------------

type Source = { js: string | null; css: string | null; version: string; rev?: number };

function setUiError(h: Host, id: string, error: string | null) {
  if (!current(h)) return;
  const patch = (errs: Record<string, string>) => {
    const { [id]: _gone, ...rest } = errs;
    void _gone;
    return error === null ? rest : { ...rest, [id]: error };
  };
  if (h.remote) putRemote(h.computer, (r) => ({ uiErrors: patch(r.uiErrors) }));
  else useMods.setState((s) => ({ uiErrors: patch(s.uiErrors) }));
}

function publishLoaded(h: Host) {
  if (!current(h)) return;
  const loaded = [...h.loaded.keys()];
  if (h.remote) putRemote(h.computer, () => ({ loaded }));
  else useMods.setState({ loaded });
}

async function load(h: Host, info: Info, src: Source) {
  if (!current(h)) return;
  const rev = src.rev ?? 0;
  const old = h.loaded.get(info.id);
  // The daemon bumps `rev` when the UI half must load again (mod.json changed, an explicit reload).
  if (old && old.js === src.js && old.css === src.css && old.rev === rev) return;
  // A new version takes over the old one's tabs.
  if (old) unload(h, info.id, false);
  if (!src.js) return;
  const disposers: Array<() => void> = [];
  const track = (d: () => void) => {
    disposers.push(d);
    return () => {
      const i = disposers.indexOf(d);
      if (i >= 0) disposers.splice(i, 1);
      d();
    };
  };
  let style: HTMLStyleElement | null = null;
  if (src.css) {
    style = document.createElement("style");
    style.dataset.mod = info.id;
    if (h.remote) style.dataset.computer = h.computer;
    style.textContent = src.css;
    document.head.appendChild(style);
  }
  const entry: Loaded = {
    version: src.version,
    rev,
    js: src.js,
    css: src.css,
    dispose: () => {
      for (const d of disposers.splice(0).reverse()) {
        try {
          d();
        } catch (e) {
          console.error(`[mod ${info.id}@${h.computer}] dispose failed`, e);
        }
      }
      clearModContext(info.id, h.computer);
      style?.remove();
    },
  };
  h.loaded.set(info.id, entry);
  try {
    const module = await importUi(src.js);
    // Stopped, unloaded or replaced while importing: its code never activates.
    if (!current(h) || h.loaded.get(info.id) !== entry) {
      if (h.loaded.get(info.id) === entry) h.loaded.delete(info.id);
      entry.dispose();
      return;
    }
    const activate = module.default;
    if (typeof activate !== "function") throw new Error("ui.js must default-export activate(ctx)");
    const deactivate = activate(makeCtx(h, info, track));
    if (typeof deactivate === "function") disposers.unshift(deactivate);
    setInstanceLive(h.computer, info.id, true);
    setUiError(h, info.id, null);
  } catch (e) {
    console.error(`[mod ${info.id}@${h.computer}] failed to load its UI`, e);
    const where = locateUiError(e);
    // The log is this computer's daemon's: a remote's mod's error stays in this window.
    if (!h.remote) reportModUiError(info.id, "ui.js failed to load", where);
    entry.dispose();
    h.loaded.delete(info.id);
    setUiError(h, info.id, where);
  } finally {
    publishLoaded(h);
  }
}

/** Import a UI half's code as a module of its own (a blob: URL each time, so each instance has its own module state). */
let importUi = async (js: string): Promise<{ default?: unknown }> => {
  const url = URL.createObjectURL(new Blob([js], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
};

/** `closeTabs`: the instance's tabs close too, unless it is being reloaded. */
function unload(h: Host, id: string, closeTabs = true) {
  const l = h.loaded.get(id);
  if (!l) return;
  l.dispose();
  h.loaded.delete(id);
  h.settingListeners.delete(id);
  setInstanceLive(h.computer, id, false);
  if (closeTabs) closeModTabsEverywhere(id, h.computer);
  const d = useStore.getState().dialog;
  if (d.kind === "mod" && d.modId === id && (d.computer ?? LOCAL) === h.computer) useStore.getState().closeDialog();
  publishLoaded(h);
}

/** Dependencies first, so a mod's UI can rely on the one it depends on. */
function dependencyOrder(list: ModInfo[]): ModInfo[] {
  return [...list].sort((a, b) => (a.dependsOn?.[b.id] ? 1 : b.dependsOn?.[a.id] ? -1 : 0));
}

async function syncLocal(h: Host) {
  let list: ModInfo[];
  try {
    list = await hostClient(h).call<ModInfo[]>("mods.list");
  } catch {
    return; // An older daemon without mods, or not connected.
  }
  if (!current(h)) return;
  useMods.setState({ mods: list });
  const wanted = new Set(list.filter((m) => m.hasUi && m.status?.state === "running").map((m) => m.id));
  for (const id of [...h.loaded.keys()]) if (!wanted.has(id)) unload(h, id);
  for (const m of dependencyOrder(list)) {
    if (!wanted.has(m.id) || !current(h)) continue;
    await hostClient(h)
      .call<Source>("mods.ui_source", { id: m.id })
      .then((src) => load(h, m, src))
      .catch((e) => console.error(`[mod ${m.id}]`, e));
  }
  // This computer's bundled hashes decide which remote mods load without asking.
  for (const r of hosts.values()) if (r.remote) void syncHost(r);
}

async function syncRemote(h: Host) {
  let list: RemoteModInfo[];
  try {
    list = await hostClient(h).call<RemoteModInfo[]>("mods.remote_list");
  } catch {
    // An older Aura there, not connected, or refused: nothing it offers is loaded.
    list = [];
  }
  if (!current(h)) return;
  const waiting: Record<string, string> = {};
  const trusted = new Map<string, RemoteModInfo>();
  for (const m of list) {
    if (!m.hasUi || !m.uiSha256) continue;
    if (mayLoad(m.uiSha256, bundledHash(m.id), approvedHash(h.computer, m.id))) trusted.set(m.id, m);
    else waiting[m.id] = m.uiSha256;
  }
  putRemote(h.computer, (r) => ({ mods: list, waiting, untrusted: r.untrusted.filter((id) => !trusted.has(id)) }));
  for (const id of [...h.loaded.keys()]) if (!trusted.has(id)) unload(h, id);
  for (const m of trusted.values()) {
    try {
      if (!current(h)) return;
      const src = await hostClient(h).call<Source & { uiSha256?: string | null }>("mods.remote_ui", { id: m.id });
      if (!current(h)) return;
      if (!src.js) continue;
      // What runs is what arrived: its own hash must be trusted, whatever the list said.
      const got = await uiSha256(src.js, src.css);
      if (!current(h)) return;
      if (!mayLoad(got, bundledHash(m.id), approvedHash(h.computer, m.id))) {
        unload(h, m.id);
        setUiError(h, m.id, `${computerName(h.computer)} sent other window code than the one trusted; not loaded`);
        continue;
      }
      await load(h, m, src);
    } catch (e) {
      console.error(`[mod ${m.id}@${h.computer}]`, e);
      setUiError(h, m.id, e instanceof Error ? e.message : String(e));
    }
  }
}

/** Bring computer `h`'s loaded UI halves in line with its daemon's. */
function syncHost(h: Host): Promise<void> {
  if (h.syncing) {
    h.again = true;
    return h.syncing;
  }
  h.syncing = (async () => {
    do {
      h.again = false;
      await (h.remote ? syncRemote(h) : syncLocal(h));
    } while (h.again);
  })().finally(() => {
    h.syncing = null;
  });
  return h.syncing;
}

/** Bring this computer's loaded UI halves in line with its daemon's running mods. */
export async function syncMods(): Promise<void> {
  const h = hosts.get(LOCAL);
  if (h) await syncHost(h);
}

/** Load the remote's mods again (after the user trusted one, say). */
export async function syncRemoteMods(computer: string): Promise<void> {
  const h = hosts.get(computer);
  if (h) await syncHost(h);
}

// ---- inbox -----------------------------------------------------------------

function putInbox(computer: string, items: ModInboxEntry[]) {
  useModInbox.setState((s) => ({ items: [...s.items.filter((e) => e.computer !== computer), ...items] }));
}

async function refreshInbox(h: Host) {
  try {
    const list = await hostClient(h).call<Array<{ modId: string; items: InboxItem[] }>>(h.remote ? "mods.remote_inbox" : "mods.inbox");
    // A late answer for a computer since revoked, removed or paired again.
    if (!current(h)) return;
    putInbox(h.computer, list.map((e) => ({ ...e, computer: h.computer })));
  } catch {
    /* an older daemon, or not connected */
  }
}

// ---- following each computer -----------------------------------------------

function onSettingChanged(h: Host, modId: string, key: string, value: unknown) {
  const apply = <M extends { id: string; settingValues: Record<string, unknown> }>(mods: M[]) =>
    mods.map((m) => (m.id === modId ? { ...m, settingValues: { ...m.settingValues, [key]: value } } : m));
  if (h.remote) putRemote(h.computer, (r) => ({ mods: apply(r.mods) }));
  else useMods.setState((s) => ({ mods: apply(s.mods) }));
  for (const fn of h.settingListeners.get(modId) ?? []) {
    try {
      fn(key, value);
    } catch (e) {
      console.error(e);
    }
  }
}

function notifyFrom(h: Host, p: { modId?: string; title?: unknown; body?: unknown; target?: unknown }) {
  const title = String(p.title ?? "");
  const target = p.target === undefined || p.target === null ? undefined : { __mod: p.modId, __computer: h.computer, target: p.target };
  if (!h.remote) return void desktopNotify(title, String(p.body ?? ""), target);
  const name = useMods.getState().remotes[h.computer]?.mods.find((m) => m.id === p.modId)?.name ?? p.modId ?? "A mod";
  void desktopNotify(`${name} on ${computerName(h.computer)}: ${title}`, String(p.body ?? ""), target);
}

function startHost(computer: string, client: () => RpcClient | null): Host {
  const h: Host = {
    computer,
    remote: computer !== LOCAL,
    client,
    loaded: new Map(),
    settingListeners: new Map(),
    syncing: null,
    again: false,
    stop: () => {},
    generation: nextGeneration(computer),
  };
  hosts.set(computer, h);
  const c = client();
  if (!c) return h;
  const offState = c.onState((s) => {
    if (s === "open") {
      void syncHost(h);
      void refreshInbox(h);
    }
  });
  const offNote = c.onNotification((method, params) => {
    const p = (params ?? {}) as { modId?: string; title?: unknown; body?: unknown; target?: unknown; key?: string; value?: unknown; kind?: string; id?: string };
    if (method === "approval.request" && !h.remote) {
      // `aura mods approve` / `aura themes approve`: the main window shows the prompt.
      if (new URLSearchParams(location.search).get("window") !== "session" && (p.kind === "mod" || p.kind === "theme") && p.id) openApprovalPrompt(p.kind, p.id);
    } else if (method === (h.remote ? "mods.remote_changed" : "mods.changed")) {
      void syncHost(h);
      void refreshInbox(h);
    } else if (method === "notifications.lagged") {
      void refreshInbox(h);
      if (h.remote) void syncHost(h);
    } else if (method === "mods.inbox.changed") void refreshInbox(h);
    else if (method === "mods.notify") notifyFrom(h, p);
    else if (method === "mods.settings.changed" && p.modId && p.key) onSettingChanged(h, p.modId, p.key, p.value);
  });
  h.stop = () => {
    offState();
    offNote();
  };
  if (c.state === "open") {
    void syncHost(h);
    void refreshInbox(h);
  }
  return h;
}

/** Stop computer `computer`'s instances: unloaded, their tabs closed, their inbox items gone. */
function stopHost(computer: string) {
  const h = hosts.get(computer);
  if (!h) return;
  h.stop();
  for (const id of [...h.loaded.keys()]) unload(h, id);
  hosts.delete(computer);
  // Whatever of it is still awaited (a list, a UI half, inbox items) is stale from now on.
  nextGeneration(computer);
  putInbox(computer, []);
  if (h.remote)
    useMods.setState((s) => {
      const { [computer]: _gone, ...rest } = s.remotes;
      void _gone;
      return { remotes: rest };
    });
}

/**
 * Follow the connected paired computers: an instance set for each that is connected and still
 * paired. `clients` / `onClients`: where the remote clients come from (state/computers.ts).
 */
function followRemotes(clients: () => Map<string, RpcClient> = remoteClientsNow, onClients: (f: () => void) => () => void = onRemoteClientsChange): () => void {
  const apply = () => {
    const now = clients();
    const remotes = useComputers.getState().remotes;
    for (const [id, client] of now) {
      const r = remotes.find((x) => x.id === id);
      const usable = !!r && !needsPairing(r.state);
      const h = hosts.get(id);
      // A new client (paired again) replaces the old one's instances.
      if (h && (!usable || h.client() !== client)) stopHost(id);
      if (usable && !hosts.has(id)) startHost(id, () => (clients().get(id) === client ? client : null));
    }
    for (const id of [...hosts.keys()]) if (id !== LOCAL && !now.has(id)) stopHost(id);
  };
  let trust = JSON.stringify(useComputers.getState().remotes.map((r) => [r.id, r.modTrust ?? {}]));
  const offComputers = useComputers.subscribe((s) => {
    apply();
    // A trust given or taken back (here or by removing the remote) changes what may load.
    const now = JSON.stringify(s.remotes.map((r) => [r.id, r.modTrust ?? {}]));
    if (now === trust) return;
    trust = now;
    for (const h of hosts.values()) if (h.remote) void syncHost(h);
  });
  const offClients = onClients(apply);
  apply();
  return () => {
    offComputers();
    offClients();
    for (const id of [...hosts.keys()]) if (id !== LOCAL) stopHost(id);
  };
}

/** A mod's notification was clicked: show its computer, then its instance handles the target. */
async function notificationClicked(modId: string, target: unknown, computer = LOCAL) {
  if (useStore.getState().computer !== computer) {
    try {
      await switchComputer(computer);
    } catch (e) {
      useStore.getState().toast(e instanceof Error ? e.message : String(e), "error");
      return;
    }
  }
  for (const h of slots.notificationClick.list()) if (h.modId === modId && h.computer === computer) h.handle(target);
}

/** Mount once at the app root: loads every computer's mods and follows changes. */
export function useModLoader() {
  const c = useStore(selectLocalClient);
  useEffect(() => {
    setShownComputer(useStore.getState().computer);
    return useStore.subscribe((s) => setShownComputer(s.computer));
  }, []);
  useEffect(() => {
    if (!c) return;
    installHostModules();
    onModNotificationClick((modId, target, computer) => void notificationClicked(modId, target, computer));
    startHost(LOCAL, () => selectLocalClient(useStore.getState()));
    const offRemotes = followRemotes();
    return () => {
      offRemotes();
      stopHost(LOCAL);
    };
  }, [c]);
}

/** The daemon's mod methods, for the settings page. */
export const modsApi = {
  enable: (id: string) => localCall("mods.enable", { id }),
  disable: (id: string) => localCall("mods.disable", { id }),
  approve: (id: string) => localCall("mods.approve", { id }),
  reload: (id: string) => localCall("mods.reload", { id }),
  rescan: () => localCall("mods.rescan", {}),
  logs: (id: string) => localCall<string[]>("mods.logs", { id }),
  /** The user's mods folder (and $AURA_MODS_DIR, when set). */
  dirs: () => localCall<{ user: string | null; dev: string | null }>("mods.dirs", {}),
  setSetting: (id: string, key: string, value: unknown) => localCall("mods.settings.set", { id, key, value }),
  /**
   * Let paired computers use the mod (or accept an update's grown list) with exactly the `spec`
   * the user was shown, for the mod `revision` it was shown for; the daemon refuses a stale one.
   * Turning it off needs neither.
   */
  setRemote: (id: string, enabled: boolean, consent?: { spec: RemoteSpec; revision: string }) =>
    localCall<ModInfo>("mods.remote_set", { id, enabled, ...(enabled && consent ? consent : {}) }),
};

function localCall<T = unknown>(method: string, params: unknown): Promise<T> {
  const c = selectLocalClient(useStore.getState());
  if (!c) return Promise.reject(new Error("Aura is not connected to its daemon"));
  return c.call<T>(method, params);
}

/** Take back the trust in remote `computer`'s mod `modId`: it unloads; what its code left in the window stays until a reload. */
export async function untrustRemoteMod(computer: string, modId: string) {
  await remotesApi.untrustMod(computer, modId);
  const h = hosts.get(computer);
  const ran = !!h?.loaded.has(modId);
  if (h) unload(h, modId);
  if (ran) putRemote(computer, (r) => ({ untrusted: [...new Set([...r.untrusted, modId])] }));
  if (h) await syncHost(h);
}

/**
 * Tests only: follow this computer through `local` and the paired computers through `remotes`
 * as `useModLoader` does, importing UI code with `importer`.
 */
export function startLoaderForTests(
  local: RpcClient,
  remotes: () => Map<string, RpcClient>,
  onRemotes: (f: () => void) => () => void,
  importer: (js: string) => Promise<{ default?: unknown }>,
): () => void {
  importUi = importer;
  startHost(LOCAL, () => local);
  const off = followRemotes(remotes, onRemotes);
  return () => {
    off();
    stopHost(LOCAL);
  };
}
