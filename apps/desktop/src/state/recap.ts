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
import { connectedComputers } from "./computers";

export const RECAP_KEY = "aura.recap.since";
/** Away at least this long before the strip shows. */
export const STRIP_AFTER_MS = 30 * 60_000;
/** The marker moves this often while the window is in use. */
const TICK_MS = 60_000;

/** `computerOf`: the computer each entry's session is on, for those not on the computer shown. */
export type Comeback = { kind: "strip" | "handover"; recap: Recap; shownAt: string; computerOf: Record<string, string> };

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

/**
 * One recap from every connected computer's: counts and spend added up,
 * entries and running leaders together. A spend unknown on one is unknown in
 * the sum.
 */
export function mergeRecaps(parts: { computer: string; recap: Recap }[], since: string): { recap: Recap; computerOf: Record<string, string> } {
  const computerOf: Record<string, string> = {};
  const sum = (f: (r: Recap) => number | undefined) => parts.reduce((n, p) => n + (f(p.recap) ?? 0), 0);
  const unknownSpend = parts.some((p) => p.recap.spend_usd === null || p.recap.spend_usd === undefined);
  for (const p of parts) for (const e of p.recap.entries) computerOf[e.session_id] = p.computer;
  return {
    computerOf,
    recap: {
      since,
      needs_you: sum((r) => r.needs_you),
      review: sum((r) => r.review),
      done: sum((r) => r.done),
      merged: sum((r) => r.merged),
      failed: sum((r) => r.failed),
      entries: parts.flatMap((p) => p.recap.entries).sort((a, b) => b.at.localeCompare(a.at)),
      spend_usd: unknownSpend ? null : sum((r) => r.spend_usd ?? 0),
      active_minutes: sum((r) => r.active_minutes),
      running: parts.flatMap((p) => p.recap.running ?? []),
      airlock_staged: sum((r) => r.airlock_staged),
      envelopes_warned: parts.flatMap((p) => p.recap.envelopes_warned ?? []),
      spend_by_session: parts.flatMap((p) => p.recap.spend_by_session ?? []).sort((a, b) => b.cost_usd - a.cost_usd).slice(0, 10),
    },
  };
}

/**
 * Whether a recap has nothing worth showing: the strip needs a count (a
 * session that went idle says nothing); the Handover screen also shows what
 * still runs, what is staged, envelopes near their cap, and what was spent.
 */
export function recapEmpty(r: Recap, kind: "strip" | "handover"): boolean {
  const counts = r.needs_you + r.review + r.done + r.failed > 0;
  if (kind === "strip") return !counts;
  return !counts && !r.airlock_staged && !r.envelopes_warned?.length && !r.running?.length && !r.spend_by_session?.length;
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
  if (!kind || useRecap.getState().shown) return;
  // Every connected computer's, the one shown among them; an old daemon has no recap and is left out.
  const shown = useStore.getState().computer;
  const clients = connectedComputers().map((c) => (c.id === shown && useStore.getState().client ? { ...c, client: useStore.getState().client! } : c));
  const parts = (await Promise.all(clients.filter((c) => c.client.state === "open").map((c) => c.client.workRecap(since).then((recap) => ({ computer: c.id, recap }), () => null)))).filter((p): p is { computer: string; recap: Recap } => p !== null);
  if (!parts.length || useRecap.getState().shown) return;
  const { recap, computerOf } = mergeRecaps(parts, since);
  for (const id of Object.keys(computerOf)) if (computerOf[id] === shown) delete computerOf[id];
  if (!recapEmpty(recap, kind)) useRecap.setState({ shown: { kind, recap, shownAt: new Date(now).toISOString(), computerOf } });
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
