import { useEffect, useState } from "react";
import clsx from "clsx";
import { Modal } from "../Modal";
import { PromptChecks, useRenderedPrompt } from "../PromptConditions";
import { useStore } from "../../state/store";
import type { EffectivePrompt, PromptContext, PromptSource } from "../../gen";

type View = "session" | "full";

const SOURCE_LABEL: Record<PromptSource, string> = {
  user: "Yours",
  default: "Aura's default",
  aura: "Aura",
  specialist: "Specialist",
};

/** The context the session prompt's blocks are checked in; only the warnings are shown, so any context does. */
const CHECK_CONTEXT: PromptContext = { orchestrator: false, worker: false, feature_owner: false, load_balancer: false, agent: "" };

/** One session's own system prompt, and the full prompt its agent starts with, part by part. */
export function SystemPromptDialog({ sessionId, view: initialView = "session" }: { sessionId: string; view?: View }) {
  const session = useStore((s) => s.sessions[sessionId]);
  const client = useStore((s) => s.client);
  const closeDialog = useStore((s) => s.closeDialog);
  const openDialog = useStore((s) => s.openDialog);
  const toast = useStore((s) => s.toast);
  const [view, setView] = useState<View>(initialView);
  const saved = session?.system_prompt ?? "";
  const [value, setValue] = useState(saved);
  const [effective, setEffective] = useState<EffectivePrompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rendered = useRenderedPrompt(client, value, CHECK_CONTEXT);

  useEffect(() => {
    if (!client) return;
    client.effectivePrompt(sessionId).then(setEffective, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client, sessionId]);

  const save = async () => {
    if (!client) return;
    try {
      await client.setSystemPrompt(sessionId, value.trim() ? value : null);
      toast(session?.status === "idle" ? "System prompt saved; the agent picks it up with your next message" : "System prompt saved; the agent picks it up the next time it starts");
      closeDialog();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const copy = async () => {
    if (!effective) return;
    try {
      await navigator.clipboard.writeText(effective.text);
      toast("Full system prompt copied");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const tab = (v: View, label: string) => (
    <button type="button" role="tab" id={`system-prompt-tab-${v}`} aria-controls={`system-prompt-panel-${v}`} aria-selected={view === v} data-autofocus={(v === "full" && initialView === "full") || undefined} data-hint className={clsx("tab", view === v && "active")} onClick={() => setView(v)}>
      {label}
    </button>
  );

  return (
    <Modal
      title={`System prompt · ${session?.title ?? ""}`}
      width={760}
      onSubmit={() => void save()}
      footer={
        <>
          <button type="button" className="btn" data-hint onClick={() => openDialog({ kind: "settings", tab: "prompts" })}>Global and agent prompts…</button>
          {view === "full" && <button type="button" className="btn" data-hint disabled={!effective} onClick={() => void copy()}>Copy full prompt</button>}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn" data-command="dialog.cancel" onClick={closeDialog}>Cancel</button>
          <button type="button" className="btn primary" data-command="dialog.confirm" onClick={() => void save()}>Save <kbd>⌘↩</kbd></button>
        </>
      }
    >
      <div className="tabs inline prompt-tabs" role="tablist" aria-label="System prompt">
        {tab("session", "This session")}
        {tab("full", "Full system prompt")}
      </div>
      {view === "session" ? (
        <div className="field" role="tabpanel" id="system-prompt-panel-session" aria-labelledby="system-prompt-tab-session">
          <label htmlFor="session-system-prompt">This session</label>
          <textarea
            id="session-system-prompt"
            className="prompt-input"
            data-autofocus
            rows={8}
            placeholder="Instructions for this session only, added after the global and agent prompts"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <PromptChecks rendered={rendered} />
          <span className="dim prompt-help">
            <span className="mono">{"{{agent}}"}</span>, <span className="mono">{"{{model}}"}</span> and <span className="mono">{"{{effort}}"}</span> are filled in when the agent starts; conditional sections such as <span className="mono">{"{{#if orchestrator}}…{{/if}}"}</span> work as in the global prompt. An idle agent restarts with the new prompt on your next message; a working one keeps its prompt until it next starts.
          </span>
        </div>
      ) : (
        <div className="prompt-full" role="tabpanel" id="system-prompt-panel-full" aria-labelledby="system-prompt-tab-full">
          {error ? (
            <div className="err-text">{error}</div>
          ) : !effective ? (
            <div className="dim">Loading…</div>
          ) : (
            <>
              <p className={clsx("prompt-note", effective.pending ? "warn" : "dim")}>
                {effective.new_conversation
                  ? "The agent resumed a conversation that keeps the prompt it began with; this one applies to a new conversation."
                  : effective.pending
                  ? "The agent is running with an earlier version of this prompt; this one applies from its next start."
                  : session?.mode === "terminal"
                    ? "As the current settings make it. In the terminal view the agent keeps the prompt it was opened with until the session is switched to that view again."
                    : "What the agent gets, as the current settings make it, read-only."}
                {value !== saved && " Unsaved changes to this session's prompt are not included."}
              </p>
              {effective.parts.length === 0 && <div className="dim">No system prompt</div>}
              {effective.parts.map((p, i) => (
                <section key={i} className="prompt-part" aria-label={p.label}>
                  <div className="prompt-part-head">
                    <span>{p.label}</span>
                    <span className={clsx("chip", `prompt-source-${p.source}`)}>{SOURCE_LABEL[p.source]}</span>
                  </div>
                  <pre>{p.text}</pre>
                </section>
              ))}
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
