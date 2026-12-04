/**
 * Whether this window may grant what only a click in Aura's app may grant (a mod's or a theme's
 * approval, letting paired computers use a mod): its connection must have presented the window
 * secret the desktop shell gave the daemon (lib/connection.ts). It has not when the daemon was
 * started by the `aura` command, or kept running while the app was quit and opened again; then
 * restarting the background service from the app is the way to grant.
 */
import { isTauri } from "../lib/connection";
import { RpcError } from "../lib/rpc";
import { selectLocalClient, useStore } from "../state/store";

/** Whether the daemon counts this window's connection as the app's window. */
export async function windowCanGrant(): Promise<boolean> {
  try {
    const s = await selectLocalClient(useStore.getState())?.call<{ window: boolean }>("daemon.window_status", {});
    return !!s?.window;
  } catch {
    return false;
  }
}

/** The daemon refused because the call did not come from the app's window. */
export function isNeedsWindow(e: unknown): boolean {
  return e instanceof RpcError && !!e.data && typeof e.data === "object" && (e.data as { code?: unknown }).code === "needs_window";
}

/** Why the window cannot `action` ("approve", …), and what to do: the same words wherever it is said. */
export function CannotGrant({ action, className }: { action: string; className?: string }) {
  return (
    <p className={className}>
      This window can't {action}: Aura's background service was not started by this app (the <code>aura</code> command started it, or Aura was
      restarted since). {isTauri() ? `Restart the background service to ${action}; running agents stop, and your sessions resume afterwards.` : `Start Aura's app to ${action}.`}
    </p>
  );
}

/** Restart the background service from the app, which hands the new one this window's secret, and load the window again. */
export async function restartBackgroundService(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("restart_daemon");
  location.reload();
}
