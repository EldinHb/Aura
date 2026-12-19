/**
 * The Inspector's work sections beside the Result (addendum §3.6, §4.4, §5.4):
 * the session's Airlock history, the worktrees it overlaps with, and its
 * envelope.
 */
import { useEffect, useState } from "react";
import type { AirlockAction, Session } from "../../gen";
import { useStore } from "../../state/store";
import { forestOf } from "../../state/forest";
import { collisionsOf, envelopeOf, useWorkViews } from "../../state/workViews";
import { AirlockCard } from "./AirlockCard";
import { CollisionList, EnvelopeEditor, EnvelopeMeter, envelopeScopeOf } from "./WorkContext";

/** Every action the session's agents staged, newest first, with their receipts. */
export function AirlockSection({ s }: { s: Session }) {
  const client = useStore((st) => st.client);
  const live = useWorkViews((st) => st.airlock);
  const [history, setHistory] = useState<AirlockAction[]>([]);
  useEffect(() => {
    if (!client) return;
    let on = true;
    client.airlockList({ leader_id: s.id }).then((list) => on && setHistory(list), () => on && setHistory([]));
    return () => {
      on = false;
    };
  }, [client, s.id]);
  // Events keep the list current between loads.
  const byId = new Map(history.map((a) => [a.id, a]));
  for (const a of Object.values(live)) if (a.leader_id === s.id || a.session_id === s.id) byId.set(a.id, a);
  const list = [...byId.values()].sort((a, b) => b.staged_at.localeCompare(a.staged_at));
  if (!list.length) return null;
  return (
    <div className="inspector-section airlock-section">
      <h4>Airlock</h4>
      <div className="airlock-history">{list.slice(0, 10).map((a) => <AirlockCard key={a.id} action={a} />)}</div>
    </div>
  );
}

/** The other sessions whose worktrees change the same files. */
export function OverlapsSection({ s }: { s: Session }) {
  const n = useWorkViews((st) => collisionsOf(st.collisions, s.id).length);
  if (!n) return null;
  return (
    <div className="inspector-section">
      <h4>Overlaps</h4>
      <CollisionList sessionId={s.id} />
    </div>
  );
}

/** "Envelope: none · Set…", or its meter with Change…. A feature's envelope covers its owner and workers. */
export function EnvelopeSection({ s }: { s: Session }) {
  const sessions = useStore((st) => st.sessions);
  const leader = forestOf(sessions).leaderOf(s);
  const scope = envelopeScopeOf(s, leader);
  const e = useWorkViews((st) => envelopeOf(st.envelopes, scope));
  const [editing, setEditing] = useState(false);
  if (s.mode !== "structured") return null;
  return (
    <div className="inspector-section envelope-section">
      <h4>Envelope{scope.kind === "feature" ? " (the feature)" : ""}</h4>
      {e ? <EnvelopeMeter scope={scope} /> : !editing && <span className="dim">None</span>}
      {editing ? (
        <EnvelopeEditor scope={scope} onDone={() => setEditing(false)} />
      ) : (
        <button type="button" className="btn small" data-hint onClick={() => setEditing(true)}>{e ? "Change…" : "Set…"}</button>
      )}
    </div>
  );
}

/** "2 staged": a row chip for actions waiting in the session's tree. */
export function StagedChip({ leaderId }: { leaderId: string }) {
  const n = useWorkViews((st) => Object.values(st.airlock).filter((a) => a.status === "staged" && (a.leader_id === leaderId || a.session_id === leaderId)).length);
  if (!n) return null;
  return <span className="chip warn staged" title="External actions waiting for your confirmation (Desk ⌘0)">{n} staged</span>;
}
