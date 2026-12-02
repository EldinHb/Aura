// The compose assist's result above the composer: the new text (for a rewrite or a fix, as a
// word-level diff against the draft), the model's notes, and Use / Try again / Discard. It never
// sends: Use only puts the text in the composer. Everything is rendered as text.
import { useMemo } from "react";
import { wordDiff } from "./diff";

export type AssistMode = "compose" | "rewrite" | "proofread";

export interface AssistOutcome {
  mode: AssistMode;
  /** What the menu said it was doing ("Shorter", "Fix spelling & grammar", "Write for me"). */
  label: string;
  /** The draft it started from ("" for compose). */
  draft: string;
  text: string;
  notes: string | null;
  /** "provider · model", for the card's footer. */
  model: string;
}

export function AssistPreview({ outcome, onUse, onRetry, onDiscard }: {
  outcome: AssistOutcome;
  onUse: () => void;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  const showDiff = outcome.mode !== "compose" && outcome.draft.trim() !== "";
  const parts = useMemo(() => (showDiff ? wordDiff(outcome.draft, outcome.text) : null), [showDiff, outcome.draft, outcome.text]);
  const unchanged = parts !== null && parts.every((p) => p.op === "same");
  return (
    <section className="teams-assist-preview" aria-label={`${outcome.label}: suggestion`}>
      <header className="teams-assist-head">
        <span className="teams-assist-glyph" aria-hidden>✨</span>
        <span className="teams-assist-title">{outcome.label}</span>
        <span className="teams-assist-model" title={outcome.model}>{outcome.model}</span>
      </header>
      {parts ? (
        <div className="teams-assist-text teams-text" aria-label="Suggested text, with changes">
          {unchanged ? outcome.text : parts.map((p, i) => (p.op === "same" ? <span key={i}>{p.text}</span>
            : p.op === "del" ? <del key={i} className="teams-assist-del">{p.text}</del>
            : <ins key={i} className="teams-assist-ins">{p.text}</ins>))}
        </div>
      ) : (
        <div className="teams-assist-text teams-text" aria-label="Suggested text">{outcome.text}</div>
      )}
      {unchanged && <p className="teams-assist-notes">No changes needed.</p>}
      {outcome.notes && <p className="teams-assist-notes">{outcome.notes}</p>}
      <div className="teams-assist-actions">
        <button type="button" className="btn primary small" disabled={unchanged} onClick={onUse}>Use</button>
        <button type="button" className="btn small" onClick={onRetry}>Try again</button>
        <button type="button" className="btn text small" onClick={onDiscard}>Discard</button>
      </div>
    </section>
  );
}
