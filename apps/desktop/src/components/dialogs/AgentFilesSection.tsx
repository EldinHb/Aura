import { useEffect, useId, useState } from "react";
import type { AgentFile } from "../../gen";
import { selectLocalClient, useStore } from "../../state/store";

/** The global instruction files the installed agents' own CLIs read, with an editor each. */
export function AgentFilesSection() {
  const client = useStore(selectLocalClient);
  const [files, setFiles] = useState<AgentFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client?.agentFiles().then(setFiles, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client]);

  return (
    <section className="prompt-section" aria-labelledby="agent-files-head">
      <h4 className="section-head" id="agent-files-head">Agent instruction files</h4>
      <p className="dim prompt-help">
        Each agent's own global instructions file. The agent CLIs read these themselves, in every session, also outside Aura; Aura does not add them to its prompt. A change reaches an agent the next time it starts.
      </p>
      {error ? (
        <div className="err-text">{error}</div>
      ) : !files ? (
        <div className="dim">Loading…</div>
      ) : files.length === 0 ? (
        <div className="dim">No installed agent has a global instructions file Aura knows.</div>
      ) : (
        files.map((f) => <AgentFileEditor key={f.id} file={f} />)
      )}
    </section>
  );
}

function AgentFileEditor({ file }: { file: AgentFile }) {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const id = useId();
  // The file as last read from or written to disk.
  const [loaded, setLoaded] = useState(file);
  const [value, setValue] = useState(file.content);
  // The file changed on disk since it was loaded: as it now is.
  const [conflict, setConflict] = useState<AgentFile | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = value !== loaded.content;

  const save = async (force: boolean) => {
    if (!client) return;
    setBusy(true);
    try {
      const r = await client.saveAgentFile(loaded.id, value, loaded.exists ? loaded.content : null, force);
      if (r.saved) {
        setLoaded(r.file);
        setConflict(null);
        toast(`Saved ${r.file.path}`);
      } else {
        setConflict(r.file);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const reload = () => {
    if (!conflict) return;
    setLoaded(conflict);
    setValue(conflict.content);
    setConflict(null);
  };

  return (
    <div className="field prompt-field">
      <label htmlFor={id}>
        {loaded.agents.join(", ")} · <span className="mono">{loaded.path}</span>
        {!loaded.exists && <span className="chip agent-file-new">not created yet</span>}
      </label>
      {loaded.note && <span className="dim prompt-help">{loaded.note}</span>}
      <textarea
        id={id}
        className="prompt-input"
        rows={6}
        placeholder="Empty. Saving creates the file and its folder."
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && dirty && !busy) {
            e.preventDefault();
            e.stopPropagation();
            void save(false);
          }
        }}
      />
      {conflict && (
        <div className="prompt-warnings agent-file-conflict" role="alert">
          This file changed on disk since it was loaded. Overwrite it with your text, or load what is on disk now (your changes here are lost).
        </div>
      )}
      <div className="prompt-actions">
        <span style={{ flex: 1 }} />
        {conflict ? (
          <>
            <button type="button" className="btn small" data-hint disabled={busy} onClick={reload}>Load from disk</button>
            <button type="button" className="btn small primary" data-hint disabled={busy} onClick={() => void save(true)}>Overwrite</button>
          </>
        ) : (
          dirty && (
            <>
              <button type="button" className="btn small" data-hint disabled={busy} onClick={() => setValue(loaded.content)}>Discard</button>
              <button type="button" className="btn small primary" data-hint disabled={busy} onClick={() => void save(false)}>Save <kbd>⌘↩</kbd></button>
            </>
          )
        )}
      </div>
    </div>
  );
}
