// The app registration this mod signs in with comes from aurad's environment, never from the
// repository: AURA_TEAMS_CLIENT_ID and AURA_TEAMS_TENANT_ID. QuickJS has no `process.env`, so
// each is read with `printenv NAME` (permission `process: ["printenv"]`), which prints only that
// variable. The child inherits aurad's environment as it is: aurad adopts the login shell's PATH
// at start-up but no other variable, so where to set them matters (README › Setup).
import type { DaemonApi } from "@aura/mod-sdk/daemon";

export const CLIENT_ID_VAR = "AURA_TEAMS_CLIENT_ID";
export const TENANT_ID_VAR = "AURA_TEAMS_TENANT_ID";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isGuid(v: string): boolean {
  return GUID.test(v);
}

export interface AppConfig {
  clientId: string;
  tenantId: string;
}

export type ConfigResult = { ok: true; config: AppConfig } | { ok: false; error: string };

/** Pure: the config from the two raw values (null: not set), or what is wrong with them. */
export function checkConfig(clientId: string | null, tenantId: string | null): ConfigResult {
  const problems: string[] = [];
  const check = (name: string, v: string | null) => {
    const value = (v ?? "").trim();
    if (!value) problems.push(`${name} is not set in Aura's environment`);
    else if (!isGuid(value)) problems.push(`${name} is not a GUID (like 00000000-0000-0000-0000-000000000000)`);
    return value.toLowerCase();
  };
  const client = check(CLIENT_ID_VAR, clientId);
  const tenant = check(TENANT_ID_VAR, tenantId);
  if (problems.length) {
    return { ok: false, error: `Teams is not configured: ${problems.join("; ")}. See the Teams mod's README (Setup), then restart Aura.` };
  }
  return { ok: true, config: { clientId: client, tenantId: tenant } };
}

/** One variable of aurad's environment, or null when unset. */
async function readVar(aura: DaemonApi, name: string): Promise<string | null> {
  const r = await aura.process.run("printenv", [name], { timeoutMs: 10_000 });
  // printenv exits 1 when the variable is not set.
  if (r.code !== 0) return null;
  return r.stdout.replace(/\r?\n$/, "");
}

/** Reads and checks both variables. */
export async function readConfig(aura: DaemonApi): Promise<ConfigResult> {
  try {
    const [client, tenant] = await Promise.all([readVar(aura, CLIENT_ID_VAR), readVar(aura, TENANT_ID_VAR)]);
    return checkConfig(client, tenant);
  } catch (e) {
    return { ok: false, error: `Teams could not read its configuration from Aura's environment (printenv: ${(e as Error).message}).` };
  }
}
