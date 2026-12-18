import { useId, useState, type ReactNode } from "react";
import type { PromptContext } from "../../gen";
import { selectLocalClient, useStore } from "../../state/store";
import { PromptChecks, useRenderedPrompt } from "../PromptConditions";

const NO_CONTEXT: PromptContext = { orchestrator: false, worker: false, feature_owner: false, load_balancer: false, agent: "" };

/** A prompt's text with Save and Discard; given a `context`, its conditional sections are checked and previewed in it. */
export function PromptEditor({ label, initial, placeholder, autofocus, rows, context, previewLabel, onSave, extra }: { label: string; initial: string; placeholder?: string; autofocus?: boolean; rows?: number; context?: PromptContext; previewLabel?: string; onSave: (v: string) => Promise<unknown>; extra?: ReactNode }) {
  const client = useStore(selectLocalClient);
  const id = useId();
  const [value, setValue] = useState(initial);
  const dirty = value !== initial;
  // Only the user's system prompts have conditional sections.
  const rendered = useRenderedPrompt(context ? client : null, value, context ?? NO_CONTEXT);
  return (
    <div className="field prompt-field">
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        className="prompt-input"
        rows={rows ?? (label.startsWith("Global") ? 10 : 3)}
        data-autofocus={autofocus || undefined}
        placeholder={placeholder}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && dirty) {
            e.preventDefault();
            e.stopPropagation();
            void onSave(value);
          }
        }}
      />
      <PromptChecks rendered={rendered} previewLabel={previewLabel} />
      <div className="prompt-actions">
        {extra}
        <span style={{ flex: 1 }} />
        {dirty && (
          <>
            <button type="button" className="btn small" data-hint onClick={() => setValue(initial)}>Discard</button>
            <button type="button" className="btn small primary" data-hint onClick={() => void onSave(value)}>Save <kbd>⌘↩</kbd></button>
          </>
        )}
      </div>
    </div>
  );
}
