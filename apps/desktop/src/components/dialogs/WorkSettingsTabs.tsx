/**
 * Settings › Review and Settings › Airlock, and the envelope defaults under
 * Usage (addendum §8): settings kept on this computer's daemon, each saved as
 * it changes; the daemon checks them and says what is wrong.
 */
import { useEffect, useState } from "react";
import type { AirlockRepoSettings } from "../../gen";
import { selectLocalClient, useStore } from "../../state/store";

/** One daemon setting: its raw stored value (null until read, `fallback` when unset) and a save that reports failures. */
function useDaemonSetting(key: string, fallback: string): [string | null, (v: string) => Promise<boolean>] {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    client?.getSetting(key).then((v) => on && setValue(v ?? fallback), () => on && setValue(fallback));
    return () => {
      on = false;
    };
  }, [client, key, fallback]);
  const save = async (v: string) => {
    if (!client) return false;
    try {
      await client.setSetting(key, v);
      setValue(v);
      return true;
    } catch (e) {
      toast(`Could not save: ${e instanceof Error ? e.message : String(e)}`, "error");
      return false;
    }
  };
  return [value, save];
}

const listText = (raw: string | null) => {
  try {
    const v: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.join("\n") : "";
  } catch {
    return "";
  }
};
const lines = (text: string) => JSON.stringify(text.split("\n").map((l) => l.trim()).filter(Boolean));

/** A text field saved on blur. */
function Field({ id, label, settingKey, fallback, hint, type = "text", list }: { id: string; label: string; settingKey: string; fallback: string; hint?: string; type?: "text" | "number"; list?: boolean }) {
  const [value, save] = useDaemonSetting(settingKey, fallback);
  const shown = list ? listText(value) : value ?? "";
  const [draft, setDraft] = useState(shown);
  useEffect(() => setDraft(shown), [shown]);
  if (value === null) return <div className="dim">Loading…</div>;
  return (
    <div className="field wide">
      <label htmlFor={id}>{label}</label>
      {list ? (
        <textarea id={id} rows={5} value={draft} spellCheck={false} onChange={(e) => setDraft(e.target.value)} onBlur={() => void save(lines(draft))} />
      ) : (
        <input id={id} type={type} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => draft !== value && void save(draft.trim())} />
      )}
      {hint && <span className="dim hint-line">{hint}</span>}
    </div>
  );
}

/** A checkbox saved as "true" / "false". */
function Check({ label, settingKey, fallback }: { label: string; settingKey: string; fallback: boolean }) {
  const [value, save] = useDaemonSetting(settingKey, String(fallback));
  return (
    <label className="check-row">
      <input type="checkbox" checked={value === "true"} disabled={value === null} onChange={(e) => void save(String(e.target.checked))} /> {label}
    </label>
  );
}

export const SENSITIVE_DEFAULT = ["**/auth/**", "**/*secret*", "**/*credential*", "**/.env*", "**/migrations/**", ".github/workflows/**", "**/Dockerfile*", "**/*.tf", "infra/**", "**/payment*/**", "**/security/**"];

/** Settings › Review: what the Result card's Proof flags, and the critic. */
export function ReviewSettingsTab() {
  return (
    <div className="prompts-tab work-settings">
      <p className="dim prompt-help">The Result card lists gaps without any AI: sensitive paths, large changes, dependency changes, tests that did not run or were weakened. A critic is an extra, read-only review of each result by an agent; it costs tokens and never accepts.</p>
      <Field id="proof-sensitive" label="Sensitive paths (one glob per line)" settingKey="proof.sensitive_patterns" fallback={JSON.stringify(SENSITIVE_DEFAULT)} list hint="A repository can add its own in .aura/sensitive, one per line. Accepting with a sensitive path changed asks first." />
      <Field id="proof-large" label="A change is large past (lines added + deleted)" settingKey="proof.large_change_lines" fallback="800" type="number" />
      <Check label="Review results with a critic in new sessions" settingKey="proof.critic_default" fallback={false} />
      <Field id="proof-critic-model" label="Critic model (empty: the session's own)" settingKey="proof.critic_model" fallback="" />
    </div>
  );
}

/** One repository's Airlock settings in the per-repository table. */
function RepoRow({ root, r, onChange, onRemove }: { root: string; r: AirlockRepoSettings; onChange: (r: AirlockRepoSettings) => void; onRemove: () => void }) {
  return (
    <tr>
      <td className="mono" title={root}>{root}</td>
      <td>
        <select aria-label={`Airlock for ${root}`} value={r.mode} onChange={(e) => onChange({ ...r, mode: e.target.value })}>
          <option value="inherit">As everywhere</option>
          <option value="stage">Stage</option>
          <option value="off">Off</option>
        </select>
      </td>
      <td><input type="checkbox" aria-label={`Pushes to the session's own branch run in ${root}`} checked={!!r.allow_own_branch_push} onChange={(e) => onChange({ ...r, allow_own_branch_push: e.target.checked })} /></td>
      <td><button type="button" className="btn small text" data-hint onClick={onRemove}>Remove</button></td>
    </tr>
  );
}

/** Settings › Airlock: whether agents' pushes, PRs and comments wait for the user, and how they confirm. */
export function AirlockSettingsTab() {
  const [mode, saveMode] = useDaemonSetting("airlock.mode", "stage");
  const [style, saveStyle] = useDaemonSetting("airlock.confirm_style", "hold");
  const [repos, saveRepos] = useDaemonSetting("airlock.repos", "{}");
  const [adding, setAdding] = useState("");
  let table: Record<string, AirlockRepoSettings> = {};
  try {
    table = JSON.parse(repos ?? "{}") as Record<string, AirlockRepoSettings>;
  } catch {
    table = {};
  }
  const put = (next: Record<string, AirlockRepoSettings>) => void saveRepos(JSON.stringify(next));
  return (
    <div className="prompts-tab work-settings">
      <p className="dim prompt-help">Airlock covers git push, the gh CLI and GitHub MCP tools. Other ways to reach GitHub (curl, custom scripts) are not stopped.</p>
      <div className="radio-row" role="radiogroup" aria-label="Airlock">
        {(["stage", "off"] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} className={`btn small${mode === m ? " primary" : ""}`} data-hint disabled={mode === null} onClick={() => void saveMode(m)}>
            {m === "stage" ? "Stage agents' external actions for me" : "Off: agents push and post themselves"}
          </button>
        ))}
      </div>
      <Check label="Let pushes to a session's own worktree branch run (a receipt is still kept)" settingKey="airlock.allow_own_branch_push" fallback={false} />
      <div className="field">
        <label htmlFor="airlock-style">Confirm by</label>
        <select id="airlock-style" value={style ?? "hold"} disabled={style === null} onChange={(e) => void saveStyle(e.target.value)}>
          <option value="hold">Holding Enter or the button</option>
          <option value="dialog">A confirmation dialog</option>
        </select>
      </div>
      <Field id="airlock-hold" label="Hold for (ms, 200–5000)" settingKey="airlock.hold_ms" fallback="800" type="number" />
      <Field id="airlock-expire" label="Staged actions expire after (hours)" settingKey="airlock.expire_hours" fallback="72" type="number" />
      <Field id="airlock-timeout" label="A confirmed action may run for (seconds)" settingKey="airlock.run_timeout_s" fallback="120" type="number" />
      <Field id="airlock-hosts" label="Hosts whose git pushes are staged (one per line)" settingKey="airlock.hosts" fallback='["github.com"]' list />
      <h4 className="section-head">Per repository</h4>
      <table className="airlock-repos">
        <thead><tr><th>Repository</th><th>Airlock</th><th>Own-branch pushes run</th><th /></tr></thead>
        <tbody>
          {Object.entries(table).map(([root, r]) => (
            <RepoRow key={root} root={root} r={r} onChange={(x) => put({ ...table, [root]: x })} onRemove={() => put(Object.fromEntries(Object.entries(table).filter(([k]) => k !== root)))} />
          ))}
        </tbody>
      </table>
      <form className="row-controls" onSubmit={(e) => { e.preventDefault(); const root = adding.trim(); if (root) { put({ ...table, [root]: { mode: "inherit", allow_own_branch_push: null } }); setAdding(""); } }}>
        <input type="text" aria-label="Repository root to add" placeholder="/path/to/repository" value={adding} onChange={(e) => setAdding(e.target.value)} />
        <button type="submit" className="btn small" data-hint disabled={!adding.trim()}>Add</button>
      </form>
    </div>
  );
}

/** Settings › Usage: the caps new sessions start with, and when the wrap-up message goes. */
export function EnvelopeDefaults() {
  return (
    <div className="work-settings">
      <h4 className="section-head">Envelopes</h4>
      <Field id="env-usd" label="Default cap per session ($, empty for none)" settingKey="envelope.default_usd" fallback="" type="number" />
      <Field id="env-min" label="Default cap per session (active minutes, empty for none)" settingKey="envelope.default_minutes" fallback="" type="number" />
      <Field id="env-wrap" label="Send the wrap-up message at (% of the cap)" settingKey="envelope.wrap_up_pct" fallback="80" type="number" />
    </div>
  );
}
