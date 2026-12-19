/**
 * The Handover screen (addendum §6): after hours away, what happened, in
 * five blocks: spend, what needs the user's judgement, what is ready, what
 * still runs, what shipped. Its counts stay as they were when it opened.
 * Enter starts at the Desk; Esc dismisses it; either moves the marker.
 */
import { useEffect, useRef, useState } from "react";
import { usage } from "../../features/usage/state";
import type { Recap, RecapEntry, Session } from "../../gen";
import { computerName, useComputers } from "../../state/computers";
import { fmtUsd } from "../transcript/format";
import { dismissComeback, useRecap } from "../../state/recap";
import { useStore } from "../../state/store";
import { isFailure, middleTruncate, reasonText, sinceText, whenText } from "../../state/work";
import { envelopeOf, useWorkViews } from "../../state/workViews";
import { openDesk } from "./Desk";
import { EnvelopeMeter, envelopeShare } from "./WorkContext";

/** "Since Tue 17:40 · 15 h away". */
export function handoverTitle(since: string, now = Date.now()): string {
  const hours = Math.round((now - Date.parse(since)) / 3_600_000);
  const day = new Date(since).toLocaleDateString(undefined, { weekday: "short" });
  return `Since ${day} ${new Date(since).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · ${hours} h away`;
}

/** "$7.42"; with a price unknown, at least what the sessions with known prices spent, or "Cost unknown". */
export function spendText(r: Recap): string {
  if (r.spend_usd !== null && r.spend_usd !== undefined) return fmtUsd(r.spend_usd) || "$0";
  const known = (r.spend_by_session ?? []).reduce((n, x) => n + x.cost_usd, 0);
  return known > 0 ? `at least ${fmtUsd(known)}` : "Cost unknown";
}

/** "184 active minutes", "under a minute active", "no active time". */
export function activeText(minutes: number): string {
  if (minutes <= 0) return "no active time";
  if (minutes < 1) return "under a minute active";
  const m = Math.round(minutes);
  return `${m} active ${m === 1 ? "minute" : "minutes"}`;
}

/**
 * "2 turns unpriced — set prices in Settings → Usage": why the total is only a
 * floor, from the usage history of the time away.
 */
function Unpriced({ since }: { since: string }) {
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let on = true;
    usage.summary({ from: new Date(since), to: new Date(), limit: 1 }).then((s) => on && setN(s.totals.unpricedTurns), () => on && setN(null));
    return () => {
      on = false;
    };
  }, [since]);
  if (!n) return null;
  return (
    <span className="dim handover-unpriced">
      {" · "}{n} {n === 1 ? "turn" : "turns"} unpriced —{" "}
      <button type="button" className="linkish" data-command="settings.open" onClick={() => { dismissComeback(); useStore.getState().openDialog({ kind: "settings", tab: "usage" }); }}>
        set prices in Settings → Usage
      </button>
    </span>
  );
}

/** The blocks' lists, from the recap. */
export function handoverBlocks(r: Recap) {
  const by = (pick: (e: RecapEntry) => boolean) => r.entries.filter(pick);
  return {
    judgement: by((e) => e.to === "needs_you"),
    ready: by((e) => e.to === "review"),
    merged: by((e) => e.reason.kind === "merged"),
    failed: by((e) => e.to === "needs_you" && isFailure(e.reason)),
  };
}

function Row({ e, computer }: { e: RecapEntry; computer?: string }) {
  const s = useStore((st) => st.sessions[e.session_id]);
  const other = useComputers((st) => (computer ? st.sessions[computer]?.[e.session_id] : undefined));
  const session = s ?? other;
  const text = session ? reasonText({ ...session, work_state: e.to, work_reason: e.reason }) : "";
  return (
    <li>
      <button type="button" className="linkish" data-hint onClick={() => { dismissComeback(); openDesk(`${computer ? `c:${computer}:` : ""}s:${e.session_id}`); }}>
        {e.title}
      </button>
      {computer && <span className="chip computer">{computerName(computer)}</span>}
      {text && <span className="dim" title={text}> · {middleTruncate(text, 90)}</span>}
    </li>
  );
}

export function Handover() {
  const shown = useRecap((s) => s.shown);
  const sessions = useStore((s) => s.sessions);
  const others = useComputers((s) => s.sessions);
  const envelopes = useWorkViews((s) => s.envelopes);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown?.kind === "handover") root.current?.querySelector<HTMLElement>("[data-primary]")?.focus();
  }, [shown]);
  if (shown?.kind !== "handover") return null;
  const r = shown.recap;
  const b = handoverBlocks(r);
  const start = () => {
    dismissComeback();
    openDesk();
  };
  const warned = (r.envelopes_warned ?? []).map((scope) => envelopeOf(envelopes, scope)).filter((e) => e && envelopeShare(e) >= 0.8);
  return (
    <div
      className="handover"
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-labelledby="handover-title"
      data-keynav
      data-own-escape
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          dismissComeback();
        } else if (e.key === "Enter" && !(e.target as HTMLElement).closest("button, a")) {
          e.preventDefault();
          start();
        } else if (e.key === "Tab") {
          // Keep the keyboard inside the screen.
          const all = [...(root.current?.querySelectorAll<HTMLElement>("button, a[href]") ?? [])];
          const i = all.indexOf(document.activeElement as HTMLElement);
          if (e.shiftKey && i <= 0) { e.preventDefault(); all[all.length - 1]?.focus(); }
          else if (!e.shiftKey && i === all.length - 1) { e.preventDefault(); all[0]?.focus(); }
        }
      }}
    >
      <header className="handover-head">
        <h2 id="handover-title">{handoverTitle(r.since)}</h2>
        <span className="spacer" />
        <button type="button" className="btn primary" data-hint data-primary onClick={start}>Start at Desk <kbd>↩</kbd></button>
        <button type="button" className="btn" data-hint onClick={dismissComeback}>Dismiss <kbd>Esc</kbd></button>
      </header>
      <div className="handover-grid">
        <section aria-labelledby="ho-spend">
          <h3 id="ho-spend">Spend</h3>
          <p className="handover-big">
            {spendText(r)}
            {(r.spend_usd === null || r.spend_usd === undefined) && <Unpriced since={r.since} />}
          </p>
          <p className="dim">{activeText(r.active_minutes ?? 0)}</p>
          {(r.spend_by_session ?? []).length > 0 && (
            <ul className="handover-spend">
              {(r.spend_by_session ?? []).slice(0, 3).map((x) => (
                <li key={x.session_id}>{x.title} <span className="dim">· {fmtUsd(x.cost_usd)}{x.estimated ? " (estimated)" : ""}</span></li>
              ))}
            </ul>
          )}
          {warned.length > 0 && <p className="warn-text">{warned.length} {warned.length === 1 ? "envelope" : "envelopes"} at 80 % or more</p>}
        </section>
        <section aria-labelledby="ho-judgement">
          <h3 id="ho-judgement">Needs your judgement <span className="dim">{b.judgement.length + (r.airlock_staged ?? 0)}</span></h3>
          {(r.airlock_staged ?? 0) > 0 && <p>{r.airlock_staged} staged {r.airlock_staged === 1 ? "action" : "actions"} to confirm</p>}
          <ul>{b.judgement.slice(0, 5).map((e) => <Row key={e.session_id} e={e} computer={shown.computerOf[e.session_id]} />)}</ul>
        </section>
        <section aria-labelledby="ho-ready">
          <h3 id="ho-ready">Ready for review <span className="dim">{b.ready.length}</span></h3>
          <ul>{b.ready.slice(0, 5).map((e) => <Row key={e.session_id} e={e} computer={shown.computerOf[e.session_id]} />)}</ul>
        </section>
        <section aria-labelledby="ho-running">
          <h3 id="ho-running">Still running <span className="dim">{r.running?.length ?? 0}</span></h3>
          <ul>
            {(r.running ?? []).map((id) => sessions[id] ?? Object.values(others).map((m) => m[id]).find(Boolean)).filter((s): s is Session => !!s).map((s) => (
              <li key={s.id}>
                {s.title} <span className="dim">· {sinceText(s.work_since ?? s.last_activity)}</span>
                <EnvelopeMeter scope={s.feature_owner ? { kind: "feature", owner_id: s.id } : { kind: "session", session_id: s.id }} />
              </li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="ho-shipped">
          <h3 id="ho-shipped">Shipped and finished</h3>
          <p>{b.merged.length > 0 ? `Merged ${b.merged.map((e) => (e.reason.kind === "merged" ? `#${e.reason.pr.number}` : "")).join(", ")}` : "Nothing merged"}</p>
          <p className="dim">{r.done} done · {b.failed.length} failed · since {whenText(r.since)}</p>
        </section>
      </div>
    </div>
  );
}
