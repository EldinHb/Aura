/**
 * The Desk (addendum §1): one keyboard queue of what needs the user, with the
 * item's own card in the middle and its context beside it. Needs you, then
 * Ready, then the staged actions; the Later and Waiting rows coming up below.
 * Moving does not mark anything seen until an item has shown for a second;
 * after an action that resolves an item the next one in its group comes up
 * (Esc stays). Esc leaves the Desk.
 */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { AirlockAction, Approval, Session, UserInputRequest } from "../../gen";
import { setFocus } from "../../commands/core";
import { formatKeys } from "../../lib/keymap";
import { isMac } from "../../lib/platform";
import { selectWorkLeaders, selectWorkQueues, acceptWork, dismissBlocker, reviewWhatsThere } from "../../state/workQueue";
import { forestOf } from "../../state/forest";
import { useStore } from "../../state/store";
import { WORK_LABEL, middleTruncate, reasonText, stateIcon, whenText } from "../../state/work";
import { stagedActions, useWorkViews } from "../../state/workViews";
import { ApprovalCard } from "../transcript/ApprovalCard";
import { UserInputCard } from "../transcript/UserInputCard";
import { AirlockCard } from "./AirlockCard";
import { BlockerBanner } from "./BlockerBanner";
import { ResultCard } from "./ResultCard";
import { CollisionList, EnvelopeMeter, EnvelopeOptions, envelopeScopeOf } from "./WorkContext";
import { startFix } from "./fix";
import { cachedResult } from "../../state/results";
import { StagedChip } from "./InspectorWork";
import { ElsewhereCard, openOn } from "./ElsewhereCard";
import { computerName, useComputers } from "../../state/computers";
import { elsewhereQueues, useElsewhereAirlock } from "../../state/elsewhere";

export type DeskGroup = "needs_you" | "review" | "staged";
/** `computer`: set for an item of a computer that is not shown. */
export type DeskItem = { key: string; group: DeskGroup; session: Session; action?: AirlockAction; computer?: string };

/** Another computer's part of the queue. */
export type DeskElsewhere = { computer: string; queues: { needs_you: Session[]; review: Session[] }; staged: AirlockAction[]; sessions: Record<string, Session> };

const GROUP_LABEL: Record<DeskGroup, string> = { needs_you: "Needs you", review: "Ready", staged: "Staged" };
const GROUPS: DeskGroup[] = ["needs_you", "review", "staged"];
/** How long the resolved item stays before the next one comes up. */
export const DESK_NEXT_MS = 600;
/** How long an item shows before it counts as seen. */
const SEEN_AFTER_MS = 1000;

/**
 * The Desk's queue: Needs you and Ready leaders in their order, then staged
 * actions oldest first; in each group the computer shown first, then the
 * others (`elsewhere`), each item with its computer.
 */
export function deskItems(queues: { needs_you: Session[]; review: Session[] }, staged: AirlockAction[], sessions: Record<string, Session>, elsewhere: DeskElsewhere[] = []): DeskItem[] {
  const prefix = (computer?: string) => (computer ? `c:${computer}:` : "");
  const all = [{ computer: undefined as string | undefined, queues, staged, sessions }, ...elsewhere];
  const group = (g: "needs_you" | "review") => all.flatMap((c) => c.queues[g].map((s) => ({ key: `${prefix(c.computer)}s:${s.id}`, group: g, session: s, computer: c.computer })));
  return [
    ...group("needs_you"),
    ...group("review"),
    ...all.flatMap((c) => c.staged.flatMap((a) => {
      const s = c.sessions[a.session_id] ?? c.sessions[a.leader_id];
      return s ? [{ key: `${prefix(c.computer)}a:${a.id}`, group: "staged" as const, session: s, action: a, computer: c.computer }] : [];
    })),
  ];
}

/** The other computers' part of the Desk, from their tracked sessions and staged actions. */
function useElsewhere(): DeskElsewhere[] {
  const shown = useStore((s) => s.computer);
  const all = useComputers((s) => s.sessions);
  const airlock = useElsewhereAirlock((s) => s.byComputer);
  return useMemo(
    () => elsewhereQueues(all, shown).map((e) => ({ ...e, staged: stagedActions(airlock[e.computer] ?? {}), sessions: all[e.computer] ?? {} })),
    [all, shown, airlock],
  );
}

/** Where the cursor goes when `gone` (at `index`, in `group`) left the queue: the next in its group, else the next group's first. */
export function nextAfter(items: DeskItem[], group: DeskGroup, index: number): DeskItem | null {
  const same = items.filter((i) => i.group === group);
  if (same.length) return same[Math.min(index, same.length - 1)];
  for (const g of GROUPS.slice(GROUPS.indexOf(group) + 1)) {
    const first = items.find((i) => i.group === g);
    if (first) return first;
  }
  return items[0] ?? null;
}

/** Whether the session's result has criteria to tick (its full result is loaded). */
function hasCriteria(s: Session): boolean {
  const turn = s.result?.turn_id;
  return !!turn && (cachedResult(s.id, turn)?.proof?.criteria.length ?? 0) > 0;
}

/** The Later rows with a time and the Waiting rows, next first: not items, a look ahead. */
function upcoming(leaders: { session: Session; state: string }[]): { session: Session; text: string; at: string }[] {
  return leaders
    .flatMap(({ session: s, state }) => {
      if (state === "later" && s.later?.until) return [{ session: s, text: `Back ${whenText(s.later.until)}`, at: s.later.until }];
      if (state === "waiting") return [{ session: s, text: reasonText(s) || "Waiting", at: s.work_since ?? s.last_activity }];
      return [];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** The session whose open approval or question a Needs you item is about: the leader, or the worker that asks. */
function asker(leader: Session, sessions: Record<string, Session>): Session {
  if (leader.pending_count > 0) return leader;
  return forestOf(sessions).liveDescendantsOf(leader.id).find((w) => w.pending_count > 0) ?? leader;
}

/** A Needs you item's card: its approvals and questions, its blocker, or why it needs the user. */
function NeedsYouCard({ session }: { session: Session }) {
  const sessions = useStore((s) => s.sessions);
  const target = asker(session, sessions);
  const t = useStore((s) => s.transcripts[target.id]);
  const client = useStore((s) => s.client);
  // What the daemon holds open, when the history has none of it (an approval from before a restart, say).
  const [open, setOpen] = useState<{ approvals: Approval[]; inputs: UserInputRequest[] } | null>(null);
  useEffect(() => {
    if (target.pending_count > 0) useStore.getState().loadTranscript(target.id);
  }, [target.id, target.pending_count]);
  const fromHistory = { approvals: Object.values(t?.approvals ?? {}), inputs: Object.values(t?.inputs ?? {}) };
  const historyHasNone = !!t?.loaded && !fromHistory.approvals.length && !fromHistory.inputs.length;
  useEffect(() => {
    setOpen(null);
    if (!historyHasNone || target.pending_count === 0 || !client) return;
    let on = true;
    client.pending().then(
      (p) => on && setOpen({ approvals: p.approvals.filter((a) => a.session_id === target.id), inputs: p.inputs.filter((q) => q.session_id === target.id) }),
      () => on && setOpen({ approvals: [], inputs: [] }),
    );
    return () => {
      on = false;
    };
  }, [historyHasNone, target.id, target.pending_count, client]);
  const shown = historyHasNone ? open ?? { approvals: [], inputs: [] } : fromHistory;
  const approvals = [...shown.approvals].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const inputs = [...shown.inputs].sort((a, b) => a.created_at.localeCompare(b.created_at));
  // Still finding out what it asks: the history loads, then the daemon's open requests.
  const finding = target.pending_count > 0 && !approvals.length && !inputs.length && (!t?.loaded || (historyHasNone && open === null));
  const envelope = session.blocker?.kind === "envelope" ? session.blocker.envelope_id : null;
  return (
    <>
      {target !== session && <div className="dim desk-asker">{target.title} asks:</div>}
      {approvals.map((a) => <ApprovalCard key={a.id} approval={a} sessionId={target.id} cursor={false} />)}
      {inputs.map((q) => <UserInputCard key={q.id} request={q} sessionId={target.id} cursor={false} />)}
      {finding && <div className="dim">Loading what it asks…</div>}
      {session.blocker && <BlockerBanner session={session} />}
      {envelope && <EnvelopeOptions envelopeId={envelope} sessionId={session.id} />}
      {!session.blocker && !finding && !approvals.length && !inputs.length && (
        <div className="card desk-reason">
          <p>{reasonText(session) || WORK_LABEL.needs_you}</p>
          <button type="button" className="btn small primary" data-command="session.select" data-primary onClick={() => useStore.getState().select(session.id)}>Open the session <kbd>o</kbd></button>
        </div>
      )}
    </>
  );
}

/** The right column: where the item is, its branch, envelope, overlaps and PR. */
function Context({ item }: { item: DeskItem }) {
  const s = item.session;
  const sessions = useStore((st) => st.sessions);
  const workspace = useStore((st) => st.workspaces.find((w) => w.id === s.workspace)?.name);
  const leader = forestOf(sessions).leaderOf(s);
  const pr = s.prs?.[0] ?? s.result?.pr ?? null;
  return (
    <aside className="desk-context" aria-label="Context">
      <h3>{s.title}</h3>
      {item.computer && <div><span className="chip computer">{computerName(item.computer)}</span></div>}
      {workspace && !item.computer && <div className="dim">in {workspace}</div>}
      {!s.folderless && <div className="mono dim" title={s.cwd}>{s.worktree ? s.worktree.repo_root.split("/").pop() : s.cwd.split("/").pop()}</div>}
      {s.worktree && <div>⎇ {s.worktree.branch}</div>}
      <EnvelopeMeter scope={envelopeScopeOf(s, leader)} />
      <CollisionList sessionId={s.id} />
      {pr && <div>PR #{pr.number} · {pr.title}</div>}
      <button type="button" className="btn small" data-command="session.select" onClick={() => (item.computer ? openOn(item.computer, s.id) : useStore.getState().select(s.id))}>
        {item.computer ? `Open on ${computerName(item.computer)}` : "Open session"} <kbd>o</kbd>
      </button>
    </aside>
  );
}

/** A row of the queue. */
function QueueRow({ item, on, onPick }: { item: DeskItem; on: boolean; onPick: () => void }) {
  const s = item.session;
  const icon = item.action ? { glyph: "⇪", label: "Staged", tone: "warn" } : stateIcon(item.group === "review" ? "review" : "needs_you", s.work_reason ?? { kind: "none" });
  const computer = item.computer ? computerName(item.computer) : null;
  const text = item.action ? item.action.summary : reasonText(s) || s.title;
  return (
    <button type="button" role="option" aria-selected={on} className={clsx("desk-row", on && "on")} data-hint data-desk-key={item.key} tabIndex={on ? 0 : -1} onClick={onPick}
      aria-label={`${s.title}${computer ? ` on ${computer}` : ""}, ${item.action ? "staged" : WORK_LABEL[item.group === "review" ? "review" : "needs_you"].toLowerCase()}, ${text}`}>
      <span className={clsx("work-icon", icon.tone)} aria-hidden>{icon.glyph}</span>
      <span className="desk-row-text">
        <span className="desk-row-title">{s.title}</span>
        <span className="dim">{middleTruncate(text, 60)}</span>
        {!item.action && !item.computer && <StagedChip leaderId={s.id} />}
        {computer && <span className="chip computer">{computer}</span>}
      </span>
    </button>
  );
}

export function Desk() {
  const sessions = useStore((s) => s.sessions);
  const queues = useStore((s) => selectWorkQueues(s));
  const airlock = useWorkViews((s) => s.airlock);
  const collisions = useWorkViews((s) => Object.values(s.collisions).flat().length);
  const client = useStore((s) => s.client);
  const elsewhere = useElsewhere();
  const items = useMemo(() => deskItems(queues, stagedActions(airlock), sessions, elsewhere), [queues, airlock, sessions, elsewhere]);
  const leaders = useMemo(() => selectWorkLeaders({ sessions }), [sessions]);
  const coming = useMemo(() => upcoming(leaders), [leaders]);
  const working = leaders.filter((l) => l.state === "working").length;
  const target = useDeskTarget((s) => s.key);
  const [cursor, setCursor] = useState<string | null>(() => (target && items.some((i) => i.key === target) ? target : items[0]?.key ?? null));
  // Opened again at an item (⌘J, a notification): the cursor goes there.
  useEffect(() => {
    if (!target) return;
    if (items.some((i) => i.key === target)) setCursor(target);
    useDeskTarget.setState({ key: null });
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps
  // The item just resolved: it stays on screen until the next one comes up, or Esc keeps it.
  const [held, setHeld] = useState<DeskItem | null>(null);
  const [asking, setAsking] = useState(false);
  const [showCollisions, setShowCollisions] = useState(false);
  const last = useRef<{ item: DeskItem; index: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const current = items.find((i) => i.key === cursor) ?? null;
  const shown = current ?? held;

  // Remember where the cursor's item is, to find the next one when it leaves the queue.
  useEffect(() => {
    if (current) last.current = { item: current, index: items.filter((i) => i.group === current.group).indexOf(current) };
  }, [current, items]);

  // Next after acting: the item left the queue; show it resolved for a moment, then move on to
  // the next of its group in the queue as it is then. The sessions update several times meanwhile,
  // so the timer is the Desk's, not this effect run's; Esc cancels it.
  const nextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(items);
  latest.current = items;
  useEffect(() => {
    if (current || held || !cursor || !last.current) {
      if (!cursor && items.length) setCursor(items[0].key);
      return;
    }
    const gone = last.current;
    setHeld(gone.item);
    nextTimer.current = setTimeout(() => {
      nextTimer.current = null;
      setHeld(null);
      setAsking(false);
      setCursor(nextAfter(latest.current, gone.item.group, gone.index)?.key ?? null);
    }, DESK_NEXT_MS);
  }, [current, cursor, items]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    if (nextTimer.current) clearTimeout(nextTimer.current);
  }, []);

  // Seen after a second on screen, not by moving past (on the computer shown; another one keeps its own).
  useEffect(() => {
    const s = current?.session;
    if (!s?.attention || !client || current?.computer) return;
    const timer = setTimeout(() => void client.markSeen(s.id).then((x) => useStore.getState().upsertSession(x), () => {}), SEEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [current?.key, current?.session.attention, client]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    root.current?.querySelector<HTMLElement>(".desk-row.on")?.focus({ preventScroll: false });
  }, [cursor]);

  /** The user moves on themselves: no next item comes up after them. */
  const stopNext = () => {
    if (nextTimer.current) clearTimeout(nextTimer.current);
    nextTimer.current = null;
    setHeld(null);
  };
  const move = (d: number) => {
    if (!items.length) return;
    stopNext();
    setAsking(false);
    const i = current ? items.indexOf(current) : -1;
    setCursor(items[Math.max(0, Math.min(items.length - 1, i + d))].key);
  };
  const card = () => root.current?.querySelector<HTMLElement>(".desk-card");
  const press = (sel: string) => card()?.querySelector<HTMLElement>(sel)?.click();
  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable=true]")) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        root.current?.querySelector<HTMLElement>(".desk-row.on")?.focus();
      }
      return;
    }
    const inQuestion = !!target.closest("[data-input-id]");
    const key = e.key;
    let handled = true;
    if (key === "Escape") {
      if (nextTimer.current) {
        // Stay: the resolved item stays shown until the user moves.
        clearTimeout(nextTimer.current);
        nextTimer.current = null;
      } else if (held) setHeld(null);
      else if (target.closest(".desk-card")) root.current?.querySelector<HTMLElement>(".desk-row.on")?.focus();
      else useStore.getState().setDeskOpen(false);
    } else if (inQuestion) {
      handled = false;
    } else if (key === "j" || key === "ArrowDown") move(1);
    else if (key === "k" || key === "ArrowUp") move(-1);
    else if (!current) handled = false;
    else if (key === "o") {
      if (current.computer) openOn(current.computer, current.session.id);
      else useStore.getState().select(current.session.id);
    }
    else if (key === "Enter" && !target.closest(".desk-card")) {
      const primary = card()?.querySelector<HTMLElement>("[data-primary], [data-input-id], .btn.primary, button");
      primary?.focus();
    } else if (current.computer) {
      // Another computer's item: its card's own buttons.
      if (key === "y") press('[data-command="approval.accept"]');
      else if (key === "Y") press('[data-command="approval.accept_for_session"]');
      else if (key === "n") press('[data-command="approval.decline"]');
      else if (key === "V") press('[data-command="work.accept"]');
      else if (key === "d") press('[data-command="work.dismiss"]');
      else handled = false;
    } else if (current.group === "staged") {
      if (key === "n") press("[data-airlock-decline-btn]");
      else if (key === "v") press("[data-airlock-payload-btn]");
      else handled = false;
    } else if (current.group === "needs_you") {
      const s = current.session;
      if (key === "y") press('[data-command="approval.accept"]');
      else if (key === "Y") press('[data-command="approval.accept_for_session"]');
      else if (key === "n") press('[data-command="approval.decline"]');
      else if (key === "e") press('[data-command="approval.edit_input"]');
      else if (key === "r" && s.blocker?.kind === "envelope") void reviewWhatsThere(s.id);
      else if (key === "r" && s.blocker) void client?.send(s.id, { text: "Continue." });
      else if (key === "d" && s.blocker) void dismissBlocker(s.id);
      else if (key === "+" && s.blocker?.kind === "envelope") press("[data-envelope-raise]");
      else handled = false;
    } else if (current.group === "review") {
      const s = current.session;
      if (key === "V") void acceptWork(s.id);
      else if (key === "a") setAsking(true);
      else if (key === "z") useStore.getState().openDialog({ kind: "later", sessionId: s.id });
      else if (key === "F") startFix(s.id);
      else handled = false;
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const count = (g: DeskGroup) => items.filter((i) => i.group === g).length;
  const k = (keys: string) => formatKeys(keys, isMac);
  return (
    <div className="desk" ref={root} data-keynav data-own-escape role="region" aria-label="Desk" onKeyDown={onKeyDown}>
      <header className="desk-head">
        <h2>Desk</h2>
        <span>{count("needs_you")} need you · {count("review")} ready · {count("staged")} staged</span>
        {collisions > 0 && (
          <button type="button" className="chip warn linkish" data-hint aria-expanded={showCollisions} onClick={() => setShowCollisions((v) => !v)}>
            {collisions} {collisions === 1 ? "collision" : "collisions"}
          </button>
        )}
        <span className="spacer" />
        <span className="dim"><kbd>j</kbd>/<kbd>k</kbd> move · <kbd>Enter</kbd> card · <kbd>o</kbd> open · <kbd>Esc</kbd> back</span>
      </header>
      {showCollisions && <div className="desk-collisions"><CollisionList /></div>}
      {items.length === 0 && !held ? (
        <div className="desk-empty">
          <h3>Desk is clear.</h3>
          {working > 0 && <button type="button" className="btn small text" data-command="focus.sidebar" onClick={() => { useStore.getState().setDeskOpen(false); setFocus("sidebar"); }}>Working: {working}</button>}
          {coming.length > 0 && (
            <ul className="desk-upcoming">
              {coming.slice(0, 8).map((u) => <li key={u.session.id}>{u.text}: {u.session.title}</li>)}
            </ul>
          )}
        </div>
      ) : (
        <div className="desk-body">
          <nav className="desk-queue" aria-label="Queue">
            <div role="listbox" aria-label="What needs you">
              {GROUPS.map((g) => {
                const list = items.filter((i) => i.group === g);
                if (!list.length) return null;
                return (
                  <div key={g} role="group" aria-label={GROUP_LABEL[g]}>
                    <div className="desk-group">{GROUP_LABEL[g]} <span className="dim">{list.length}</span></div>
                    {list.map((i) => <QueueRow key={i.key} item={i} on={i.key === cursor} onPick={() => { stopNext(); setCursor(i.key); }} />)}
                  </div>
                );
              })}
            </div>
            {coming.length > 0 && (
              <div className="desk-upcoming" aria-label="Coming up">
                <div className="desk-group">Upcoming</div>
                {coming.slice(0, 5).map((u) => <div key={u.session.id} className="dim">{u.text}: {u.session.title}</div>)}
              </div>
            )}
          </nav>
          <main className="desk-card" aria-live="polite">
            {held && <div className="desk-resolved" role="status">Done ✓ <span className="dim">· <kbd>Esc</kbd> stay</span></div>}
            {shown?.computer ? (
              <ElsewhereCard computer={shown.computer} session={shown.session} group={shown.group} action={shown.action} sessions={elsewhere.find((e) => e.computer === shown.computer)?.sessions ?? {}} />
            ) : shown?.action ? (
              <AirlockCard action={airlock[shown.action.id] ?? shown.action} />
            ) : shown?.group === "needs_you" ? (
              <NeedsYouCard session={sessions[shown.session.id] ?? shown.session} />
            ) : shown ? (
              <>
                <ResultCard session={sessions[shown.session.id] ?? shown.session} place="desk" onAsk={() => setAsking(true)} />
                {asking && <AskInline sessionId={shown.session.id} onDone={() => setAsking(false)} />}
              </>
            ) : null}
            {shown?.group === "review" && !shown.computer && (
              <div className="dim desk-keys">
                <kbd>{k("shift+v")}</kbd> accept · <kbd>a</kbd> ask · <kbd>z</kbd> later · <kbd>{k("shift+f")}</kbd> fix
                {hasCriteria(shown.session) && <> · <kbd>c</kbd> tick a criterion</>}
              </div>
            )}
          </main>
          {shown && <Context item={shown} />}
        </div>
      )}
    </div>
  );
}

/** Ask about this, on the Desk: a follow-up message from under the card. */
function AskInline({ sessionId, onDone }: { sessionId: string; onDone: () => void }) {
  const client = useStore((s) => s.client);
  const toast = useStore((s) => s.toast);
  const [text, setText] = useState("");
  const send = async () => {
    if (!client || !text.trim()) return;
    try {
      await client.send(sessionId, { text: text.trim() });
      onDone();
    } catch (e) {
      toast(`Could not send: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };
  return (
    <form className="desk-ask" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label htmlFor={`ask-${sessionId}`}>Ask about this</label>
      <textarea id={`ask-${sessionId}`} rows={3} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="A follow-up question; the next result replaces this one (⌘↩ to send)"
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
      <div className="row-controls">
        <button type="submit" className="btn small primary" data-hint disabled={!text.trim()}>Send</button>
        <button type="button" className="btn small" data-hint onClick={onDone}>Cancel</button>
      </div>
    </form>
  );
}

/** The item the Desk opens at: a notification's staged action, say. Null: the first. */
export const useDeskTarget = create<{ key: string | null }>(() => ({ key: null }));

/** Open the Desk, at `key` (`s:<session>` or `a:<action>`) or at its first item. */
export function openDesk(key: string | null = null) {
  useDeskTarget.setState({ key });
  useStore.getState().setDeskOpen(true);
}

/** Whether the Desk has anything for the user, on any connected computer. */
export function deskHasItems(): boolean {
  const st = useStore.getState();
  const q = selectWorkQueues(st);
  if (q.needs_you.length + q.review.length + stagedActions(useWorkViews.getState().airlock).length > 0) return true;
  const others = elsewhereQueues(useComputers.getState().sessions, st.computer);
  return others.some((e) => e.queues.needs_you.length + e.queues.review.length > 0) || Object.values(useElsewhereAirlock.getState().byComputer).some((a) => stagedActions(a).length > 0);
}
