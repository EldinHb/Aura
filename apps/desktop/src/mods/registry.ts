/**
 * Registries mods contribute to: UI slots, keybindings, which-key labels and
 * `when` context. Core components render a slot with `useShownSlot(slots.x)`
 * (global slots) or `useComputerSlot(slots.x, computer)` (session-bound ones).
 * Everything a mod registers is removed again when the mod is unloaded.
 *
 * A mod can be loaded once per computer (docs/design/remote-mods.md §7): this
 * computer's instance and one per paired computer that offers it. Every entry
 * carries the computer of its instance. While computer C is shown, a global
 * slot shows, per mod, C's instance if C has one loaded, else this computer's
 * (a "fallback", attributed as this computer's wherever it shows).
 */
import { useMemo, useSyncExternalStore } from "react";
import type { ComponentType } from "react";
import type { Session } from "../gen";
import type { Binding } from "../lib/keymap";

/** This computer, as `state/store.ts` names it (`LOCAL`). */
export const LOCAL_COMPUTER = "local";

export type Entry<T> = T & { modId: string; computer: string; key: string; order: number };

/** An instance of a mod: the computer it runs on and its id. */
export type Instance = { computer: string; modId: string };

export class Registry<T> {
  private items: Entry<T>[] = [];
  private listeners = new Set<() => void>();

  /** `computer`: the instance's computer; this one by default. Keys are `<computer>/<modId>:<id>`. */
  register(modId: string, id: string, item: T & { order?: number }, computer = LOCAL_COMPUTER): () => void {
    const key = entryKey(computer, modId, id);
    const entry = { order: 100, ...item, modId, computer, key } as Entry<T>;
    this.items = [...this.items.filter((i) => i.key !== key), entry].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
    this.emit();
    return () => {
      const before = this.items.length;
      this.items = this.items.filter((i) => i !== entry);
      if (this.items.length !== before) this.emit();
    };
  }

  list(): Entry<T>[] {
    return this.items;
  }

  get(modId: string, id: string, computer = LOCAL_COMPUTER): Entry<T> | undefined {
    const key = entryKey(computer, modId, id);
    return this.items.find((i) => i.key === key);
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  private emit() {
    for (const l of [...this.listeners]) l();
  }
}

export function entryKey(computer: string, modId: string, id: string): string {
  return `${computer}/${modId}:${id}`;
}

// ---- which instance is displayed ------------------------------------------

let shown = LOCAL_COMPUTER;
/** "<computer>/<modId>" of every instance whose UI half is loaded. */
const live = new Set<string>();
let resolution = 0;
const resolutionListeners = new Set<() => void>();

function resolved() {
  resolution++;
  for (const l of [...resolutionListeners]) l();
}

/** The computer the window shows; set by the loader as it changes. */
export function setShownComputer(computer: string) {
  if (computer === shown) return;
  shown = computer;
  resolved();
}

export function shownComputer(): string {
  return shown;
}

/** Whether `computer`'s instance of `modId` is loaded. */
export function setInstanceLive(computer: string, modId: string, on: boolean) {
  const k = `${computer}/${modId}`;
  if (on === live.has(k)) return;
  if (on) live.add(k);
  else live.delete(k);
  resolved();
}

export function instanceLive(computer: string, modId: string): boolean {
  return live.has(`${computer}/${modId}`);
}

/** The computer whose instance of `modId` shows while `at` is shown: `at`'s when it has one, else this computer's. */
export function displayedComputer(modId: string, at = shown): string {
  return at !== LOCAL_COMPUTER && live.has(`${at}/${modId}`) ? at : LOCAL_COMPUTER;
}

/** Whether `computer`'s instance of `modId` shows under another computer than its own (this computer's, under a remote). */
export function isFallback(computer: string, modId: string, at = shown): boolean {
  return computer === LOCAL_COMPUTER && at !== LOCAL_COMPUTER && displayedComputer(modId, at) === LOCAL_COMPUTER;
}

/** A global slot's entries while `at` is shown: per mod, the displayed instance's. */
export function displayedEntries<T>(entries: Entry<T>[], at = shown): Entry<T>[] {
  return entries.filter((e) => e.computer === displayedComputer(e.modId, at));
}

/** A session-bound slot's entries for a session on `computer`: only that computer's instances. */
export function computerEntries<T>(entries: Entry<T>[], computer: string): Entry<T>[] {
  return entries.filter((e) => e.computer === computer);
}

export function onResolutionChange(l: () => void): () => void {
  resolutionListeners.add(l);
  return () => {
    resolutionListeners.delete(l);
  };
}

function useResolution(): string {
  const n = useSyncExternalStore(onResolutionChange, () => resolution, () => resolution);
  return `${n}`;
}

/** Every entry, whichever instance it belongs to (settings, inbox renderers, notification clicks pick their own). */
export function useSlot<T>(r: Registry<T>): Entry<T>[] {
  return useSyncExternalStore(r.subscribe, () => r.list(), () => r.list());
}

/** A global slot as it shows now: per mod, the displayed instance's entries. */
export function useShownSlot<T>(r: Registry<T>): Entry<T>[] {
  const all = useSlot(r);
  const n = useResolution();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `n` stands for the resolution state read by displayedEntries.
  return useMemo(() => displayedEntries(all), [all, n]);
}

/** A session-bound slot for a session on `computer`. */
export function useComputerSlot<T>(r: Registry<T>, computer: string): Entry<T>[] {
  const all = useSlot(r);
  return useMemo(() => computerEntries(all, computer), [all, computer]);
}

type Comp<P> = { component: ComponentType<P> };

export const slots = {
  sidebarSection: new Registry<Comp<{ focused: boolean }> & { title?: string }>(),
  sidebarTab: new Registry<Comp<{ focused: boolean }> & { id: string; title: string }>(),
  inspectorSection: new Registry<Comp<{ session: Session }>>(),
  sessionRowChips: new Registry<Comp<{ session: Session; selected: boolean }>>(),
  branchDecoration: new Registry<Comp<{ cwd: string; status: unknown; place: "statusbar" | "inspector" | "row"; session: Session | null }>>(),
  statusBarItem: new Registry<Comp<Record<string, never>>>(),
  settingsTab: new Registry<Comp<Record<string, never>> & { title: string }>(),
  newSessionField: new Registry<Comp<{ cwd: string | null; onChange(c: { prompt?: string; data?: unknown } | null): void }>>(),
  inboxRenderer: new Registry<Comp<{ item: InboxItem }> & { open?(item: InboxItem): void }>(),
  transcriptLinks: new Registry<{ detect(text: string, session: Session): TranscriptLink[] }>(),
  view: new Registry<Comp<{ props: unknown; close(): void; active?: boolean }> & { title: string }>(),
  dialog: new Registry<Comp<{ props: unknown; close(): void }>>(),
  keybinding: new Registry<{ binding: Binding }>(),
  keyGroup: new Registry<{ prefix: string; label: string }>(),
  turnToastFilter: new Registry<{ suppress(session: Session): boolean }>(),
  notificationClick: new Registry<{ handle(target: unknown): void }>(),
};

export type InboxItem = { id: string; title: string; detail?: string; at: string; unread: boolean; data?: unknown };
export type TranscriptLink = { label: string; url: string; kind: string };

// ---- sidebar tabs ----------------------------------------------------------

/** How the store names a mod's sidebar tab (`sidebarModTab`): any computer's instance of it. */
export function sidebarTabKey(modId: string, id: string): string {
  return `${modId}:${id}`;
}

/** The entry of the sidebar tab `key` ("<modId>:<id>") that shows while `at` is shown, if any. */
export function displayedSidebarTab(key: string | null, at = shown) {
  if (key === null) return undefined;
  return displayedEntries(slots.sidebarTab.list(), at).find((t) => sidebarTabKey(t.modId, t.id) === key);
}

/** What a mod's sidebar tab shows beside its title: a count (0 shows nothing) or a short text, and what it means. */
export type TabBadge = { value: number | string; label?: string };

/** By entry key, so each instance keeps its own. */
let badges: Record<string, TabBadge> = {};
const badgeListeners = new Set<() => void>();

export function setTabBadge(key: string, badge: TabBadge | null) {
  if (badge === null && !(key in badges)) return;
  if (badge === null) {
    const { [key]: _gone, ...rest } = badges;
    void _gone;
    badges = rest;
  } else {
    badges = { ...badges, [key]: badge };
  }
  for (const l of [...badgeListeners]) l();
}

function onBadgeChange(l: () => void) {
  badgeListeners.add(l);
  return () => {
    badgeListeners.delete(l);
  };
}

export function tabBadge(key: string): TabBadge | undefined {
  return badges[key];
}

export function useTabBadge(key: string): TabBadge | undefined {
  const get = () => tabBadge(key);
  return useSyncExternalStore(onBadgeChange, get, get);
}

// ---- `when` context --------------------------------------------------------

/** `when` context keys set by mods ("mod.<id>.<key>"), per computer of the instance that set them. */
const contexts = new Map<string, Map<string, unknown>>();
export function setModContext(key: string, value: unknown, computer = LOCAL_COMPUTER) {
  let context = contexts.get(computer);
  if (!context) contexts.set(computer, (context = new Map()));
  if (value === null || value === undefined || value === false) context.delete(key);
  else context.set(key, value);
}

/** `key` ("mod.<id>.<key>") as the displayed instance of mod `<id>` set it. */
export function modContext(key: string, at = shown): unknown {
  const modId = key.split(".")[1] ?? "";
  return contexts.get(displayedComputer(modId, at))?.get(key);
}

export function clearModContext(modId: string, computer = LOCAL_COMPUTER) {
  const context = contexts.get(computer);
  if (context) for (const k of [...context.keys()]) if (k.startsWith(`mod.${modId}.`)) context.delete(k);
}

/** Tests only. */
export function resetResolutionForTests() {
  shown = LOCAL_COMPUTER;
  live.clear();
  contexts.clear();
  badges = {};
  resolved();
}
