import { useEffect, useState } from "react";
import { useStore } from "../../state/store";
import type { DailyUsageSettings, UserModelPrice } from "../../gen";
import { EnvelopeDefaults } from "../../components/dialogs/WorkSettingsTabs";
import { openUsage, usage } from "./state";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Settings → Usage: the daily summary, and the way to the dashboard. */
export function UsageSettingsTab() {
  const client = useStore((s) => s.client);
  const [daily, setDaily] = useState<DailyUsageSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client) return;
    usage.daily().then(setDaily, (e) => setError(message(e)));
  }, [client]);
  const save = async (next: DailyUsageSettings) => {
    setDaily(next);
    try {
      setDaily(await usage.setDaily(next));
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  return (
    <div>
      <div className="field">
        <label>Dashboard</label>
        <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
          Tokens and cost of every agent turn, by day, session, feature, project, agent and model. Costs an agent does not report are estimated from list prices or the
          prices below; models without a known price count in tokens only.
        </div>
        <button type="button" className="btn small" data-command="usage.open" onClick={() => openUsage()}>Open usage and cost…</button>
      </div>
      <EnvelopeDefaults />
      <div className="field">
        <label>
          <input type="checkbox" checked={!!daily?.enabled} disabled={!daily} onChange={(e) => daily && void save({ ...daily, enabled: e.target.checked })} style={{ marginRight: 6 }} />
          Daily usage summary at{" "}
          <input
            type="time"
            className="usage-time"
            aria-label="Time of the daily summary"
            value={daily?.time ?? "18:00"}
            disabled={!daily}
            onChange={(e) => daily && e.target.value && void save({ ...daily, time: e.target.value })}
          />
        </label>
        <span className="dim" style={{ fontSize: 11 }}>
          Aura writes a summary of the 24 hours before (totals, cost, the biggest sessions and features, what changed) and shows it as a notification here and on paired
          phones. It needs no model: it is made from the data. A time already past today starts tomorrow.
        </span>
        {error && <span className="err-text" style={{ fontSize: 12 }}>{error}</span>}
      </div>
      <ModelPrices />
    </div>
  );
}

/** One row being edited: the numbers as typed. */
type PriceRow = { model: string; input: string; output: string; cache_read: string; cache_write: string };

const toRow = (p: UserModelPrice): PriceRow => ({
  model: p.model,
  input: String(p.input),
  output: String(p.output),
  cache_read: p.cache_read == null ? "" : String(p.cache_read),
  cache_write: p.cache_write == null ? "" : String(p.cache_write),
});

/** The rows as prices, or what is wrong with them. Empty cache prices are unknown. */
export function parsePriceRows(rows: PriceRow[]): UserModelPrice[] | string {
  const out: UserModelPrice[] = [];
  for (const r of rows) {
    const model = r.model.trim();
    if (!model && !r.input.trim() && !r.output.trim() && !r.cache_read.trim() && !r.cache_write.trim()) continue;
    if (!model) return "Every price needs a model id.";
    const num = (v: string, optional: boolean): number | null | undefined => {
      const t = v.trim();
      if (!t) return optional ? null : undefined;
      const n = Number(t);
      return Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const input = num(r.input, false);
    const output = num(r.output, false);
    const cache_read = num(r.cache_read, true);
    const cache_write = num(r.cache_write, true);
    if (input == null || output == null) return `${model}: input and output need a price of 0 or more.`;
    if (cache_read === undefined || cache_write === undefined) return `${model}: cache prices must be numbers of 0 or more, or empty.`;
    out.push({ model, input, output, cache_read, cache_write });
  }
  return out;
}

/** Settings → Usage: prices per model for the ones Aura has no price for, used by the usage view and feature costs. */
function ModelPrices() {
  const client = useStore((s) => s.client);
  const [rows, setRows] = useState<PriceRow[] | null>(null);
  const [saved, setSaved] = useState<string>("[]");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!client) return;
    usage.prices().then((p) => { setRows(p.map(toRow)); setSaved(JSON.stringify(p.map(toRow))); }, (e) => setError(message(e)));
  }, [client]);
  if (!rows) return null;
  const edit = (i: number, key: keyof PriceRow, value: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [key]: value } : r)));
  const save = async () => {
    const parsed = parsePriceRows(rows);
    if (typeof parsed === "string") { setError(parsed); return; }
    try {
      const next = (await usage.setPrices(parsed)).map(toRow);
      setRows(next);
      setSaved(JSON.stringify(next));
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  };
  const columns: [keyof PriceRow, string][] = [["input", "Input"], ["output", "Output"], ["cache_read", "Cache read"], ["cache_write", "Cache write"]];
  return (
    <div className="field">
      <label>Model prices</label>
      <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
        USD per million tokens, for models Aura has no price for (Codex and Gemini models, say) or to correct one. Aura does not guess: a model without a price, or a turn
        that used the cache when its cache price is empty, stays unknown and counts in tokens only. A cost the agent reports itself is always used as is.
      </div>
      <table className="usage-prices">
        <thead>
          <tr><th>Model</th>{columns.map(([, label]) => <th key={label}>{label}</th>)}<th /></tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td><input aria-label="Model id" placeholder="gpt-5.2-codex" value={r.model} onChange={(e) => edit(i, "model", e.target.value)} /></td>
              {columns.map(([key, label]) => (
                <td key={key}>
                  <input aria-label={`${label} price of ${r.model || "the model"}`} inputMode="decimal" placeholder={key.startsWith("cache") ? "unknown" : "0.00"} value={r[key]} onChange={(e) => edit(i, key, e.target.value)} />
                </td>
              ))}
              <td><button type="button" className="btn small" data-hint aria-label={`Remove the price of ${r.model || "this model"}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
        <button type="button" className="btn small" data-hint onClick={() => setRows([...rows, { model: "", input: "", output: "", cache_read: "", cache_write: "" }])}>Add model</button>
        <button type="button" className="btn small primary" data-hint disabled={JSON.stringify(rows) === saved} onClick={() => void save()}>Save prices</button>
      </div>
      {error && <span className="err-text" style={{ fontSize: 12 }}>{error}</span>}
    </div>
  );
}
