/**
 * A mod's main-area view as a tab: the preview tab (replaced by the next preview, as a session
 * picked in the sidebar is), or with `{ preview: false }` a tab of its own that stays. Either
 * way the same view and props key shows the tab it already has (see state/tabs.ts). `computer`: the
 * remote computer whose instance of the mod opens it; absent for this computer's.
 */
import { useStore } from "../state/store";

export function openModView(modId: string, viewId: string, props?: unknown, opts?: { preview?: boolean }, computer?: string): void {
  const st = useStore.getState();
  const on = computer ? { computer } : {};
  if (opts?.preview === false) st.openTab({ kind: "mod", modId, viewId, props, ...on }, { preview: false });
  else st.openModView({ modId, id: viewId, props, ...on });
}
