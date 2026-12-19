/**
 * Envelopes and collisions as the Desk, the rows and the Inspector show them
 * (addendum §4–§5): a meter in words, the blocker's options at 100 %, and
 * the files two worktrees both change.
 */
import clsx from "clsx";
import { useState } from "react";
import type { Collision, Envelope, EnvelopeScope, Session } from "../../gen";
import { errorCode } from "../../lib/rpc";
import { useStore } from "../../state/store";
import { collisionsOf, envelopeOf, putEnvelope, useWorkViews } from "../../state/workViews";
import { reviewWhatsThere } from "../../state/workQueue";
import { minutesText } from "../../state/work";

/** "$3.10 of $5.00 (62 %)", "41 of 60 min (68 %)", both when both are capped. */
export function envelopeText(e: Envelope): string {
  const parts: string[] = [];
  // Percentages are floored, minutes never rounded up: 99.6 % is not "100 %".
  if (e.cap_usd !== null) parts.push(e.used_usd === null ? `cost unknown of $${e.cap_usd.toFixed(2)}` : `$${e.used_usd.toFixed(2)} of $${e.cap_usd.toFixed(2)} (${Math.floor((e.used_usd / e.cap_usd) * 100)} %)`);
  if (e.cap_minutes !== null) parts.push(`${minutesText(e.used_minutes)} of ${minutesText(e.cap_minutes)} min (${Math.floor((e.used_minutes / e.cap_minutes) * 100)} %)`);
  return parts.join(" · ");
}

/** How full the envelope is, 0–1: its fullest cap. */
export function envelopeShare(e: Envelope): number {
  const shares = [e.cap_usd && e.used_usd !== null ? e.used_usd / e.cap_usd : 0, e.cap_minutes ? e.used_minutes / e.cap_minutes : 0];
  return Math.min(1, Math.max(...shares));
}

const STATE_WORD: Record<Envelope["state"], string> = { ok: "", wrap_up: "wrapping up", reached: "reached", paused: "paused: cost unknown" };

/** The scope a session's envelope is under: its feature's when it is in one, else its own. */
export function envelopeScopeOf(s: Session, leader: Session): EnvelopeScope {
  return leader.feature_owner ? { kind: "feature", owner_id: leader.id } : { kind: "session", session_id: s.id };
}

/** A meter and its numbers in words; nothing without an envelope. */
export function EnvelopeMeter({ scope }: { scope: EnvelopeScope }) {
  const e = useWorkViews((s) => envelopeOf(s.envelopes, scope));
  if (!e) return null;
  const share = envelopeShare(e);
  return (
    <div className={clsx("envelope-meter", e.state)}>
      <meter min={0} max={1} low={0.8} high={0.99} optimum={0} value={share} aria-label="Envelope used" />
      <span>{envelopeText(e)}{STATE_WORD[e.state] && ` · ${STATE_WORD[e.state]}`}</span>
    </div>
  );
}

/** Set or clear a session's or feature's caps: dollars and/or active minutes. */
export function EnvelopeEditor({ scope, onDone }: { scope: EnvelopeScope; onDone?: () => void }) {
  const e = useWorkViews((s) => envelopeOf(s.envelopes, scope));
  const client = useStore((s) => s.client);
  const toast = useStore((s) => s.toast);
  const [usd, setUsd] = useState(e?.cap_usd?.toString() ?? "");
  const [minutes, setMinutes] = useState(e?.cap_minutes?.toString() ?? "");
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!client) return;
    const num = (v: string) => (v.trim() === "" ? null : Number(v));
    const capUsd = num(usd);
    const capMin = num(minutes);
    if ((capUsd !== null && !(capUsd > 0)) || (capMin !== null && !(capMin > 0))) {
      setError("A cap is a number above 0, or empty for none.");
      return;
    }
    try {
      const saved = await client.envelopeSet(scope, { cap_usd: capUsd, cap_minutes: capMin });
      if (saved) putEnvelope(saved);
      else useWorkViews.setState((st) => ({ envelopes: Object.fromEntries(Object.entries(st.envelopes).filter(([, x]) => x !== e)) }));
      onDone?.();
    } catch (err) {
      const code = errorCode(err);
      setError(code === "cost_unknown" ? (err instanceof Error ? err.message : "Cost unknown. Use a time cap.") : code === "invalid_cap" ? "A cap must be above what is already used." : null);
      if (!code) toast(`Could not set the envelope: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };
  return (
    <form className="envelope-editor" onSubmit={(ev) => { ev.preventDefault(); void save(); }}>
      <label>$ <input type="number" min={0} step={0.5} value={usd} onChange={(ev) => setUsd(ev.target.value)} aria-label="Cap in dollars" placeholder="none" /></label>
      <label><input type="number" min={0} step={5} value={minutes} onChange={(ev) => setMinutes(ev.target.value)} aria-label="Cap in active minutes" placeholder="none" /> min</label>
      <button type="submit" className="btn small" data-hint>Save</button>
      {error && <span className="err-text" role="alert">{error}</span>}
    </form>
  );
}

/** The 100 % options on a blocker: raise +50 % and resume, raise by an amount, review what is there, stop. */
export function EnvelopeOptions({ envelopeId, sessionId }: { envelopeId: string; sessionId: string }) {
  const client = useStore((s) => s.client);
  const toast = useStore((s) => s.toast);
  const [by, setBy] = useState<string | null>(null);
  const raise = async (add: { add_pct?: number; add_usd?: number; add_minutes?: number }) => {
    if (!client) return;
    try {
      putEnvelope(await client.envelopeRaise({ id: envelopeId, ...add, resume: true }));
    } catch (e) {
      toast(`Could not raise the envelope: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };
  const e = useWorkViews((s) => s.envelopes[envelopeId]);
  return (
    <div className="envelope-options row-controls">
      <button type="button" className="btn small primary" data-hint data-envelope-raise data-primary onClick={() => void raise({ add_pct: 50 })}>Raise +50 % and resume <kbd>+</kbd></button>
      {by === null ? (
        <button type="button" className="btn small" data-hint data-envelope-raise-by onClick={() => setBy("")}>Raise by… <kbd>⇧+</kbd></button>
      ) : (
        <form onSubmit={(ev) => { ev.preventDefault(); const n = Number(by); if (n > 0) void raise(e?.cap_usd !== null && e?.cap_usd !== undefined ? { add_usd: n } : { add_minutes: n }); }}>
          <input type="number" min={0} autoFocus value={by} onChange={(ev) => setBy(ev.target.value)} aria-label={e?.cap_usd !== null ? "Add dollars" : "Add minutes"} />
          <button type="submit" className="btn small" data-hint>Raise</button>
        </form>
      )}
      <button type="button" className="btn small" data-hint data-envelope-review onClick={() => void reviewWhatsThere(sessionId)}>Review what's there <kbd>r</kbd></button>
    </div>
  );
}

/** "A and B both change src/api.ts (lines 40–58 / 44–61)". */
export function collisionText(c: Collision, titleOf: (id: string) => string): string[] {
  const ranges = (r: { start: number; end: number }[]) => r.map((x) => (x.start === x.end ? `${x.start}` : `${x.start}–${x.end}`)).join(", ");
  return c.files.map((f) => {
    const lines = f.a_lines.length && f.b_lines.length ? ` (lines ${ranges(f.a_lines)} / ${ranges(f.b_lines)})` : "";
    return `${titleOf(c.a)} and ${titleOf(c.b)} both change ${f.path}${lines}${f.severity === "conflict" ? " · conflicts" : ""}`;
  });
}

/** "⚠ overlaps Other session" or "⚠ conflicts with …": a row chip, the files in its tooltip. */
export function CollisionChip({ sessionId }: { sessionId: string }) {
  const all = useWorkViews((s) => s.collisions);
  const list = collisionsOf(all, sessionId);
  const sessions = useStore((s) => s.sessions);
  if (!list.length) return null;
  const worst = list.some((c) => c.worst === "conflict");
  const other = (c: Collision) => sessions[c.a === sessionId ? c.b : c.a]?.title ?? "another session";
  const files = list.flatMap((c) => collisionText(c, (id) => sessions[id]?.title ?? id));
  return (
    <span className={clsx("chip collision", worst && "warn")} title={files.join("\n")}>
      ⚠ {worst ? "conflicts with" : "overlaps"} {other(list[0])}{list.length > 1 ? ` +${list.length - 1}` : ""}
    </span>
  );
}

/** The collisions of a session, one line per file, with links to the other session. */
export function CollisionList({ sessionId }: { sessionId?: string }) {
  const all = useWorkViews((s) => s.collisions);
  const sessions = useStore((s) => s.sessions);
  const list = sessionId ? collisionsOf(all, sessionId) : Object.values(all).flat();
  if (!list.length) return null;
  return (
    <ul className="collision-list">
      {list.map((c) => {
        const other = sessionId ? (c.a === sessionId ? c.b : c.a) : null;
        return (
          <li key={`${c.a}:${c.b}`} className={c.worst}>
            {collisionText(c, (id) => sessions[id]?.title ?? id).map((t) => <div key={t}>⚠ {t}</div>)}
            {c.stale && <div className="dim">May be out of date: git took too long.</div>}
            {other && sessions[other] && (
              <button type="button" className="btn small text" data-command="session.select" onClick={() => useStore.getState().select(other)}>Open {sessions[other].title}</button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
