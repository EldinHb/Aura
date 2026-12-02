// The composer's ✨ menu: "Write for me…" (an instruction; Enter runs), the rewrite styles (when
// the draft has text), "Fix spelling & grammar", and which model runs them. Esc closes it.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { useListNav } from "@aura/host";
import { MAX_ASSIST_INSTRUCTION, type AssistModels, type AssistStyle } from "../shared/types";
import { choiceLabel, providerName, reloadModels, type Choice, type ModelsState } from "./assist";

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
  if (models.kind === "ready" && models.models.providers.length === 0) {
    return (
      <div className="teams-assist-menu" role="dialog" aria-label="Writing assistant" data-keynav data-own-escape onKeyDown={onKeyDown}>
        <NoAssistant models={models.models} />
      </div>
    );
  }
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
        <span className="teams-assist-label" id={`${selectId}-label`}>Model</span>
        <ModelPicker id={selectId} models={models} choice={choice} onChoose={onChoose} />
      </div>
    </div>
  );
}

/** Why there is no assistant: the first installed provider's reason, else what to install. */
function NoAssistant({ models }: { models: AssistModels }) {
  const first = (models.unavailable ?? [])[0];
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <p className="teams-assist-none" role="status">
      {first
        ? <>{providerName(first.provider)}{first.version ? ` ${first.version}` : ""} can't be used here: {first.reason}</>
        : "No assistant available. Install Claude Code, the Codex CLI or OpenCode on this computer."}{" "}
      <button ref={ref} type="button" className="teams-link-btn" onClick={() => void reloadModels()}>Check again</button>
    </p>
  );
}

/** Above this many choices the picker gets a search field. */
export const SEARCH_FROM = 10;

interface Option {
  choice: Choice;
  label: string;
  /** Provider heading shown before the first option of a provider. */
  group: string | null;
  hint: string | null;
  haystack: string;
}

function optionsOf(models: AssistModels): Option[] {
  const out: Option[] = [];
  for (const p of models.providers) {
    const provider = providerName(p.provider);
    const group = `${provider}${p.version ? ` ${p.version}` : ""}`;
    out.push({ choice: { provider: p.provider, model: null }, label: `${provider} default`, group, hint: null, haystack: `${provider} default`.toLowerCase() });
    for (const m of p.models) {
      out.push({
        choice: { provider: p.provider, model: m.id },
        label: `${m.displayName}${m.isDefault ? " (default)" : ""}`,
        group: null,
        hint: m.description,
        haystack: `${provider} ${m.displayName} ${m.id} ${m.description ?? ""}`.toLowerCase(),
      });
    }
  }
  return out;
}

const same = (a: Choice, b: Choice | null) => !!b && a.provider === b.provider && a.model === b.model;

/**
 * Which model runs the assistant: a button with the current one; it opens a list grouped by
 * provider (searchable when long: OpenCode can list many `provider/model` ids). ↑/↓ and Enter
 * choose; Esc closes the list, not the menu.
 */
function ModelPicker({ id, models, choice, onChoose }: { id: string; models: ModelsState; choice: Choice | null; onChoose: (c: Choice) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listId = useId();
  const all = useMemo(() => (models.kind === "ready" ? optionsOf(models.models) : []), [models]);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = words.length ? all.filter((o) => words.every((w) => o.haystack.includes(w))) : all;
  // Installed but not usable here: listed (with why), never chosen.
  const unusable = models.kind === "ready" ? (models.models.unavailable ?? []).filter((u) =>
    !words.length || words.every((w) => `${providerName(u.provider)} ${u.reason}`.toLowerCase().includes(w))) : [];
  const pick = (i: number) => {
    const o = shown[i];
    if (!o) return;
    onChoose(o.choice);
    setOpen(false);
    setQuery("");
  };
  const nav = useListNav(shown.length, pick);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const at = shown.findIndex((o) => same(o.choice, choice));
    nav.setIndex(at < 0 ? 0 : at);
    (searchRef.current ?? listRef.current)?.focus();
  }, [open]); // Only when it opens: typing a search keeps the cursor where the list puts it.
  useEffect(() => {
    listRef.current?.querySelector(".teams-assist-option.active")?.scrollIntoView?.({ block: "nearest" });
  }, [nav.index]);

  if (models.kind === "loading") return <span id={id} className="teams-assist-muted" role="status">Loading models…</span>;
  if (models.kind === "error") {
    return (
      <span className="teams-assist-muted" role="alert">
        Couldn't list models: {models.message}{" "}
        <button type="button" className="teams-link-btn" onClick={() => void reloadModels()}>Retry</button>
      </span>
    );
  }
  // No usable provider: the menu says why (NoAssistant) instead of showing the picker.
  if (!choice) return null;
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setQuery("");
      return;
    }
    // In the search field only the list's own keys: Home, End and digits stay the field's.
    const inField = (e.target as HTMLElement).tagName === "INPUT";
    if (!inField || ["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Enter"].includes(e.key)) nav.onKeyDown(e);
  };
  return (
    <div className="teams-assist-picker">
      <button type="button" id={id} className="btn small teams-assist-current" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-label={`Model: ${choiceLabel(models.models, choice)}`} title={choiceLabel(models.models, choice)} onClick={() => setOpen(!open)}>
        <span className="teams-assist-current-text">{choiceLabel(models.models, choice)}</span>
        <span className="teams-assist-caret" aria-hidden>▾</span>
      </button>
      {open && (
        <div className="teams-assist-models" onKeyDown={keys}>
          {all.length + (models.models.unavailable?.length ?? 0) > SEARCH_FROM && (
            <input ref={searchRef} className="teams-input teams-assist-search" type="search" value={query} placeholder="Search models…" aria-label="Search models"
              aria-controls={listId} aria-activedescendant={shown.length ? `${listId}-${nav.index}` : undefined} autoComplete="off"
              onChange={(e) => {
                setQuery(e.target.value);
                nav.setIndex(0);
              }} />
          )}
          <div ref={listRef} id={listId} className="teams-assist-model-list" role="listbox" aria-label="Models" tabIndex={-1}
            aria-activedescendant={shown.length ? `${listId}-${nav.index}` : undefined}>
            {shown.length === 0 && unusable.length === 0 && <p className="teams-assist-muted">No model matches “{query}”</p>}
            {shown.map((o, i) => {
              const heading = words.length ? (i === 0 || shown[i - 1].choice.provider !== o.choice.provider ? providerName(o.choice.provider) : null) : o.group;
              return (
                <div key={`${o.choice.provider}/${o.choice.model ?? ""}`}>
                  {heading && <div className="teams-assist-group-title">{heading}</div>}
                  <div id={`${listId}-${i}`} role="option" aria-selected={same(o.choice, choice)} title={o.hint ?? undefined}
                    className={clsx("teams-assist-option", i === nav.index && "active", same(o.choice, choice) && "chosen")}
                    onMouseEnter={() => nav.setIndex(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
                    <span className="teams-assist-option-label">{o.label}</span>
                    {o.choice.model && o.choice.model !== o.label && <span className="teams-assist-option-id">{o.choice.model}</span>}
                  </div>
                </div>
              );
            })}
            {unusable.length > 0 && (
              <div role="group" aria-label="Not available">
                <div className="teams-assist-group-title">Not available</div>
                {unusable.map((u) => (
                  <div key={u.provider} role="option" aria-disabled="true" aria-selected={false} className="teams-assist-option teams-assist-option-off">
                    <span className="teams-assist-option-label">{providerName(u.provider)}{u.version ? ` ${u.version}` : ""}</span>
                    <span className="teams-assist-option-why">{u.reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
