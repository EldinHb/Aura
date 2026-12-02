// The message box under a chat: Enter sends, Shift+Enter starts a new line, the box grows up to
// 200px. The text leaves the box as soon as it is handed to `onSend`; a failed message stays
// in the list with Retry, so nothing typed is lost.
//
// The ✨ button (⌘/Ctrl+J) opens the writing assistant: a suggestion shows above the box and only
// "Use" puts it in the box. Nothing the assistant writes is ever sent without the user sending it.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { MAX_ASSIST_TEXT, type AssistParams } from "../shared/types";
import { assistError, cancelAssist, choiceLabel, newRequestId, resolveChoice, runAssist, saveChoice, savedChoice, useAssistModels, type Choice } from "./assist";
import { AssistMenu, type MenuAction } from "./AssistMenu";
import { AssistPreview, type AssistOutcome } from "./AssistPreview";
import { sentLength } from "./format";

/** The daemon half's limit on a message's HTML (MAX_TEXT in daemon/teams.ts). */
export const MAX_SEND = 20_000;

type Request = Omit<AssistParams, "requestId">;
type Job =
  | { kind: "running"; requestId: string; label: string; params: Request }
  | { kind: "failed"; label: string; error: string; params: Request }
  | { kind: "done"; outcome: AssistOutcome; params: Request };

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

export function Composer({ chatId, title, onSend }: { chatId: string; title: string; onSend: (text: string) => void }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const length = sentLength(text);
  const over = length > MAX_SEND;
  const can = text.trim().length > 0 && !over;

  const [menu, setMenu] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  /** The suggestion being written; an answer for any other is dropped. */
  const current = useRef<string | null>(null);
  const models = useAssistModels();
  const [picked, setPicked] = useState<Choice | null>(null);
  const known = models.kind === "ready" ? models.models : null;
  const choice = known ? (picked && resolveChoice(known, picked)) ?? resolveChoice(known, savedChoice()) : null;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // Leaving the chat stops a suggestion still being written.
  useEffect(() => () => {
    if (current.current) cancelAssist(current.current);
  }, []);

  const focusBox = () => requestAnimationFrame(() => ref.current?.focus());

  const send = () => {
    if (!can) return;
    onSend(text.trim());
    setText("");
    ref.current?.focus();
  };

  const start = (label: string, params: Request) => {
    if (current.current) cancelAssist(current.current);
    const requestId = newRequestId();
    current.current = requestId;
    setMenu(false);
    setJob({ kind: "running", requestId, label, params });
    runAssist({ ...params, requestId }).then(
      (r) => {
        if (current.current !== requestId) return;
        current.current = null;
        const model = choiceLabel(known, { provider: params.provider, model: params.model ?? null });
        setJob({
          kind: "done", params,
          outcome: { mode: params.mode, label, draft: params.text ?? "", text: String(r?.text ?? ""), notes: r?.notes ? String(r.notes) : null, model: r?.modelId ? `${model} (${r.modelId})` : model },
        });
      },
      (e: unknown) => {
        if (current.current !== requestId) return;
        current.current = null;
        const error = assistError(e, params.provider);
        setJob(error === null ? null : { kind: "failed", label, error, params });
      },
    );
  };

  const run = (a: MenuAction) => {
    if (!choice) return;
    const base = { chatId, provider: choice.provider, model: choice.model };
    const draft = text.trim().slice(0, MAX_ASSIST_TEXT);
    if (a.mode === "compose") start("Write for me", { ...base, mode: "compose", instruction: a.instruction, ...(draft ? { text: draft } : {}) });
    else if (a.mode === "rewrite") start(a.label, { ...base, mode: "rewrite", style: a.style, text: draft });
    else start("Fix spelling & grammar", { ...base, mode: "proofread", text: draft });
  };

  const cancel = () => {
    if (current.current) cancelAssist(current.current);
    current.current = null;
    setJob(null);
    focusBox();
  };

  const toggleMenu = () => {
    if (menu) focusBox();
    setMenu(!menu);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Esc in the box puts a suggestion or an error away (a running one is cancelled with its button).
    if (e.key === "Escape" && job && job.kind !== "running") {
      e.preventDefault();
      e.stopPropagation();
      setJob(null);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.altKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    send();
  };

  const mod = isMac() ? "⌘" : "Ctrl+";
  return (
    <form className="teams-composer" onSubmit={(e) => {
      e.preventDefault();
      send();
    }} onKeyDown={(e) => {
      if (e.key.toLowerCase() === "j" && (isMac() ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (job?.kind !== "running") toggleMenu();
      }
    }}>
      {job?.kind === "running" && (
        <div className="teams-assist-running" role="status">
          <span className="teams-spinner" aria-hidden />
          <span className="teams-grow">{job.label}… <span className="teams-assist-muted">{choiceLabel(known, { provider: job.params.provider, model: job.params.model ?? null })}</span></span>
          <button type="button" className="btn text small" onClick={cancel}>Cancel</button>
        </div>
      )}
      {job?.kind === "failed" && (
        <div className="teams-assist-error" role="alert">
          <span className="teams-grow">{job.label}: {job.error}</span>
          <button type="button" className="btn text small" onClick={() => start(job.label, job.params)}>Try again</button>
          <button type="button" className="btn text small" onClick={() => setJob(null)}>Dismiss</button>
        </div>
      )}
      {job?.kind === "done" && (
        <AssistPreview outcome={job.outcome}
          onUse={() => {
            setText(job.outcome.text);
            setJob(null);
            focusBox();
          }}
          onRetry={() => start(job.outcome.label, job.params)}
          onDiscard={() => {
            setJob(null);
            focusBox();
          }} />
      )}
      {menu && (
        <AssistMenu hasDraft={text.trim() !== ""} models={models} choice={choice}
          onChoose={(c) => {
            setPicked(c);
            saveChoice(c);
          }}
          onRun={run}
          onClose={() => {
            setMenu(false);
            focusBox();
          }} />
      )}
      <div className="teams-composer-row">
        <button type="button" className={clsx("btn teams-assist-btn", menu && "teams-assist-open")} aria-label="Writing assistant" aria-expanded={menu}
          aria-keyshortcuts={isMac() ? "Meta+J" : "Control+J"} title={`Writing assistant (${mod}J)`} disabled={job?.kind === "running"} onClick={toggleMenu}>
          <span aria-hidden>✨</span>
        </button>
        <textarea ref={ref} rows={1} value={text} placeholder={`Message ${title}…`} aria-label={`Message ${title}`} aria-describedby={hintId}
          aria-invalid={over} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} />
        <button type="submit" className="btn primary teams-send" aria-label="Send" title="Send" disabled={!can}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M2 2.5 14.5 8 2 13.5l1.6-4.7L10 8 3.6 7.2z" />
          </svg>
        </button>
      </div>
      <div id={hintId} className="teams-composer-foot">
        <span className="teams-hint">Enter to send · Shift+Enter for a new line · {mod}J writing assistant</span>
        {length >= MAX_SEND * 0.9 && (
          <span className={clsx("teams-count", over && "teams-count-over")} role={over ? "alert" : undefined}>
            {over ? `Too long: ${length.toLocaleString()} / ${MAX_SEND.toLocaleString()}` : `${length.toLocaleString()} / ${MAX_SEND.toLocaleString()}`}
          </span>
        )}
      </div>
    </form>
  );
}
