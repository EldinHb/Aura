import { useMemo } from "react";
import type { Session } from "../../gen";
import { useStore } from "../../state/store";
import { errorCode } from "../../lib/rpc";
import { ResultCard } from "./ResultCard";

/** Turn the session's critic on or off (Proof v1, opt-in): a read-only review of each result, at a cost. */
function CriticToggle({ s }: { s: Session }) {
  const client = useStore((st) => st.client);
  const toast = useStore((st) => st.toast);
  const on = !!s.critic?.enabled;
  const set = async (enabled: boolean) => {
    if (!client) return;
    try {
      useStore.getState().upsertSession(await client.workSetCritic(s.id, enabled, s.critic?.provider ?? null, s.critic?.model ?? null));
    } catch (e) {
      toast(errorCode(e) === "unsupported" ? "The critic runs on Claude Code only, for now." : `Could not change the critic: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };
  return (
    <label className="check-row critic-toggle" title="After each result, a read-only critic checks it against the criteria. It costs tokens; it never accepts.">
      <input type="checkbox" checked={on} onChange={(e) => void set(e.target.checked)} /> Critic review
    </label>
  );
}

/**
 * The Inspector's Result section (spec §4.3), at the top: the latest
 * result's card, the critic toggle, and the sessions that fix this one.
 */
export function WorkSection({ s }: { s: Session }) {
  const sessions = useStore((st) => st.sessions);
  const select = useStore((st) => st.select);
  const fixes = useMemo(() => Object.values(sessions).filter((x) => x.follows === s.id).sort((a, b) => a.created_at.localeCompare(b.created_at)), [sessions, s.id]);
  const follows = s.follows ? sessions[s.follows] : undefined;
  if (!s.result && !fixes.length && !follows) return null;
  return (
    <div className="inspector-section work-section">
      <h4>Result</h4>
      {s.result && <ResultCard session={s} place="inspector" />}
      {s.result && s.mode === "structured" && <CriticToggle s={s} />}
      {follows && (
        <div className="work-links">
          <span className="k">Fixes</span>{" "}
          <button type="button" className="linkish" data-command="session.select" onClick={() => select(follows.id)}>↳ {follows.title}</button>
        </div>
      )}
      {fixes.length > 0 && (
        <div className="work-links">
          <span className="k">Fixes: {fixes.length}</span>{" "}
          {fixes.map((f, i) => (
            <span key={f.id}>
              {i > 0 && " · "}
              <button type="button" className="linkish" data-command="session.select" onClick={() => select(f.id)}>{f.title}</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
