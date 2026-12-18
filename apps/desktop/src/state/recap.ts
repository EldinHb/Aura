/**
 * Coming back (docs: target-flow-spec §4.6, addendum §6). The main window
 * remembers when it was last used (focused, with input); after 30 minutes
 * away the "Since 08:15" strip sums up what happened, after
 * `handover.after_hours` the Handover screen does. Both keep the counts they
 * opened with; dismissing them moves the marker to now. Nothing is resolved by
 * looking at them.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { Recap } from "../gen";
import { useStore } from "./store";
import { useWorkSettings } from "./workSettings";

export const RECAP_KEY = "aura.recap.since";
/** Away at least this long before the strip shows. */
export const STRIP_AFTER_MS = 30 * 60_000;
/** The marker moves this often while the window is in use. */
const TICK_MS = 60_000;

export type Comeback = { kind: "strip" | "handover"; recap: Recap; shownAt: string };

export const useRecap = create<{ shown: Comeback | null }>(() => ({ shown: null }));

function readMarker(): string | null {
  try {
    return localStorage.getItem(RECAP_KEY);
  } catch {
    return null;
  }
}

function writeMarker(iso: string) {
  try {
    localStorage.setItem(RECAP_KEY, iso);
  } catch {
    /* ignore */
  }
}

/** Whether a recap has anything to say. */
export function recapEmpty(r: Recap): boolean {
  return r.entries.length === 0 && !r.airlock_staged && !r.running?.length;
}

/** Strip, Handover screen or nothing, after `awayMs` away (`handoverHours` 0: never the screen). */
export function comebackKind(awayMs: number, handoverHours: number): "strip" | "handover" | null {
  if (awayMs < STRIP_AFTER_MS) return null;
  return handoverHours > 0 && awayMs > handoverHours * 3_600_000 ? "handover" : "strip";
}

/** Check whether the user is coming back, and show the strip or the Handover screen. */
export async function checkComeback(now = Date.now()): Promise<void> {
  const since = readMarker();
  if (!since) {
    writeMarker(new Date(now).toISOString());
    return;
  }
  const kind = comebackKind(now - Date.parse(since), useWorkSettings.getState()["handover.after_hours"]);
  const client = useStore.getState().client;
  if (!kind || !client || useRecap.getState().shown) return;
  try {
    const recap = await client.workRecap(since);
    if (!recapEmpty(recap)) useRecap.setState({ shown: { kind, recap, shownAt: new Date(now).toISOString() } });
  } catch {
    // An old daemon has no recap: nothing to show.
  }
}

/** Dismiss the strip or the Handover screen: the marker moves to now. */
export function dismissComeback() {
  writeMarker(new Date().toISOString());
  useRecap.setState({ shown: null });
}

/**
 * Track use of the main window, and check for a comeback when it starts and
 * whenever it gains focus.
 */
export function useComeback(enabled: boolean) {
  const connected = useStore((s) => s.connection === "open");
  const loaded = useWorkSettings((s) => s.loaded);
  useEffect(() => {
    if (!enabled || !connected || !loaded) return;
    let lastInput = Date.now();
    const onInput = () => (lastInput = Date.now());
    const tick = setInterval(() => {
      // Used in the last minute, in front: the user is here.
      if (document.hasFocus() && Date.now() - lastInput < TICK_MS && !useRecap.getState().shown) writeMarker(new Date().toISOString());
    }, TICK_MS);
    const onFocus = () => void checkComeback();
    onFocus();
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onInput, true);
    window.addEventListener("pointerdown", onInput, true);
    return () => {
      clearInterval(tick);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onInput, true);
      window.removeEventListener("pointerdown", onInput, true);
    };
  }, [enabled, connected, loaded]);
}
