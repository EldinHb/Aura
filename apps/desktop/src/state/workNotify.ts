/**
 * Notifications and sounds for work changes (docs: target-flow-spec §4.8).
 * The daemon marks a `WorkChanged` it thinks worth telling with `notify`; the
 * user's `notify.*` settings choose which reach the OS. Clicking one opens
 * the session at its card. Nothing shows for the session on screen in a
 * focused window; three or more results within a minute come as one. A
 * merge always offers to clean up the worktree, in the app.
 */
import type { AirlockAction, Event, Session, WorkCard, WorkTarget } from "../gen";
import { desktopNotify, onNotificationClick } from "../lib/notify";
import { playSound } from "../lib/sound";
import { selectCovered } from "./attention";
import { onWorkEvent, useStore } from "./store";
import { isFailure, reasonText } from "./work";
import { openAtCard } from "./workQueue";
import { useWorkSettings, type WorkSettings } from "./workSettings";

type WorkChanged = Extract<Event, { type: "work_changed" }>;

export type WorkNotification = { title: string; body: string; sound: "attention" | "ready" | null };

/** What a work change says, or null when the user's settings keep it quiet. */
export function workNotification(ev: WorkChanged, session: Session | undefined, settings: Pick<WorkSettings, "notify.needs_you" | "notify.review" | "notify.failed" | "notify.merged">): WorkNotification | null {
  const title = session?.title ?? "Aura";
  // The row's text from the change itself: the session may not have caught up yet.
  const text = session ? reasonText({ ...session, work_state: ev.to, work_reason: ev.reason }) : "";
  const r = ev.reason;
  if (ev.to === "needs_you") {
    if (isFailure(r)) return settings["notify.failed"] ? { title, body: text, sound: "attention" } : null;
    if (!settings["notify.needs_you"]) return null;
    if (r.kind === "question") return { title, body: r.text, sound: "attention" };
    return { title, body: text, sound: "attention" };
  }
  if (ev.to === "review") return settings["notify.review"] ? { title, body: `Ready: ${text}`, sound: "ready" } : null;
  if (r.kind === "merged") return settings["notify.merged"] ? { title, body: `Merged #${r.pr.number}`, sound: null } : null;
  return null;
}

/** The card a change opens at, when the daemon sent no target. */
function cardFor(ev: WorkChanged): WorkCard {
  if (ev.to === "review") return "result";
  if (ev.reason.kind === "approval" || ev.reason.kind === "question") return "pending";
  if (isFailure(ev.reason)) return "blocker";
  return "pr";
}

/** Review notifications sent in the last minute, and those held to send as one. */
const REVIEW_WINDOW_MS = 60_000;
const HOLD_MS = 3_000;
let reviewTimes: number[] = [];
let held: { title: string; target: WorkTarget }[] = [];
let heldTimer: ReturnType<typeof setTimeout> | null = null;

function flushHeld() {
  heldTimer = null;
  const batch = held;
  held = [];
  if (batch.length === 1) void desktopNotify(batch[0].title, "Ready for review", batch[0].target);
  else if (batch.length > 1) void desktopNotify("Aura", `${batch.length} sessions ready for review`);
}

/** Whether the user is looking at `id`: it is shown, nothing over it, in a focused window. */
function onScreen(id: string): boolean {
  const st = useStore.getState();
  return document.hasFocus() && !st.modView && !selectCovered(st) && st.selectedId === id;
}

function play(kind: "attention" | "ready", id: string) {
  const { waitingSound, waitingSoundVolume, waitingSoundFile, waitingSoundWhenViewing } = useStore.getState().settings;
  if (onScreen(id) && !waitingSoundWhenViewing) return;
  if (kind === "attention") playSound(waitingSound, waitingSoundVolume, waitingSoundFile);
  else playSound(useWorkSettings.getState()["sound.ready"], waitingSoundVolume, waitingSoundFile);
}

/** "PR #318 merged. Clean up the worktree and branch?" with Clean up / Keep, always. */
function offerCleanup(ev: WorkChanged, session: Session | undefined) {
  if (ev.reason.kind !== "merged") return;
  const st = useStore.getState();
  const cwd = session?.worktree?.repo_root ?? session?.cwd;
  st.toast(`PR #${ev.reason.pr.number} merged. Clean up the worktree and branch?`, "info", {
    actions: [
      { label: "Clean up", run: () => useStore.getState().openDialog({ kind: "worktree-cleanup", cwd }) },
      { label: "Keep", run: () => {} },
    ],
  });
}

/** Handle one work change: sound, OS notification, cleanup offer. */
export function handleWorkChanged(ev: WorkChanged, now = Date.now()) {
  const st = useStore.getState();
  const session = st.sessions[ev.session_id];
  if (ev.reason.kind === "merged" && ev.session_id === ev.leader_id) offerCleanup(ev, session);
  if (!ev.notify) return;
  const n = workNotification(ev, session, useWorkSettings.getState());
  if (!n) return;
  if (n.sound) play(n.sound, ev.session_id);
  if (!st.settings.notifications || onScreen(ev.session_id)) return;
  const target = ev.target ?? { kind: "session" as const, session_id: ev.session_id, card: cardFor(ev) };
  if (ev.to !== "review") {
    void desktopNotify(n.title, n.body, target);
    return;
  }
  reviewTimes = reviewTimes.filter((t) => now - t < REVIEW_WINDOW_MS);
  if (reviewTimes.length >= 2 || held.length) {
    // The third within a minute, and any after it: one notification for all of them.
    held.push({ title: n.title, target });
    if (!heldTimer) heldTimer = setTimeout(flushHeld, HOLD_MS);
  } else {
    void desktopNotify(n.title, n.body, target);
  }
  reviewTimes.push(now);
}

/** Staged actions already told about: an action changes status several times. */
const toldStaged = new Set<string>();

/** A newly staged external action: "Staged: {summary}", opening the Desk at it (`notify.airlock`). */
export function handleStaged(a: AirlockAction) {
  if (a.status !== "staged" || toldStaged.has(a.id)) return;
  toldStaged.add(a.id);
  const st = useStore.getState();
  if (!useWorkSettings.getState()["notify.airlock"] || !st.settings.notifications) return;
  play("attention", a.session_id);
  void desktopNotify(st.sessions[a.session_id]?.title ?? "Aura", `Staged: ${a.summary}`, { kind: "airlock", id: a.id });
}

/** Follow work changes and notification clicks; the main window does, once. */
export function startWorkNotifications(openDesk: (key: string) => void): () => void {
  openDeskAt = openDesk;
  const off = onWorkEvent((ev) => {
    if (ev.type === "work_changed") handleWorkChanged(ev);
    else if (ev.type === "airlock_changed") handleStaged(ev.action);
  });
  const offClick = onNotificationClick((target) => {
    if (target.kind === "session" && typeof target.session_id === "string") openAtCard(target.session_id, target.card as WorkCard | undefined);
    else if (target.kind === "airlock" && typeof target.id === "string") openDeskAt(`a:${target.id}`);
  });
  return () => {
    off();
    offClick();
  };
}

/** Opens the Desk at an item; App passes it (the Desk is a view this module does not import). */
let openDeskAt: (key: string) => void = () => {};

/** Clears the review throttle (tests). */
export function resetWorkNotifyForTests() {
  reviewTimes = [];
  held = [];
  toldStaged.clear();
  if (heldTimer) clearTimeout(heldTimer);
  heldTimer = null;
}
