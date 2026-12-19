/**
 * The Result card (docs: target-flow-spec §4.3, addendum §2: Proof v1): what
 * a finished turn did, as evidence rather than prose. Outcome, files, changes
 * since the last review, tests, git and the pull request; the criteria from
 * the first prompt, the critic's review and the gaps, which are never hidden;
 * then Accept, Ask about this, Later and Fix…. The summary on the session
 * shows at once; `work.result` fills in the rest.
 *
 * Shown under the turn that set the result in the transcript, at the top of
 * the Inspector, and (later) on the Desk.
 */
import clsx from "clsx";
import { useState } from "react";
import type { Criterion, Session, TurnResult } from "../../gen";
import { setFocus } from "../../commands/core";
import { runCommand } from "../../lib/commands";
import { formatKeys } from "../../lib/keymap";
import { isMac } from "../../lib/platform";
import { ExternalLink } from "../../components/ExternalLink";
import { errorCode } from "../../lib/rpc";
import { fetchResult, gapKindText, gapText, storeResult, useTurnResult } from "../../state/results";
import { rollupOf, useStore } from "../../state/store";
import { WORK_LABEL, WORK_WORD, stateIcon } from "../../state/work";
import { acceptWork, forceReason, useAcceptChecking } from "../../state/workQueue";
import { folderOf } from "../../lib/sessionFolder";
import { ReportBody } from "../transcript/FeatureCards";
import { fmtDuration, fmtUsd } from "../transcript/format";
import { criticText, outputItem, resultLines, topFiles } from "./resultModel";

/** The keys each button names (spec §4.9). */
const KEYS = { accept: "shift+v", later: "z", fix: "shift+f", diff: "mod+d", next: isMac ? "mod+j" : "ctrl+shift+j" };
const k = (keys: string) => formatKeys(keys.replace("mod+", isMac ? "cmd+" : "ctrl+"), isMac);

/** Show the item `itemId` of session `id` in its transcript. */
function showItem(id: string, itemId: string) {
  const st = useStore.getState();
  if (st.selectedId !== id) st.select(id);
  st.setCursorItem(itemId);
  setFocus("main");
}

function Criteria({ session, result }: { session: Session; result: TurnResult }) {
  const client = useStore((s) => s.client);
  const toast = useStore((s) => s.toast);
  const criteria = result.proof?.criteria ?? [];
  if (!criteria.length) return null;
  const tick = async (c: Criterion) => {
    if (!client) return;
    try {
      storeResult(session.id, await client.workSetCriterion(session.id, result.summary.turn_id, c.index, c.status !== "checked"));
    } catch (e) {
      const code = errorCode(e);
      toast(code === "no_criterion" ? "That criterion is gone: the result changed. Look again." : code === "not_reviewable" ? "This result has no criteria to tick." : `Could not tick it: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };
  return (
    <div className="result-block result-criteria" role="group" aria-label="Criteria">
      <div className="result-label">Criteria</div>
      <ul>
        {criteria.map((c) => {
          const judged = c.status === "met" || c.status === "unmet" || c.status === "unclear";
          return (
            <li key={c.index} className={clsx("criterion", c.status)}>
              {judged ? (
                <span className={clsx("verdict", c.status)} title={c.reason ?? undefined}>{c.status === "met" ? "✓ met" : c.status === "unmet" ? "✗ unmet" : "? unclear"}</span>
              ) : (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={c.status === "checked"}
                  className="criterion-tick"
                  data-hint
                  title="Tick it when you have checked it (c)"
                  onClick={() => void tick(c)}
                  onKeyDown={(e) => {
                    if (e.key === "c") {
                      e.preventDefault();
                      void tick(c);
                    }
                  }}
                >
                  {c.status === "checked" ? "☑" : "☐"}
                </button>
              )}
              <span className="criterion-text">{c.text}{c.from_original && <span className="dim"> (original)</span>}</span>
              {judged && c.reason && <span className="dim criterion-reason"> — {c.reason}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Critic({ result }: { result: TurnResult }) {
  const critic = result.proof?.critic;
  if (!critic) return null;
  const count = (v: string) => (result.proof?.criteria ?? []).filter((c) => c.status === v).length;
  const text = criticText(critic, { met: count("met"), unmet: count("unmet"), unclear: count("unclear") });
  if (!text) return null;
  const line = (
    <>
      <span className="result-label">Critic</span>
      <span className={clsx(critic.status === "failed" && "err-text")}>{text}{critic.cost_usd ? <span className="dim"> · {fmtUsd(critic.cost_usd)}</span> : null}</span>
    </>
  );
  if (critic.status !== "done" || !critic.findings.length) return <div className="result-line">{line}</div>;
  return (
    <details className="result-line result-critic">
      <summary data-hint>{line}</summary>
      <ul>
        {critic.findings.map((f, i) => (
          <li key={i} className={clsx("finding", f.severity)}>
            <span className="chip">{f.severity}</span> <span className="mono">{f.path}{f.line ? `:${f.line}` : ""}</span> {f.text}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The gaps: always visible, each marked as a gap in words, not by colour alone. */
function Gaps({ session, result }: { session: Session; result: TurnResult | null }) {
  const sessions = useStore((s) => s.sessions);
  const items = result?.proof ? result.proof.gaps.map((g) => gapText(g, (id) => sessions[id]?.title ?? "another session")) : (session.result?.gaps ?? []).map(gapKindText);
  if (!items.length) return null;
  return (
    <div className="result-block result-gaps" role="group" aria-label={`${items.length} ${items.length === 1 ? "gap" : "gaps"}`}>
      <div className="result-label">Gaps</div>
      <ul>
        {items.map((g) => (
          <li key={g}><span className="gap-mark" role="img" aria-label="Gap">⚠</span> {g}</li>
        ))}
      </ul>
    </div>
  );
}

/** An orchestrator's workers: one line each, with its state in words. */
function Workers({ result }: { result: TurnResult }) {
  if (!result.workers.length) return null;
  return (
    <div className="result-block" role="group" aria-label="Workers">
      <div className="result-label">Workers</div>
      <ul>
        {result.workers.map((w) => {
          const icon = stateIcon(w.work_state, { kind: "none" });
          return (
            <li key={w.session_id}>
              <button type="button" className="linkish" data-hint data-command="session.select" onClick={() => useStore.getState().select(w.session_id)}>{w.title}</button>
              {" · "}<span className={clsx("work-icon", icon.tone)} aria-hidden>{icon.glyph}</span> {WORK_WORD[w.work_state]}
              {w.files > 0 && ` · ${w.files} ${w.files === 1 ? "file" : "files"} +${w.added} −${w.deleted}`}
              {w.pr && ` · #${w.pr.number}`}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The Result card of `session`'s latest result. `place` says where it is:
 * the transcript, the Inspector's Result section, or the Desk.
 */
export function ResultCard({ session, place, onAsk }: { session: Session; place: "transcript" | "inspector" | "desk"; onAsk?: () => void }) {
  const summary = session.result;
  const entry = useTurnResult(session.id, summary?.turn_id);
  const state = useStore((s) => rollupOf(session, s.sessions));
  const checking = useAcceptChecking((s) => !!s.ids[session.id]);
  const [showAll, setShowAll] = useState(false);
  if (!summary || !entry) return null;
  const full = entry.status === "ok" ? entry.result : null;
  const folderless = folderOf(session) === null;
  const lines = resultLines(summary, full, { folderless, loading: entry.status === "loading" });
  const output = outputItem(full);
  const pr = full?.prs[0] ?? summary.pr;
  const outcome = full?.outcome || summary.outcome_line || (summary.files > 0 ? "No final message." : "");
  const accepted = state === "done" || state === "waiting";
  const canAccept = state === "review" || state === "idle" || state === "later" || (state === "needs_you" && forceReason(session) !== null);
  const pendingWord = session.status === "waiting_approval" ? "approval" : "question";
  const head = [
    "Result",
    summary.iteration > 0 && `iteration ${summary.iteration}`,
    full && full.duration_ms > 0 && fmtDuration(full.duration_ms),
    full?.cost_usd ? fmtUsd(full.cost_usd) : null,
  ].filter(Boolean).join(" · ");
  const label = state === "done" ? (session.acceptance?.by === "merge" ? "Merged" : "Accepted") : WORK_LABEL[state];
  const files = full ? topFiles(full.file_stats) : null;
  // A feature owner's result is its delivery report: in the transcript, the report card above
  // already shows it, so this adds only the actions under it.
  const actionsOnly = session.feature_owner && place === "transcript";
  return (
    <section className={clsx("card result-card", `result-${place}`, state, actionsOnly && "actions-only")} data-work-card="result" tabIndex={-1} aria-label={`${head}, ${label}`}>
      <div className="card-head">
        <span>{head}</span>
        <span className="spacer" />
        <span className={clsx("chip result-state", state)}>{label}</span>
      </div>

      {/* The actions come first for the keyboard (Accept → Ask → Later → Fix… → Diff → Open PR), last on screen. */}
      <div className="result-actions">
        {canAccept && (
          <button
            type="button"
            className="btn small primary"
            data-command="work.accept"
            data-primary
            disabled={session.pending_count > 0 || checking}
            aria-busy={checking}
            title={session.pending_count > 0 ? `Answer the open ${pendingWord} first.` : checking ? "Aura is still checking the result; it accepts once that is done" : "Accept the result"}
            onClick={() => void acceptWork(session.id)}
          >
            {checking ? "Checking the result…" : <>Accept <kbd>{k(KEYS.accept)}</kbd></>}
          </button>
        )}
        <button type="button" className="btn small" data-command="focus.composer" title="Ask a follow-up question; the next result replaces this one" onClick={() => {
          if (onAsk) return onAsk();
          if (useStore.getState().selectedId !== session.id) useStore.getState().select(session.id);
          setFocus("composer");
        }}>
          Ask about this
        </button>
        <button type="button" className="btn small" data-command="work.later" aria-haspopup="dialog" onClick={() => useStore.getState().openDialog({ kind: "later", sessionId: session.id })}>
          {session.later ? "Bring back" : "Later ▾"} <kbd>{k(KEYS.later)}</kbd>
        </button>
        <button type="button" className="btn small" data-command="work.fix" onClick={() => {
          if (useStore.getState().selectedId !== session.id) useStore.getState().select(session.id);
          void runCommand("work.fix");
        }}>
          Fix… <kbd>{k(KEYS.fix)}</kbd>
        </button>
        {!folderless && summary.files > 0 && (
          <button type="button" className="btn small" data-command="git.diff" onClick={() => useStore.getState().openDialog({ kind: "diff", sessionId: session.id })}>
            Diff <kbd>{k(KEYS.diff)}</kbd>
          </button>
        )}
        {pr && <ExternalLink href={pr.url} className="btn small">Open PR</ExternalLink>}
        {!accepted && <span className="dim result-next">Next: <kbd>{k(KEYS.next)}</kbd></span>}
      </div>

      {actionsOnly ? null : session.feature_owner && full?.delivery ? (
        <div className="result-report"><ReportBody report={full.delivery} cwd={folderOf(session) ?? undefined} /></div>
      ) : (
        outcome && (
          <div className="result-outcome">
            <p>{outcome}</p>
            {full?.outcome_item_id && (
              <button type="button" className="btn small text" data-hint onClick={() => showItem(session.id, full.outcome_item_id!)}>Show full message</button>
            )}
          </div>
        )
      )}

      {full && <Criteria session={session} result={full} />}

      {!actionsOnly && <div className="result-lines">
        {lines.map((l) => (
          <div key={l.key} className={clsx("result-line", l.gap && "gap")}>
            <span className="result-label">{l.gap && <span className="gap-mark" role="img" aria-label="Gap">⚠</span>}{l.label}</span>
            <span className="result-text">{l.key === "files" && showAll && full ? full.file_stats.map((f) => `${f.path} +${f.added} −${f.deleted}`).join(" · ") : l.text}</span>
            {l.key === "files" && files && files.more > 0 && !showAll && (
              <button type="button" className="btn small text" data-hint onClick={() => setShowAll(true)}>+{files.more} more</button>
            )}
            {l.key === "tests" && output && (
              <button type="button" className="btn small text" data-hint onClick={() => showItem(session.id, output)}>Show output</button>
            )}
          </div>
        ))}
        {full && <Critic result={full} />}
      </div>}

      {full && session.orchestrator && <Workers result={full} />}
      <Gaps session={session} result={full} />

      {entry.status === "error" && (
        <div className="result-error" role="alert">
          <span className="err-text">Couldn't read the changes: {entry.error}.</span>
          <button type="button" className="btn small" data-hint onClick={() => void fetchResult(session.id, summary.turn_id)}>Retry</button>
          {!folderless && <button type="button" className="btn small" data-command="git.diff" onClick={() => useStore.getState().openDialog({ kind: "diff", sessionId: session.id })}>Open diff</button>}
        </div>
      )}
    </section>
  );
}
