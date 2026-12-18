import { useEffect, useState } from "react";
import type { ProviderInfo } from "../../gen";
import type { RpcClient } from "../../lib/rpc";

const kinds = [
  ["read", "Read"], ["edit", "Edit"], ["execute", "Execute / shell"],
  ["fetch", "Fetch / network"], ["other", "Other"],
] as const;
type Policy = Record<typeof kinds[number][0], "ask" | "allow">;
const ask: Policy = { read: "ask", edit: "ask", execute: "ask", fetch: "ask", other: "ask" };
const presets: [string, Policy][] = [
  ["Ask for everything", ask],
  ["Auto-approve reads and edits, ask for shell", { ...ask, read: "allow", edit: "allow" }],
  ["Approve everything", { read: "allow", edit: "allow", execute: "allow", fetch: "allow", other: "allow" }],
];

type Client = Pick<RpcClient, "getSetting" | "setSetting">;

export function AcpApprovals({ agents, client }: { agents: ProviderInfo["agents"]; client: Client }) {
  const [selected, setSelected] = useState("");
  const agent = agents.find((a) => a.id === selected) ?? agents.find((a) => a.available) ?? agents[0];
  return (
    <div style={{ marginTop: 12 }}>
      <label>Approval policy for{" "}
        <select value={agent.id} onChange={(e) => setSelected(e.target.value)}>
          {agents.map((a) => <option key={a.id} value={a.id}>{a.display_name}</option>)}
        </select>
      </label>
      <p className="dim">Applies to new requests in all sessions of this agent. Session Auto-approve overrides this policy. Aura can only ask about actions the agent sends for approval. Other includes search, delete, move and switch_mode.</p>
      <PolicyEditor key={agent.id} agent={agent.id} client={client} />
    </div>
  );
}

function PolicyEditor({ agent, client }: { agent: string; client: Client }) {
  const key = `acp.approvals.${agent}`;
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let active = true;
    client.getSetting(key).then((value) => {
      if (!active) return;
      const stored = JSON.parse(value ?? "{}");
      const loaded = { ...ask };
      for (const [kind] of kinds) if (stored?.[kind] === "allow") loaded[kind] = "allow";
      setPolicy(loaded);
    }).catch((e) => { if (active) setStatus(String(e)); });
    return () => { active = false; };
  }, [client, key]);

  const change = (next: Policy) => { setStatus(""); setPolicy(next); };
  const save = async () => {
    setSaving(true);
    try {
      await client.setSetting(key, JSON.stringify(policy));
      setStatus("Policy saved");
    } catch (e) {
      setStatus(String(e));
    } finally {
      setSaving(false);
    }
  };
  if (!policy) return <span role="status">{status || "Loading…"}</span>;
  return (
    <div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {presets.map(([label, preset]) => <button type="button" data-hint className="btn small" disabled={saving} key={label} onClick={() => change(preset)}>{label}</button>)}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, margin: "10px 0" }}>
        {kinds.map(([key, label]) => (
          <label key={key}>{label}{" "}
            <select disabled={saving} value={policy[key]} onChange={(e) => change({ ...policy, [key]: e.target.value })}>
              <option value="ask">Ask</option>
              <option value="allow">Allow</option>
            </select>
          </label>
        ))}
      </div>
      <button type="button" data-hint className="btn small primary" disabled={saving} onClick={() => void save()}>Save policy</button>{" "}
      <span role="status">{status}</span>
    </div>
  );
}
