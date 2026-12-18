import { useEffect, useRef, useState } from "react";
import type { ResumeDecision, ResumePlan } from "../../gen";
import { desktopNotify } from "../../lib/notify";
import { selectLocalClient, useStore } from "../../state/store";

function heading(plan: ResumePlan) {
  const name = plan.provider === "claude" ? "Claude Code" : plan.provider === "codex" ? "Codex" : plan.account_key;
  return `${name} usage limit reached`;
}

function resetLine(reset: string | null, now: number) {
  if (!reset) return "Reset time unknown. Choose when to resume.";
  const date = new Date(reset);
  const minutes = Math.ceil((date.getTime() - now) / 60000);
  if (minutes <= 0) return "The expected reset time has passed.";
  const day = date.toDateString() === new Date(now).toDateString() ? "" : ` on ${date.toLocaleDateString()}`;
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `Resets at ${time}${day} (in ${minutes >= 60 ? Math.floor(minutes / 60) + "h " : ""}${minutes % 60}m).`;
}

function Question({ plan, decide }: { plan: ResumePlan; decide: (d: ResumeDecision) => Promise<void> }) {
  const sessions = useStore((s) => s.sessions);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [choose, setChoose] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (plan.resume_at) return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [plan.resume_at]);
  const selected = plan.session_ids.filter((id) => !excluded.includes(id));
  const count = plan.session_ids.length;
  async function submit(ids: string[], at: string | null = null) {
    setBusy(true);
    setError("");
    try { await decide({ id: plan.id, revision: plan.revision, session_ids: ids, at }); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  if (plan.resume_at) {
    return (
      <section className="usage-card resume-question" aria-label="Scheduled resume">
        <div className="usage-toolbar">
          <strong>{heading(plan)}</strong>
          <span>Scheduled to resume <time dateTime={plan.resume_at}>{new Date(plan.resume_at).toLocaleString()}</time></span>
          <button className="btn small" data-hint disabled={busy} onClick={() => void submit([])}>Cancel</button>
        </div>
        <div>{plan.session_ids.map((id) => sessions[id]?.title || id).join(", ")}</div>
        {error && <div role="alert" className="usage-error">{error}</div>}
      </section>
    );
  }
  return (
    <section className="usage-card resume-question" aria-label={heading(plan)}>
      <strong>{heading(plan)}</strong>
      <div aria-live="polite">
        {resetLine(plan.resets_at, now)} {count} {count === 1 ? "session" : "sessions"} stopped.
        {plan.resets_at && " Resume after the reset?"}
      </div>
      <div className="resume-sessions">
        {plan.session_ids.map((id) => (
          <label key={id}>
            <input type="checkbox" checked={!excluded.includes(id)} disabled={busy}
              onChange={(e) => setExcluded(e.target.checked ? excluded.filter((x) => x !== id) : [...excluded, id])} />
            {sessions[id]?.title || id}
          </label>
        ))}
      </div>
      <div className="usage-toolbar">
        {plan.resets_at && <button className="btn small primary" data-hint disabled={busy || !selected.length}
          onClick={() => void submit(selected)}>Resume after reset</button>}
        {choose ? <>
          <input type="datetime-local" aria-label="Resume at local time" value={value} onChange={(e) => setValue(e.target.value)} />
          <button className="btn small" data-hint disabled={busy || !selected.length || !(Date.parse(value) > now)}
            onClick={() => void submit(selected, new Date(value).toISOString())}>Schedule</button>
        </> : <button className="btn small" data-hint disabled={busy} onClick={() => setChoose(true)}>Choose time</button>}
        <button className="btn small" data-hint disabled={busy} onClick={() => void submit([])}>Don’t resume</button>
      </div>
      {error && <div role="alert" className="usage-error">{error}</div>}
    </section>
  );
}

/** The local daemon owns the plans, including unanswered questions across restarts. */
export function ResumeBanner() {
  const client = useStore(selectLocalClient);
  const [plans, setPlans] = useState<ResumePlan[]>([]);
  const announced = useRef(new Set<string>());
  useEffect(() => {
    if (!client) return;
    let version = 0;
    async function refresh() {
      const current = ++version;
      const all = await client!.call<ResumePlan[]>("usage.resume_plans").catch(() => null);
      if (!all || version !== current) return;
      const pending = all.filter((p) => !p.resume_at);
      setPlans(all);
      for (const p of pending) {
        if (!announced.current.has(p.id) && useStore.getState().settings.notifications) {
          void desktopNotify(heading(p), resetLine(p.resets_at, Date.now()) + " Open Aura to choose which sessions to resume.", {});
        }
      }
      announced.current = new Set(pending.map((p) => p.id));
    }
    const off = client.onEvent((e) => { if (e.type === "resume_plans_changed") void refresh(); });
    const state = client.onState((s) => { if (s === "open") void refresh(); });
    void refresh();
    return () => { version++; off(); state(); };
  }, [client]);
  if (!client || !plans.length) return null;
  return <div className="resume-banner">
    {plans.map((plan) => <Question key={plan.id} plan={plan}
      decide={(d) => client.call<void>("usage.decide_resume", d)} />)}
  </div>;
}
