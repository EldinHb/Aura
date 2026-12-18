/**
 * The review queue (docs: target-flow-spec §4.4) and the user's work actions.
 * The queues are Needs you, then Review, over every leader on the computer
 * shown, in every workspace; ⌘J visits them, the pill shows where the user is
 * in them, and after an action that resolves an item the next one opens
 * (Next after acting). The Desk shares `selectWorkQueues`.
 */
import { create } from "zustand";
import type { Session, WorkState } from "../gen";
import { errorCode } from "../lib/rpc";
import { forestOf } from "./forest";
import { useStore, type AppState } from "./store";
import { QUEUES, nextUpcoming, queuePosition, whenText, workQueues, type QueueKind } from "./work";

/** How long the session acted on stays on screen before the next item opens. */
export const NEXT_DELAY_MS = 600;

/** Every leader on the computer shown, archived ones left out, with its work state. */
export function selectWorkLeaders(st: Pick<AppState, "sessions">): { session: Session; state: WorkState }[] {
  const forest = forestOf(st.sessions);
  const out: { session: Session; state: WorkState }[] = [];
  for (const s of Object.values(st.sessions)) if (!s.archived && forest.leaderOf(s) === s) out.push({ session: s, state: forest.rollupOf(s) });
  return out;
}

let cached: { sessions: AppState["sessions"]; queues: Record<QueueKind, Session[]> } | null = null;

/** The queues, rebuilt only when the sessions change. */
export function selectWorkQueues(st: Pick<AppState, "sessions">): Record<QueueKind, Session[]> {
  if (cached?.sessions !== st.sessions) cached = { sessions: st.sessions, queues: workQueues(selectWorkLeaders(st)) };
  return cached.queues;
}

/** Leaders in Needs you, for the Dock badge; null against a daemon from before work states. */
export function selectNeedsYouCount(st: Pick<AppState, "sessions">): number | null {
  const leaders = selectWorkLeaders(st);
  if (!leaders.some((l) => l.session.work_state !== undefined)) return null;
  return leaders.filter((l) => l.state === "needs_you").length;
}

/** What the queue pill shows: where the session on screen is in its queue, or the item about to open. */
export type QueuePill =
  | { kind: "position"; queue: QueueKind; sessionId: string }
  | { kind: "next"; queue: QueueKind; from: string; to: string };

type Nav = { pill: QueuePill | null; timer: ReturnType<typeof setTimeout> | null };

export const useQueueNav = create<Nav>(() => ({ pill: null, timer: null }));

function st() {
  return useStore.getState();
}

function client() {
  const c = st().client;
  if (!c) throw new Error("not connected to the daemon");
  return c;
}

/** Which card a session in a queue is about: the open approval or question, the blocker, or the result. */
export function cardOf(s: Session): "pending" | "blocker" | "result" {
  if (s.pending_count > 0) return "pending";
  if (s.blocker) return "blocker";
  return "result";
}

/** Open `id` and bring its card into view: the one its notification, the queue or the Desk points at. */
export function openAtCard(id: string, card?: "pending" | "result" | "blocker" | "pr") {
  const s = st().sessions[id];
  st().select(id);
  const which = card ?? (s ? cardOf(s) : "result");
  // The transcript mounts and loads first; then the card is in the DOM.
  let tries = 0;
  const find = () => {
    const sel = which === "pending" ? "[data-approval-id], [data-input-id]" : which === "blocker" ? "[data-work-card='blocker']" : "[data-work-card='result']";
    const pane = document.querySelector("[data-tab-pane]:not([hidden])") ?? document;
    const el = pane.querySelector<HTMLElement>(sel);
    if (el) {
      el.scrollIntoView({ block: "center" });
      el.focus({ preventScroll: true });
    } else if (tries++ < 20) setTimeout(find, 100);
  };
  requestAnimationFrame(find);
}

function cancelNext() {
  const { timer } = useQueueNav.getState();
  if (timer) clearTimeout(timer);
  useQueueNav.setState({ timer: null, pill: null });
}

/** Esc while the next item is about to open keeps the user where they are. */
function onEscape(e: KeyboardEvent) {
  if (e.key !== "Escape" || useQueueNav.getState().pill?.kind !== "next") return;
  e.preventDefault();
  e.stopPropagation();
  cancelNext();
  window.removeEventListener("keydown", onEscape, true);
}

/** "Back tomorrow 09:00: Shell completion", or nothing when nothing is coming. */
function upcomingText(): string {
  const next = nextUpcoming(selectWorkLeaders(st()).map((l) => l.session));
  return next ? ` Back ${whenText(next.at)}: ${next.session.title}` : "";
}

/**
 * Next after acting: `id` was in `from` before the user acted on it. Unless it
 * is still there (another approval waits, say), the next item of the same
 * queue opens after a moment, which Esc cancels; an empty queue says so.
 */
export function advanceAfter(id: string, from: { queue: QueueKind; index: number } | null) {
  if (!from) return;
  cancelNext();
  const queue = selectWorkQueues(st())[from.queue];
  if (queue.some((s) => s.id === id)) return;
  const next = queue[Math.min(from.index, queue.length - 1)];
  if (!next) {
    st().toast(`Queue clear.${upcomingText()}`);
    return;
  }
  const timer = setTimeout(() => {
    window.removeEventListener("keydown", onEscape, true);
    useQueueNav.setState({ timer: null, pill: { kind: "position", queue: from.queue, sessionId: next.id } });
    openAtCard(next.id);
  }, NEXT_DELAY_MS);
  window.addEventListener("keydown", onEscape, true);
  useQueueNav.setState({ timer, pill: { kind: "next", queue: from.queue, from: id, to: next.id } });
}

/** Where `id` is in the queues right now, for `advanceAfter`. */
export function positionOf(id: string): { queue: QueueKind; index: number } | null {
  return queuePosition(selectWorkQueues(st()), id);
}

/** The user resolved something in `id` outside the work actions (an approval, an answer): move on if it left its queue. */
export function actedOn(id: string, from: { queue: QueueKind; index: number } | null) {
  // The daemon's update follows the response; give it a moment to arrive.
  setTimeout(() => advanceAfter(id, from), 300);
}

/**
 * ⌘J: the first item of Needs you, else of Review, or the next one after
 * the session on screen when it is in a queue. `delta` steps within the
 * current queue (← →).
 */
export function goNext(delta = 0) {
  cancelNext();
  const queues = selectWorkQueues(st());
  const here = st().selectedId ? queuePosition(queues, st().selectedId!) : null;
  let target: { queue: QueueKind; session: Session } | null = null;
  if (here && delta !== 0) {
    const list = queues[here.queue];
    const s = list[(here.index + delta + list.length) % list.length];
    if (s) target = { queue: here.queue, session: s };
  } else {
    for (const q of QUEUES) {
      if (queues[q].length) {
        target = { queue: q, session: queues[q][0] };
        break;
      }
    }
  }
  if (!target) {
    useQueueNav.setState({ pill: null });
    st().toast(`Queue clear.${upcomingText()}`);
    return;
  }
  useQueueNav.setState({ pill: { kind: "position", queue: target.queue, sessionId: target.session.id } });
  openAtCard(target.session.id);
}

/** The words of a failed work action, for its toast. */
function failure(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Accept `id`'s work. A blocker asks first ("The last turn failed. Accept
 * anyway?"); an open approval or question is refused by the daemon. The toast
 * offers Undo for 15 seconds.
 */
export async function acceptWork(id: string, opts: { force?: boolean } = {}): Promise<void> {
  const s = st().sessions[id];
  if (!s) return;
  if (s.pending_count > 0) {
    st().toast(`Answer the open ${s.status === "waiting_approval" ? "approval" : "question"} first.`, "warn");
    return;
  }
  if (s.blocker && !opts.force) {
    st().openDialog({
      kind: "confirm",
      title: "Accept anyway?",
      message: "The last turn failed. Accept anyway?",
      confirmLabel: "Accept anyway",
      focusCancel: true,
      onConfirm: () => void acceptWork(id, { force: true }),
    });
    return;
  }
  const from = positionOf(id);
  try {
    st().upsertSession(await client().workAccept(id, !!opts.force));
  } catch (e) {
    st().toast(errorCode(e) === "pending_open" ? "Answer the open approval or question first." : `Could not accept: ${failure(e)}`, "error");
    return;
  }
  st().toast(`Accepted “${s.title}”`, "info", { actions: [{ label: "Undo", run: () => void unacceptWork(id) }] });
  advanceAfter(id, from);
}

/** Put `id`'s accepted result back in Ready for review. */
export async function unacceptWork(id: string): Promise<void> {
  try {
    st().upsertSession(await client().workUnaccept(id));
  } catch (e) {
    st().toast(errorCode(e) === "not_accepted" ? "There is no accepted result to take back." : `Could not undo: ${failure(e)}`, "error");
  }
}

/** Park `id` until `until` (null: until brought back). */
export async function laterWork(id: string, until: Date | null): Promise<void> {
  const from = positionOf(id);
  try {
    st().upsertSession(await client().workLater(id, until ? until.toISOString() : null));
  } catch (e) {
    st().toast(errorCode(e) === "in_past" ? "Pick a time in the future." : `Could not park it: ${failure(e)}`, "error");
    return;
  }
  advanceAfter(id, from);
}

export async function bringBackWork(id: string): Promise<void> {
  try {
    st().upsertSession(await client().workBringBack(id));
  } catch (e) {
    st().toast(`Could not bring it back: ${failure(e)}`, "error");
  }
}

/** Clear `id`'s blocker; it goes back to what it was before the turn failed. */
export async function dismissBlocker(id: string): Promise<void> {
  const from = positionOf(id);
  try {
    st().upsertSession(await client().workDismiss(id));
  } catch (e) {
    st().toast(`Could not dismiss: ${failure(e)}`, "error");
    return;
  }
  advanceAfter(id, from);
}

/** "Accept all…" on the Ready heading: asks first, listing every session it accepts. Never bound to a key. */
export function acceptAll(list: Session[]) {
  if (!list.length) return;
  st().openDialog({
    kind: "confirm",
    title: `Accept ${list.length} ${list.length === 1 ? "result" : "results"}?`,
    message: list.map((s) => `• ${s.title}`).join("\n"),
    confirmLabel: "Accept all",
    focusCancel: true,
    onConfirm: () => {
      void (async () => {
        let failed = 0;
        for (const s of list) {
          try {
            st().upsertSession(await client().workAccept(s.id));
          } catch {
            failed++;
          }
        }
        st().toast(failed ? `Accepted ${list.length - failed} of ${list.length}; ${failed} could not be accepted.` : `Accepted ${list.length} ${list.length === 1 ? "result" : "results"}`, failed ? "warn" : "info");
      })();
    },
  });
}
