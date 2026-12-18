import { useState } from "react";
import type { Behaviour, PromptContext } from "../../gen";
import { PromptEditor } from "./PromptEditor";

/**
 * A prompt per kind of work, added to every agent's system prompt under
 * "Behaviours". Built-in ones can be left empty or hidden; the user's own can
 * be renamed and deleted.
 */
export function BehavioursSection({ behaviours, context, previewLabel, onSave }: { behaviours: Behaviour[]; context: PromptContext; previewLabel: string; onSave: (list: Behaviour[], done: string) => Promise<boolean> }) {
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [adding, setAdding] = useState("");
  const change = (id: string, patch: Partial<Behaviour>, done: string) => onSave(behaviours.map((b) => (b.id === id ? { ...b, ...patch } : b)), done);
  const shown = behaviours.filter((b) => !b.hidden);
  const hidden = behaviours.filter((b) => b.hidden);
  const add = async () => {
    const name = adding.trim();
    if (!name) return;
    if (await onSave([...behaviours, { id: "", name, prompt: "", hidden: false, built_in: false }], `Behaviour ${name} added`)) setAdding("");
  };
  const rename = async () => {
    if (!renaming?.name.trim()) return;
    if (await change(renaming.id, { name: renaming.name.trim() }, "Behaviour renamed")) setRenaming(null);
  };

  return (
    <section className="prompt-section" aria-labelledby="behaviours-head">
      <h4 className="section-head" id="behaviours-head">Behaviours</h4>
      <p className="dim prompt-help">
        A prompt per kind of work. Every agent gets the ones with text, after its agent's prompt, each under a heading of its own, such as <span className="mono">### When you test</span>, or <span className="mono">### &lt;name&gt;</span> for your own. A specialist gets its own kinds of work first, as its main work: a tester Testing, a code reviewer Code review, a security reviewer Security, a frontend engineer UI/frontend and Writing code, a backend engineer Writing code, a UX or UI designer Planning &amp; design. Conditional sections and placeholders work here too.
      </p>
      {shown.map((b) => (
        <PromptEditor
          key={`${b.id}:${b.name}:${b.prompt}`}
          label={b.name}
          initial={b.prompt}
          placeholder={`${b.name}: what to do; empty adds nothing`}
          context={context}
          previewLabel={previewLabel}
          onSave={async (v) => {
            await change(b.id, { prompt: v }, `${b.name} saved`);
          }}
          extra={
            b.built_in ? (
              <button type="button" className="btn small" data-hint onClick={() => void change(b.id, { hidden: true }, `${b.name} hidden`)}>Hide</button>
            ) : renaming?.id === b.id ? (
              <>
                <input
                  type="text"
                  className="behaviour-name"
                  aria-label={`New name for ${b.name}`}
                  value={renaming.name}
                  autoFocus
                  onChange={(e) => setRenaming({ id: b.id, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                      void rename();
                    } else if (e.key === "Escape") {
                      e.stopPropagation();
                      setRenaming(null);
                    }
                  }}
                />
                <button type="button" className="btn small" data-hint disabled={!renaming.name.trim()} onClick={() => void rename()}>Rename</button>
                <button type="button" className="btn small" data-hint onClick={() => setRenaming(null)}>Cancel</button>
              </>
            ) : (
              <>
                <button type="button" className="btn small" data-hint onClick={() => setRenaming({ id: b.id, name: b.name })}>Rename…</button>
                <button type="button" className="btn small" data-hint onClick={() => void onSave(behaviours.filter((x) => x.id !== b.id), `${b.name} deleted`)}>Delete</button>
              </>
            )
          }
        />
      ))}
      {hidden.length > 0 && (
        <div className="prompt-actions behaviours-hidden">
          <span className="dim">Hidden:</span>
          {hidden.map((b) => (
            <button key={b.id} type="button" className="btn small" data-hint aria-label={`Show ${b.name}`} onClick={() => void change(b.id, { hidden: false }, `${b.name} shown`)}>{b.name}</button>
          ))}
        </div>
      )}
      <div className="prompt-actions behaviours-add">
        <input
          type="text"
          className="behaviour-name"
          aria-label="Name of a new behaviour"
          placeholder="New behaviour, e.g. Data migrations"
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              void add();
            }
          }}
        />
        <button type="button" className="btn small" data-hint disabled={!adding.trim()} onClick={() => void add()}>Add behaviour</button>
      </div>
    </section>
  );
}
