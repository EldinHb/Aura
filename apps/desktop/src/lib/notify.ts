import { isTauri } from "./connection";

/** What a click on a notification opens; handled by the listener given to `onNotificationClick`. */
export type NotifyTarget = Record<string, unknown>;

let clicked: ((target: NotifyTarget) => void) | null = null;

/** Handle clicks on notifications sent with a target. One handler; a later call replaces it. */
export function onNotificationClick(handler: (target: NotifyTarget) => void): () => void {
  clicked = handler;
  return () => { if (clicked === handler) clicked = null; };
}

/**
 * A mod's notification target is wrapped as {__mod: id, __computer: computer, target}; it goes to
 * that computer's instance of the mod (this computer's when `__computer` is absent).
 */
let modClicked: ((modId: string, target: unknown, computer?: string) => void) | null = null;
export function onModNotificationClick(handler: (modId: string, target: unknown, computer?: string) => void) {
  modClicked = handler;
}
function route(target: NotifyTarget) {
  if (typeof target?.__mod === "string") modClicked?.(target.__mod, target.target, typeof target.__computer === "string" ? target.__computer : undefined);
  else clicked?.(target);
}

if (isTauri()) {
  // The shell shows the main window and reports the click with the notification's target.
  import("@tauri-apps/api/event").then(({ listen }) => listen<NotifyTarget>("aura://notification-clicked", (e) => route(e.payload))).catch(() => {});
}

/**
 * OS notification through the Tauri plugin, or the web API in a browser. With a `target`,
 * clicking it opens that target (see `onNotificationClick`): the shell shows it natively,
 * since the plugin does not report clicks on desktop.
 */
export async function desktopNotify(title: string, body: string, target?: NotifyTarget) {
  if (isTauri()) {
    try {
      const n = await import("@tauri-apps/plugin-notification");
      let ok = await n.isPermissionGranted();
      if (!ok) ok = (await n.requestPermission()) === "granted";
      if (!ok) return;
      if (target) {
        const { invoke } = await import("@tauri-apps/api/core");
        try { await invoke("notify_with_target", { title, body, target }); return; } catch { /* show it without the click */ }
      }
      n.sendNotification({ title, body });
    } catch {
      /* ignore */
    }
  } else if ("Notification" in window && Notification.permission === "granted") {
    const n = new Notification(title, { body });
    if (target) n.onclick = () => { window.focus(); route(target); };
  }
}
