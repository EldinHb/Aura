/**
 * Work commands (docs: target-flow-spec §4.4–4.9): Next, Accept, Undo,
 * Later, Fix…, dismissing a blocker and toggling unread. Each acts on the
 * sidebar's cursor row while the sidebar has the keyboard, else on the
 * session shown. No command accepts in bulk; "Accept all…" is only on the
 * Ready for review heading, behind a confirmation.
 */
import { registerCommands } from "../lib/commands";
import type { Session } from "../gen";
import { selectSelected, useStore } from "../state/store";
import { acceptWork, bringBackWork, dismissBlocker, goNext, unacceptWork } from "../state/workQueue";
import { startFix } from "../views/work/fix";
import { openDesk } from "../views/work/Desk";



function st() {
  return useStore.getState();
}

/** The session a work key acts on: the sidebar's cursor row while the sidebar has the keyboard, else the one shown. */
export function workTarget(): Session {
  const s = st();
  const id = s.focus === "sidebar" ? s.sidebarCursor ?? s.selectedId : s.selectedId;
  const session = id ? s.sessions[id] : selectSelected(s);
  if (!session) throw new Error("no session selected");
  return session;
}

/** Later (z): the menu, or on a parked session, bring it back. */
function later() {
  const s = workTarget();
  if (s.later) void bringBackWork(s.id);
  else st().openDialog({ kind: "later", sessionId: s.id });
}

/** m: mark the session unread again, or read. */
async function toggleUnread() {
  const s = workTarget();
  const client = st().client;
  if (!client) throw new Error("not connected to the daemon");
  if (s.attention) st().upsertSession(await client.markSeen(s.id));
  else st().upsertSession(await client.markUnread(s.id));
}

export function registerWorkCommands() {
  return registerCommands([
    { id: "work.next", title: "Next needing me: the Desk at its first item", group: "Work", keywords: ["queue", "review", "next", "inbox", "triage", "desk"], run: () => openDesk() },
    { id: "desk.open", title: "Desk: what needs me", group: "Work", keywords: ["desk", "home", "queue", "triage"], run: () => openDesk() },
    { id: "desk.close", title: "Leave the Desk", group: "Work", hidden: true, run: () => st().setDeskOpen(false) },
    { id: "work.queue-prev", title: "Previous in this queue", group: "Work", when: "queue", hidden: true, run: () => goNext(-1) },
    { id: "work.queue-next", title: "Next in this queue", group: "Work", when: "queue", hidden: true, run: () => goNext(1) },
    { id: "work.accept", title: "Accept the result", group: "Work", keywords: ["approve", "done", "review"], when: "hasSelection", run: () => acceptWork(workTarget().id) },
    { id: "work.unaccept", title: "Back to Ready for review (undo Accept)", group: "Work", keywords: ["unaccept", "undo", "reopen"], when: "hasSelection", run: () => unacceptWork(workTarget().id) },
    { id: "work.later", title: "Later… (park until a time, or bring back)", group: "Work", keywords: ["snooze", "park", "defer", "bring back"], when: "hasSelection", run: later },
    { id: "work.fix", title: "Fix… (follow up on finished work)", group: "Work", keywords: ["bug", "regression", "follow up", "iterate"], when: "hasSelection", run: () => startFix(workTarget().id) },
    { id: "work.dismiss", title: "Dismiss the failure (clear the blocker)", group: "Work", keywords: ["blocker", "failed", "crashed"], when: "hasSelection", run: () => dismissBlocker(workTarget().id) },
    { id: "session.toggle-unread", title: "Mark unread / read", group: "Session", keywords: ["unread", "seen", "bold"], when: "hasSelection", run: toggleUnread },
  ]);
}
