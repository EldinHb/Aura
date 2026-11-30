/**
 * Where mods' UI shows up in Aura. Each core component that offers a slot
 * renders one of these; every mod's piece is wrapped in its own error
 * boundary so a failing mod shows an inline error instead of breaking Aura.
 *
 * Global slots show, per mod, the instance displayed for the shown computer;
 * session-bound ones only the instances of the session's computer (the shown
 * one). This computer's instance shown under a remote says it is this
 * computer's (docs/design/remote-mods.md §7).
 */
import clsx from "clsx";
import { Component, useSyncExternalStore, type ComponentType, type ErrorInfo, type ReactNode } from "react";
import type { Session } from "../gen";
import { LOCAL, useStore } from "../state/store";
import { computerName, localName } from "../state/computers";
import { entryKey, isFallback, onResolutionChange, sidebarTabKey, slots, useComputerSlot, useShownSlot, useSlot, useTabBadge, type Entry } from "./registry";
import { reportModUiError } from "./report";
import { locateUiError, useMods } from "./loader";
import { openRemoteModPrompt } from "./ApprovalDialog";
import { MOD_TAB_PANEL } from "./sidebarTabs";

class ModBoundary extends Component<{ modId: string; children: ReactNode; quiet?: boolean }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error(`[mod ${this.props.modId}] failed to render`, error, info.componentStack);
    reportModUiError(this.props.modId, "a component failed to render", locateUiError(error));
  }
  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.quiet) return null;
    return (
      <div className="mod-error" role="alert" title={this.state.error.stack}>
        {this.props.modId}: {this.state.error.message}
      </div>
    );
  }
}

export function ModPiece({ entry, children, quiet }: { entry: Entry<unknown>; children: ReactNode; quiet?: boolean }) {
  return (
    <ModBoundary modId={entry.modId} quiet={quiet}>
      {children}
    </ModBoundary>
  );
}

/** Whether `computer`'s instance of `modId` shows under another computer now (this computer's, under a remote). */
export function useFallback(computer: string, modId: string): boolean {
  const shown = useStore((s) => s.computer);
  const get = () => isFallback(computer, modId, shown);
  return useSyncExternalStore(onResolutionChange, get, get);
}

/**
 * Whether a piece bound to `computer`'s instance (a view tab, a dialog) shows while another
 * computer is shown: it stays bound to its instance, so it says whose it is.
 */
function useElsewhere(computer: string): boolean {
  return useStore((s) => s.computer !== computer);
}

/** " · This PC" after a fallback instance's labels. */
function FallbackMark() {
  return <span className="mod-fallback-mark"> · {localName()}</span>;
}

function SidebarSection({ s, focused }: { s: Entry<{ title?: string; component: ComponentType<{ focused: boolean }> }>; focused: boolean }) {
  const fallback = useFallback(s.computer, s.modId);
  // Without a title of its own, the mod's name: the label is Aura's, whatever the mod draws.
  const modName = useMods((st) => st.mods.find((m) => m.id === s.modId)?.name ?? s.modId);
  const heading = s.title || (fallback ? modName : null);
  return (
    <ModPiece entry={s}>
      {/* `title`: the same heading Aura's own sidebar sections have. */}
      {heading && (
        <div className="section-title mod-section-title" title={fallback ? `${heading} on ${localName()}, not the computer shown` : undefined}>
          {heading}
          {fallback && <FallbackMark />}
        </div>
      )}
      <s.component focused={focused} />
    </ModPiece>
  );
}

/** One line while a remote is shown whose mods wait for the user's trust before their window code runs here. */
function WaitingRemoteMods() {
  const shown = useStore((s) => s.computer);
  const waiting = useMods((s) => (shown === LOCAL ? null : s.remotes[shown]));
  const ids = Object.keys(waiting?.waiting ?? {});
  if (!waiting || ids.length === 0) return null;
  const names = ids.map((id) => waiting.mods.find((m) => m.id === id)?.name ?? id);
  return (
    <div className="mod-waiting-note" role="note">
      <span className="grow">
        {computerName(shown)} offers {names.join(", ")}: waiting for your approval
      </span>
      <button className="btn small" onClick={() => openRemoteModPrompt(shown, ids[0])} data-hint>
        Review…
      </button>
    </div>
  );
}

export function SidebarModSections({ focused }: { focused: boolean }) {
  const sections = useShownSlot(slots.sidebarSection);
  return (
    <>
      <WaitingRemoteMods />
      {sections.map((s) => (
        <SidebarSection key={s.key} s={s} focused={focused} />
      ))}
    </>
  );
}

type SidebarTabEntry = Entry<{ id: string; title: string; component: ComponentType<{ focused: boolean }> }>;

/** Mods' sidebar tabs as they show now, and the one chosen if it is among them. */
export function useSidebarModTabs(): { tabs: SidebarTabEntry[]; chosen: SidebarTabEntry | undefined } {
  const tabs = useShownSlot(slots.sidebarTab);
  const key = useStore((s) => s.sidebarModTab);
  return { tabs, chosen: key === null ? undefined : tabs.find((t) => tabKey(t) === key) };
}

/** The store's name of a mod's tab (`sidebarModTab`). */
export function tabKey(t: SidebarTabEntry): string {
  return sidebarTabKey(t.modId, t.id);
}

/** "99+" past 99; nothing for 0. */
function badgeText(value: number | string): string | null {
  if (typeof value === "number") return value <= 0 ? null : value > 99 ? "99+" : `${value}`;
  return value || null;
}

/** A mod's tab in the sidebar's tab bar: its title, the badge it set, and whose it is when it is a fallback. */
export function SidebarModTabButton({ t, on, onSelect, buttonRef }: { t: SidebarTabEntry; on: boolean; onSelect: () => void; buttonRef: (el: HTMLButtonElement | null) => void }) {
  const fallback = useFallback(t.computer, t.modId);
  const badge = useTabBadge(t.key);
  const text = badge ? badgeText(badge.value) : null;
  const what = text ? badge?.label ?? text : null;
  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={`sidebar-tab-mod-${t.modId}-${t.id}`}
      aria-selected={on}
      aria-controls={MOD_TAB_PANEL}
      tabIndex={on ? 0 : -1}
      data-hint
      data-command={`sidebar.tab.mod.${tabKey(t)}`}
      className={clsx("tab", on && "active")}
      title={[fallback ? `${t.title} on ${localName()}, not the computer shown` : t.title, what].filter(Boolean).join("\n")}
      onClick={onSelect}
    >
      {t.title}
      {fallback && <FallbackMark />}
      {text && <span className="badge accent" aria-label={what ?? undefined}>{text}</span>}
    </button>
  );
}

/** The panel a mod's tab fills: the rest of the sidebar's height, scrolling when the mod's component is taller. */
export function SidebarModTabPanel({ t, focused }: { t: SidebarTabEntry; focused: boolean }) {
  return (
    <div className="sidebar-mod-tab" id={MOD_TAB_PANEL} role="tabpanel" tabIndex={-1} aria-labelledby={`sidebar-tab-mod-${t.modId}-${t.id}`}>
      <WaitingRemoteMods />
      {/* Keyed by the tab: another tab gets its own error boundary, not the last one's error. */}
      <ModPiece key={t.key} entry={t}>
        <t.component focused={focused} />
      </ModPiece>
    </div>
  );
}

/** The session-bound slot `r` for the shown computer's sessions. */
function useShownComputerSlot<T>(r: Parameters<typeof useComputerSlot<T>>[0]) {
  return useComputerSlot(r, useStore((s) => s.computer));
}

export function InspectorModSections({ session }: { session: Session }) {
  const sections = useShownComputerSlot(slots.inspectorSection);
  return (
    <>
      {sections.map((s) => (
        <ModPiece key={s.key} entry={s}>
          <s.component session={session} />
        </ModPiece>
      ))}
    </>
  );
}

export function SessionRowModChips({ session, selected }: { session: Session; selected: boolean }) {
  const chips = useShownComputerSlot(slots.sessionRowChips);
  return (
    <>
      {chips.map((c) => (
        <ModPiece key={c.key} entry={c} quiet>
          <c.component session={session} selected={selected} />
        </ModPiece>
      ))}
    </>
  );
}

export function BranchModDecorations(props: { cwd: string; status: unknown; place: "statusbar" | "inspector" | "row"; session: Session | null }) {
  const decorations = useShownComputerSlot(slots.branchDecoration);
  return (
    <>
      {decorations.map((d) => (
        <ModPiece key={d.key} entry={d} quiet>
          <d.component {...props} />
        </ModPiece>
      ))}
    </>
  );
}

function StatusBarItem({ i }: { i: Entry<{ component: ComponentType<Record<string, never>> }> }) {
  const fallback = useFallback(i.computer, i.modId);
  const piece = (
    <ModPiece entry={i} quiet>
      <i.component />
    </ModPiece>
  );
  if (!fallback) return piece;
  return (
    <span className="mod-fallback-item" title={`${localName()}, not the computer shown`}>
      <span className="mod-fallback-mark">{localName()}:</span>
      {piece}
    </span>
  );
}

export function StatusBarModItems() {
  const items = useShownSlot(slots.statusBarItem);
  return (
    <>
      {items.map((i) => (
        <StatusBarItem key={i.key} i={i} />
      ))}
    </>
  );
}

export function NewSessionModFields({ cwd, onChange }: { cwd: string | null; onChange(key: string, c: { prompt?: string; data?: unknown } | null): void }) {
  const fields = useShownComputerSlot(slots.newSessionField);
  return (
    <>
      {fields.map((f) => (
        <ModPiece key={f.key} entry={f}>
          <f.component cwd={cwd} onChange={(c) => onChange(f.key, c)} />
        </ModPiece>
      ))}
    </>
  );
}

/**
 * A mod's view in its main-area tab, or a placeholder while its instance is not loaded; `active`
 * while its tab is the one shown. `computer`: the instance's (the tab's), this computer's when absent.
 */
export function ModView({ modId, viewId, props, close, active, computer }: { modId: string; viewId: string; props: unknown; close: () => void; active: boolean; computer?: string }) {
  const views = useSlot(slots.view);
  const on = computer ?? LOCAL;
  const v = views.find((x) => x.key === entryKey(on, modId, viewId));
  const elsewhere = useElsewhere(on);
  if (!v) return <div className="empty">This view is not available: its mod is not loaded.</div>;
  return (
    <ModPiece entry={v}>
      {elsewhere && (
        <div className="mod-fallback-banner" role="note">
          {v.title} on {computerName(on)}, not the computer shown
        </div>
      )}
      <v.component props={props} close={close} active={active} />
    </ModPiece>
  );
}

/** The registered title of a mod's view, or null when its instance is not loaded. */
export function useModViewTitle(modId: string, viewId: string, computer?: string): string | null {
  const views = useSlot(slots.view);
  return views.find((x) => x.key === entryKey(computer ?? LOCAL, modId, viewId))?.title ?? null;
}

/** The name of the computer a mod view tab's instance runs on while another computer is shown (its tab says so); null otherwise. */
export function useViewElsewhere(computer?: string): string | null {
  const on = computer ?? LOCAL;
  return useElsewhere(on) ? computerName(on) : null;
}

export function useModViewOpen(): boolean {
  return useStore((s) => s.modView !== null);
}

export function ModDialog() {
  const dialog = useStore((s) => s.dialog);
  const close = useStore((s) => s.closeDialog);
  const dialogs = useSlot(slots.dialog);
  if (dialog.kind !== "mod") return null;
  const d = dialogs.find((x) => x.key === entryKey(dialog.computer ?? LOCAL, dialog.modId, dialog.id));
  if (!d) return null;
  return <ModDialogPiece d={d} props={dialog.props} close={close} />;
}

function ModDialogPiece({ d, props, close }: { d: Entry<{ component: ComponentType<{ props: unknown; close(): void }> }>; props: unknown; close: () => void }) {
  const elsewhere = useElsewhere(d.computer);
  return (
    <ModPiece entry={d}>
      {elsewhere && (
        <div className="mod-fallback-banner mod-fallback-dialog" role="note">
          {d.modId} on {computerName(d.computer)}, not the computer shown
        </div>
      )}
      <d.component props={props} close={close} />
    </ModPiece>
  );
}
