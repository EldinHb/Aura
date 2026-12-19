/**
 * A staged external action (addendum §3.5–3.6): the exact command Aura will
 * run, what it will change, its warnings in words, and a confirm that has to
 * be held (or, with `airlock.confirm_style = dialog`, confirmed in a dialog).
 * Never in bulk. After it runs, the card shows the receipt; if what it would
 * run changed since staging, it can only be staged again.
 */
import clsx from "clsx";
import { useEffect, useId, useRef, useState } from "react";
import type { AirlockAction, AirlockWarning } from "../../gen";
import { errorCode } from "../../lib/rpc";
import { ExternalLink } from "../../components/ExternalLink";
import { Markdown } from "../transcript/MarkdownView";
import { useStore } from "../../state/store";
import { sinceText } from "../../state/work";
import { useWorkSettings } from "../../state/workSettings";
import { putAirlock } from "../../state/workViews";
import { fmtDuration } from "../transcript/format";

const KIND_LABEL: Record<AirlockAction["kind"], { icon: string; verb: string }> = {
  push: { icon: "⇪", verb: "push" },
  pr_create: { icon: "⊕", verb: "open the pull request" },
  pr_edit: { icon: "✎", verb: "change the pull request" },
  pr_merge: { icon: "⇉", verb: "merge" },
  comment: { icon: "✉", verb: "post" },
  issue_write: { icon: "✎", verb: "run it" },
  api_write: { icon: "⇡", verb: "send it" },
  mcp_write: { icon: "⇡", verb: "call it" },
};

/** A warning in words; the icon is decoration. */
export function warningText(w: AirlockWarning, a: AirlockAction): string {
  switch (w) {
    case "force_push": {
      const overwritten = a.payload.kind === "push" ? a.payload.refs.find((r) => r.force) : undefined;
      return `FORCE push: overwrites the remote branch${overwritten?.old_sha ? ` at ${overwritten.old_sha.slice(0, 7)}` : ""}`;
    }
    case "default_branch":
      return "Pushes to the default branch";
    case "failing_checks":
      return "Merges with failing checks";
    case "sensitive_path":
      return "Touches a sensitive path";
    case "old_sha_unknown":
      return "The remote's current commit is unknown";
    case "collision":
      return "Conflicts with another session's worktree";
  }
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : "?");

/** Whether Aura runs this on confirm: not a gh command it cannot pin (an alias, an extension, `secret set`). */
export function isRunnable(a: AirlockAction): boolean {
  return !(a.payload.kind === "issue_write" && (a.payload.fields as { runnable?: boolean } | null)?.runnable === false);
}

/** The command as one line to paste in a shell: arguments quoted where needed. */
export function commandLine(argv: string[]): string {
  return argv.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** What the action does, per kind. */
function Body({ a, raw }: { a: AirlockAction; raw: boolean }) {
  const p = a.payload;
  switch (p.kind) {
    case "push":
      return (
        <div className="airlock-rows">
          <div><span className="k">Remote</span> {p.remote_url || p.remote}</div>
          {p.refs.map((r) => (
            <div key={r.remote_ref}>
              <div><span className="k">Ref</span> <span className="mono">{r.remote_ref}</span></div>
              <div><span className="k">Update</span> <span className="mono">{r.old_sha ? short(r.old_sha) : "new"} → {/^0+$/.test(r.new_sha) ? "deleted" : short(r.new_sha)}</span></div>
              {r.commits.length > 0 && (
                <div><span className="k">Commits</span> {r.commits.length} · {r.commits.slice(0, 3).map((c) => `${short(c.sha)} ${c.subject}`).join(" · ")}{r.commits.length > 3 ? " …" : ""}</div>
              )}
              {!r.diff || a.warnings.includes("old_sha_unknown") ? (
                <div><span className="k">Diff</span> Diff unknown: can't read the remote</div>
              ) : (
                <div><span className="k">Diff</span> {r.diff.files} {r.diff.files === 1 ? "file" : "files"} +{r.diff.added} −{r.diff.deleted}</div>
              )}
            </div>
          ))}
        </div>
      );
    case "pr_create":
      return (
        <div className="airlock-rows">
          <div><span className="k">Repo</span> {p.repo || "(from the folder)"} · {p.base} ← {p.head}{p.draft ? " · draft" : ""}</div>
          <div><span className="k">Title</span> <strong>{p.title}</strong></div>
          <div className="airlock-body">{raw ? <pre>{p.body}</pre> : <Markdown text={p.body} />}</div>
          {(p.reviewers.length > 0 || p.labels.length > 0) && <div><span className="k">Also</span> {[p.reviewers.length && `reviewers ${p.reviewers.join(", ")}`, p.labels.length && `labels ${p.labels.join(", ")}`].filter(Boolean).join(" · ")}</div>}
        </div>
      );
    case "comment":
      return (
        <div className="airlock-rows">
          <div><span className="k">On</span> {p.repo} {p.target} #{p.number}{p.path ? ` · ${p.path}${p.line ? `:${p.line}` : ""}` : ""}{p.review_event ? ` · ${p.review_event.replace("_", " ")}` : ""}</div>
          <div className="airlock-body">{raw ? <pre>{p.body}</pre> : <Markdown text={p.body} />}</div>
        </div>
      );
    case "pr_merge":
      return (
        <div className="airlock-rows">
          <div><span className="k">PR</span> {p.repo} #{p.number} · {p.method || "default method"}{p.delete_branch ? " · deletes the branch" : ""}</div>
          {p.pr && <div><span className="k">Now</span> CI {p.pr.checks_passed}/{p.pr.checks_total} {p.pr.checks} · review {p.pr.review.replace("_", " ")}</div>}
        </div>
      );
    case "pr_edit":
      return <div className="airlock-rows"><div><span className="k">PR</span> {p.repo} #{p.number}</div><pre>{JSON.stringify(p.changes, null, 2)}</pre></div>;
    case "api_write":
      return <div className="airlock-rows"><div><span className="k">Request</span> <span className="mono">{p.method} {p.endpoint}</span></div><pre>{JSON.stringify(p.fields, null, 2)}</pre></div>;
    case "mcp_write":
      return <div className="airlock-rows"><div><span className="k">Tool</span> <span className="mono">{p.server} · {p.tool}</span></div><pre>{JSON.stringify(p.arguments, null, 2)}</pre></div>;
    case "issue_write":
      return <div className="airlock-rows"><div>{p.argv_summary}</div><pre>{JSON.stringify(p.fields, null, 2)}</pre></div>;
  }
}

/** What happened when it ran. */
function Receipt({ a }: { a: AirlockAction }) {
  const r = a.receipt;
  if (!r) return a.status === "running" ? <div className="dim">Running…</div> : null;
  const ok = r.exit_code === 0;
  const what = a.payload.kind === "push" && r.remote_sha ? `Pushed ${short(r.remote_sha)}` : ok ? "Done" : `Failed (exit ${r.exit_code ?? "?"})`;
  return (
    <div className={clsx("airlock-receipt", ok ? "ok" : "failed")} role="status">
      <span>{ok ? "✓" : "✗"} {what} · {fmtDuration(r.duration_ms)}</span>
      {r.url && <ExternalLink href={r.url}>{r.url}</ExternalLink>}
      {!ok && r.stderr_tail && <pre>{r.stderr_tail.trim().split("\n").slice(-6).join("\n")}</pre>}
    </div>
  );
}

/** Hold Enter (or the pointer) for `ms`; releasing early cancels. */
function HoldButton({ label, ms, onConfirm, disabled }: { label: string; ms: number; onConfirm: () => void; disabled: boolean }) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hint = useId();
  const start = () => {
    if (disabled || timer.current) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      setHolding(false);
      onConfirm();
    }, ms);
  };
  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  useEffect(() => stop, []);
  return (
    <>
      <button
        type="button"
        className={clsx("btn small primary hold-btn", holding && "holding")}
        data-hint
        data-primary
        disabled={disabled}
        aria-describedby={hint}
        style={{ "--hold-ms": `${ms}ms` } as React.CSSProperties}
        onPointerDown={start}
        onPointerUp={stop}
        onPointerLeave={stop}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.repeat) {
            e.preventDefault();
            start();
          }
        }}
        onKeyUp={(e) => {
          if (e.key === "Enter") stop();
        }}
        onClick={(e) => e.preventDefault()}
      >
        <span className="hold-fill" aria-hidden />
        <span className="hold-label">Hold Enter to {label}</span>
      </button>
      <span id={hint} className="sr-only">Hold for under a second to confirm</span>
    </>
  );
}

/** A staged action's card: on the Desk, in the Inspector's Airlock section. */
export function AirlockCard({ action: a }: { action: AirlockAction }) {
  const client = useStore((s) => s.client);
  const toast = useStore((s) => s.toast);
  const session = useStore((s) => s.sessions[a.session_id]);
  const holdMs = useWorkSettings((s) => s["airlock.hold_ms"]);
  const style = useWorkSettings((s) => s["airlock.confirm_style"]);
  const [raw, setRaw] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { icon, verb } = KIND_LABEL[a.kind];
  const run = async (f: () => Promise<AirlockAction>) => {
    if (!client) return;
    setBusy(true);
    try {
      putAirlock(await f());
    } catch (e) {
      const code = errorCode(e);
      toast(code === "not_window" ? "Only Aura's own window can confirm this: restart the daemon from the app." : code === "stale" ? "Changed since it was staged: stage it again to confirm." : code === "expired" ? "It expired." : `Airlock: ${e instanceof Error ? e.message : String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };
  const confirm = () => void run(() => client!.airlockConfirm(a.id, a.fingerprint));
  const askConfirm = () =>
    useStore.getState().openDialog({ kind: "confirm", title: `${a.summary}?`, message: `Aura runs:\n${a.argv.join(" ") || a.summary}`, confirmLabel: verb[0].toUpperCase() + verb.slice(1), focusCancel: true, onConfirm: confirm });
  const staged = a.status === "staged";
  const runnable = isRunnable(a);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(commandLine(a.argv));
      toast("Command copied", "info");
    } catch {
      toast("Could not copy the command", "error");
    }
  };
  return (
    <section
      className={clsx("card airlock-card", a.status)}
      data-work-card="airlock"
      data-airlock-id={a.id}
      tabIndex={-1}
      aria-label={`Staged: ${a.summary}`}
      onKeyDown={(e) => {
        if (!staged || (e.target as HTMLElement).closest("textarea, input")) return;
        if (e.key === "n") {
          e.preventDefault();
          setDeclining(true);
        } else if (e.key === "v") {
          e.preventDefault();
          setRaw((r) => !r);
        }
      }}
    >
      <div className="card-head">
        <span className="airlock-icon" aria-hidden>{icon}</span>
        <strong>{a.summary}</strong>
        <span className="spacer" />
        <span className="dim">{staged ? `staged ${sinceText(a.staged_at)}` : a.status} · {session?.agent ?? session?.provider ?? ""} · {session?.title ?? ""}</span>
      </div>
      {a.argv.length > 0 && <pre className="airlock-argv" title={runnable ? "The exact command Aura will run" : "The command (Aura does not run it)"}>{a.argv.join(" ")}</pre>}
      {staged && !runnable && (
        <p className="airlock-manual" role="note">
          Aura can't run this kind of command for you: it cannot pin what it does. Decline it, or copy it and run it yourself if you want it.
        </p>
      )}
      {a.warnings.length > 0 && (
        <ul className="airlock-warnings">
          {a.warnings.map((w) => <li key={w}><span aria-hidden>⚠ </span>{warningText(w, a)}</li>)}
        </ul>
      )}
      <Body a={a} raw={raw} />
      {raw && <pre className="airlock-payload">{JSON.stringify(a.payload, null, 2)}</pre>}
      {a.status === "stale" && (
        <div className="airlock-stale" role="status">
          Changed since it was staged.{" "}
          <button type="button" className="btn small" data-hint disabled={busy} onClick={() => void run(() => client!.airlockRestage(a.id))}>Re-stage</button>
        </div>
      )}
      {a.status === "declined" && <div className="dim">Declined{a.decline_note ? `: ${a.decline_note}` : ""}.</div>}
      {a.status === "expired" && <div className="dim">Expired without a decision.</div>}
      <Receipt a={a} />
      {staged && (declining ? (
        <form className="airlock-decline" onSubmit={(e) => { e.preventDefault(); setDeclining(false); void run(() => client!.airlockDecline(a.id, note.trim() || null)); }}>
          <label htmlFor={`decline-${a.id}`}>Note for the agent (optional)</label>
          <textarea id={`decline-${a.id}`} rows={2} autoFocus value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setDeclining(false); } if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          <div className="row-controls">
            <button type="submit" className="btn small danger" data-hint>Decline</button>
            <button type="button" className="btn small" data-hint onClick={() => setDeclining(false)}>Back</button>
          </div>
        </form>
      ) : (
        <div className="row-controls airlock-actions">
          {!runnable ? (
            <button type="button" className="btn small" data-hint data-airlock-copy-btn onClick={() => void copy()}>Copy command</button>
          ) : style === "dialog" ? (
            <button type="button" className="btn small primary" data-hint data-primary disabled={busy} onClick={askConfirm}>{verb[0].toUpperCase() + verb.slice(1)}…</button>
          ) : (
            <HoldButton label={verb} ms={holdMs} disabled={busy} onConfirm={confirm} />
          )}
          <button type="button" className="btn small" data-hint data-airlock-decline-btn disabled={busy} onClick={() => setDeclining(true)}>Decline <kbd>n</kbd></button>
          {runnable && <button type="button" className="btn small" data-hint data-airlock-payload-btn aria-pressed={raw} onClick={() => setRaw((r) => !r)}>View payload <kbd>v</kbd></button>}
        </div>
      ))}
    </section>
  );
}
