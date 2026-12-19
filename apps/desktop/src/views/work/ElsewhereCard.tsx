/**
 * A Desk item on a computer that is not shown: what it needs, with the
 * actions that are safe from here, which go to that computer's daemon (an
 * approval, a dismiss, an Accept without serious gaps). Anything more (an
 * answer, a staged action's hold-to-confirm, a result with serious gaps)
 * opens there.
 */
import { useEffect, useState } from "react";
import type { AirlockAction, Approval, ApprovalOption, Session } from "../../gen";
import { clientOf, computerName, switchComputer } from "../../state/computers";
import { forestOf } from "../../state/forest";
import { SERIOUS_GAPS, gapKindText } from "../../state/results";
import { useStore } from "../../state/store";
import { filesText, reasonText, testsText } from "../../state/work";
import { warningText } from "./AirlockCard";

/** Show session `id` on computer `computer`. */
export function openOn(computer: string, id: string) {
  void switchComputer(computer).then(() => useStore.getState().select(id));
}

function useAct() {
  const toast = useStore((s) => s.toast);
  return async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
}

const OPTION_LABEL: Partial<Record<ApprovalOption, string>> = { accept: "Accept", accept_for_session: "Accept for session", decline: "Decline" };

/** The open approvals of the session that asks, from that computer's daemon. */
function Approvals({ computer, target }: { computer: string; target: Session }) {
  const [list, setList] = useState<Approval[] | null>(null);
  const act = useAct();
  useEffect(() => {
    let on = true;
    clientOf(computer)?.pending().then((p) => on && setList(p.approvals.filter((a) => a.session_id === target.id)), () => on && setList([]));
    return () => {
      on = false;
    };
  }, [computer, target.id, target.pending_count]);
  if (list === null) return <div className="dim">Loading what it asks…</div>;
  return (
    <>
      {list.map((a) => {
        const command = typeof a.payload.command === "string" ? a.payload.command : null;
        return (
          <div key={a.id} className="card desk-elsewhere-approval" data-approval-id={a.id}>
            <div className="card-head"><strong>{a.title}</strong></div>
            {a.description && <p className="dim">{a.description}</p>}
            {command && <pre className="mono">{command}</pre>}
            <div className="row-controls">
              {(["accept", "accept_for_session", "decline"] as const).filter((o) => a.options.includes(o)).map((o) => (
                <button key={o} type="button" className={`btn small${o === "accept" ? " primary" : o === "decline" ? " danger" : ""}`} data-command={`approval.${o}`}
                  onClick={() => void act(() => clientOf(computer)!.respondApproval(a.session_id, a.id, { option: o, updated_input: null, message: null }))}>
                  {OPTION_LABEL[o]}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      {target.pending_count > list.length && (
        <button type="button" className="btn small" data-primary data-command="session.select" onClick={() => openOn(computer, target.id)}>Answer on {computerName(computer)}</button>
      )}
    </>
  );
}

export function ElsewhereCard({ computer, session, group, action, sessions }: { computer: string; session: Session; group: "needs_you" | "review" | "staged"; action?: AirlockAction; sessions: Record<string, Session> }) {
  const act = useAct();
  const name = computerName(computer);
  const client = clientOf(computer);
  if (action) {
    return (
      <section className="card airlock-card" data-work-card="airlock" tabIndex={-1} aria-label={`Staged on ${name}: ${action.summary}`}>
        <div className="card-head"><span className="chip computer">{name}</span><strong>{action.summary}</strong></div>
        {action.argv.length > 0 && <pre className="airlock-argv">{action.argv.join(" ")}</pre>}
        {action.warnings.length > 0 && <ul className="airlock-warnings">{action.warnings.map((w) => <li key={w}>⚠ {warningText(w, action)}</li>)}</ul>}
        <button type="button" className="btn small primary" data-primary data-command="session.select" onClick={() => openOn(computer, action.session_id)}>Confirm on {name}</button>
      </section>
    );
  }
  if (group === "needs_you") {
    const target = session.pending_count > 0 ? session : forestOf(sessions).liveDescendantsOf(session.id).find((w) => w.pending_count > 0) ?? session;
    return (
      <section className="desk-elsewhere" data-work-card={session.blocker ? "blocker" : "pending"} tabIndex={-1}>
        <div className="card-head"><span className="chip computer">{name}</span><span>{reasonText(session) || "Needs you"}</span></div>
        {target.pending_count > 0 && <Approvals computer={computer} target={target} />}
        {session.blocker && (
          <div className="row-controls">
            <button type="button" className="btn small" data-command="work.dismiss" onClick={() => void act(() => client!.workDismiss(session.id))}>Dismiss</button>
          </div>
        )}
        <button type="button" className="btn small" data-command="session.select" onClick={() => openOn(computer, session.id)}>Open on {name} <kbd>o</kbd></button>
      </section>
    );
  }
  const r = session.result;
  const serious = (r?.gaps ?? []).filter((g) => SERIOUS_GAPS.has(g));
  return (
    <section className="card result-card result-desk review" data-work-card="result" tabIndex={-1}>
      <div className="card-head"><span className="chip computer">{name}</span><span>Result</span></div>
      {r && <p>{r.outcome_line}</p>}
      {r && <div className="dim">{r.files ? `${filesText(r)} · ` : ""}{testsText(r)}</div>}
      {r?.gaps?.length ? <ul className="result-gaps">{r.gaps.map((g) => <li key={g}>⚠ {gapKindText(g)}</li>)}</ul> : null}
      <div className="row-controls">
        {serious.length === 0 && (
          <button type="button" className="btn small primary" data-primary data-command="work.accept" onClick={() => void act(() => client!.workAccept(session.id, { acknowledged_gaps: r?.gaps ?? [] }))}>Accept</button>
        )}
        <button type="button" className="btn small" data-command="session.select" onClick={() => openOn(computer, session.id)}>{serious.length ? `Review on ${name}` : `Open on ${name}`} <kbd>o</kbd></button>
      </div>
    </section>
  );
}
