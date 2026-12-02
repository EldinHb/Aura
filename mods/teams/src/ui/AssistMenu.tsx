// The composer's ✨ menu: "Write for me…" (an instruction; Enter runs), the rewrite styles (when
// the draft has text), "Fix spelling & grammar", and which model runs them. Esc closes it.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { MAX_ASSIST_INSTRUCTION, type AssistStyle } from "../shared/types";
import { choiceLabel, modelsOf, PROVIDER_LABEL, reloadModels, type Choice, type ModelsState } from "./assist";

export const STYLES: ReadonlyArray<{ style: AssistStyle; label: string }> = [
  { style: "rephrase", label: "Rephrase" },
  { style: "shorter", label: "Shorter" },
  { style: "longer", label: "Longer" },
  { style: "formal", label: "More formal" },
  { style: "casual", label: "More casual" },
  { style: "emojify", label: "Emojify" },
];

export type MenuAction =
  | { mode: "compose"; instruction: string }
  | { mode: "rewrite"; style: AssistStyle; label: string }
  | { mode: "proofread" };

export function AssistMenu({ hasDraft, models, choice, onChoose, onRun, onClose }: {
  hasDraft: boolean;
  models: ModelsState;
  choice: Choice | null;
  onChoose: (c: Choice) => void;
  onRun: (a: MenuAction) => void;
  onClose: () => void;
}) {
  const [instruction, setInstruction] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const selectId = useId();
  const ready = models.kind === "ready" && choice !== null;
  useEffect(() => inputRef.current?.focus(), []);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  const compose = () => {
    const text = instruction.trim();
    if (text && ready) onRun({ mode: "compose", instruction: text });
  };
  return (
    <div className="teams-assist-menu" role="dialog" aria-label="Writing assistant" data-keynav data-own-escape onKeyDown={onKeyDown}>
      <label className="teams-assist-label" htmlFor={inputId}>Write for me</label>
      <div className="teams-assist-write">
        <input ref={inputRef} id={inputId} className="teams-input" value={instruction} maxLength={MAX_ASSIST_INSTRUCTION} autoComplete="off"
          placeholder={hasDraft ? "What should it say? (starts from your draft)" : "What should it say?"}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              compose();
            }
          }} />
        <button type="button" className="btn primary small" disabled={!ready || !instruction.trim()} onClick={compose}>Write</button>
      </div>
      <div className="teams-assist-group" role="group" aria-label="Rewrite the draft">
        <span className="teams-assist-label">Rewrite {hasDraft ? "" : "(type a draft first)"}</span>
        <div className="teams-assist-chips">
          {STYLES.map((s) => (
            <button key={s.style} type="button" className="btn small teams-assist-chip" disabled={!ready || !hasDraft}
              onClick={() => onRun({ mode: "rewrite", style: s.style, label: s.label })}>{s.label}</button>
          ))}
        </div>
      </div>
      <button type="button" className="btn small teams-assist-fix" disabled={!ready || !hasDraft} onClick={() => onRun({ mode: "proofread" })}>Fix spelling &amp; grammar</button>
      <div className="teams-assist-model-row">
        <label className="teams-assist-label" htmlFor={selectId}>Model</label>
        <ModelPicker id={selectId} models={models} choice={choice} onChoose={onChoose} />
      </div>
    </div>
  );
}

const SEP = "\u0000";

function ModelPicker({ id, models, choice, onChoose }: { id: string; models: ModelsState; choice: Choice | null; onChoose: (c: Choice) => void }) {
  if (models.kind === "loading") return <span id={id} className="teams-assist-muted" role="status">Loading models…</span>;
  if (models.kind === "error") {
    return (
      <span className="teams-assist-muted" role="alert">
        Couldn't list models: {models.message}{" "}
        <button type="button" className="teams-link-btn" onClick={() => void reloadModels()}>Retry</button>
      </span>
    );
  }
  if (models.models.providers.length === 0 || !choice) {
    return (
      <span className="teams-assist-muted" role="status">
        No assistant available. Install Claude Code or the Codex CLI on this computer.{" "}
        <button type="button" className="teams-link-btn" onClick={() => void reloadModels()}>Check again</button>
      </span>
    );
  }
  const value = `${choice.provider}${SEP}${choice.model ?? ""}`;
  return (
    <select id={id} className="teams-assist-select" value={value} title={choiceLabel(models.models, choice)}
      onChange={(e) => {
        const [provider, model] = e.target.value.split(SEP);
        const p = models.models.providers.find((x) => x.provider === provider);
        if (p) onChoose({ provider: p.provider, model: model || null });
      }}>
      {models.models.providers.map((p) => (
        <optgroup key={p.provider} label={`${PROVIDER_LABEL[p.provider] ?? p.provider}${p.version ? ` ${p.version}` : ""}`}>
          <option value={`${p.provider}${SEP}`}>Default</option>
          {modelsOf(models.models, p.provider).map((m) => (
            <option key={m.id} value={`${p.provider}${SEP}${m.id}`} title={m.description ?? undefined}>{m.displayName}{m.isDefault ? " (default)" : ""}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
