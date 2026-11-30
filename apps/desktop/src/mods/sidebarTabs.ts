/**
 * Mods' sidebar tabs (`ctx.ui.sidebarTab`), beside Sessions and Scheduled. The store keeps
 * which one is chosen (`sidebarModTab`, "<modId>:<id>"); the instance shown for it follows
 * the shown computer like other global slots (see registry.ts).
 */
import { useStore } from "../state/store";
import { displayedSidebarTab } from "./registry";

/** The element id of the panel a mod's tab fills. */
export const MOD_TAB_PANEL = "sidebar-mod-tab";

/** The mod's tab "<modId>:<id>" chosen and loaded for the shown computer: what the sidebar shows instead of the session lists. */
export function shownSidebarModTab() {
  return displayedSidebarTab(useStore.getState().sidebarModTab);
}

/** Show the mod's tab `key` and move the keyboard into it. */
export function showSidebarModTab(key: string) {
  const st = useStore.getState();
  st.setSidebarCollapsed(false);
  st.setSidebarModTab(key);
  st.setFocus("sidebar");
  requestAnimationFrame(() => void focusSidebarModTab());
}

/** Focus the mod tab's `[data-autofocus]` element, else its first focusable one, else the panel itself (`tabIndex=-1`). False when no mod tab shows. */
export function focusSidebarModTab(): boolean {
  const panel = document.getElementById(MOD_TAB_PANEL);
  if (!panel) return false;
  const target =
    panel.querySelector<HTMLElement>("[data-autofocus]") ??
    panel.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])") ??
    panel;
  target.focus();
  return true;
}
