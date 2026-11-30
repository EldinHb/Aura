// AURA_TEAMS_CLIENT_ID / AURA_TEAMS_TENANT_ID on Windows, where there is no printenv.
//
// Read with Windows PowerShell: first aurad's own environment (the child inherits it), then the
// user's (HKCU\Environment) and the machine's (HKLM) stored variables. `setx` writes the stored
// ones, which a running aurad never sees, so without the fallback a user who ran `setx` would have
// to restart the daemon before anything works. The names are constants in the script.
import type { DaemonApi } from "@aura/mod-sdk/daemon";
import { checkConfig, CLIENT_ID_VAR, TENANT_ID_VAR, type ConfigResult } from "../env";
import { PS_JSON_STRING, runPowerShell, type PowerShellOptions } from "./powershell";

export const ENV_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
${PS_JSON_STRING}
$parts = @()
foreach ($n in @('AURA_TEAMS_CLIENT_ID', 'AURA_TEAMS_TENANT_ID')) {
  $v = $null
  $src = $null
  foreach ($scope in @('Process', 'User', 'Machine')) {
    try { $v = [Environment]::GetEnvironmentVariable($n, $scope) } catch { $v = $null }
    if ($v) { $src = $scope.ToLower(); break }
  }
  $parts += ((J $n) + ':{"value":' + (J $v) + ',"source":' + (J $src) + '}')
}
Out-Text ('{' + ($parts -join ',') + '}')
`;

export type EnvSource = "process" | "user" | "machine";

export interface WindowsEnv {
  [name: string]: { value: string | null; source: EnvSource | null };
}

export function parseWindowsEnv(stdout: string): WindowsEnv {
  const o = JSON.parse(stdout.trim());
  const out: WindowsEnv = {};
  for (const name of [CLIENT_ID_VAR, TENANT_ID_VAR]) {
    const e = o?.[name];
    out[name] = { value: typeof e?.value === "string" ? e.value : null, source: e?.source ?? null };
  }
  return out;
}

/** Reads and checks both variables. */
export async function readConfigWindows(aura: DaemonApi, o: Pick<PowerShellOptions, "bin"> = {}): Promise<ConfigResult> {
  try {
    const r = await runPowerShell(aura, ENV_PS1, { bin: o.bin, timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`exit ${r.code}`);
    const env = parseWindowsEnv(r.stdout);
    const stored = Object.entries(env).filter(([, e]) => e.source && e.source !== "process");
    if (stored.length) console.info(`teams: ${stored.map(([n, e]) => `${n} from the ${e.source} environment`).join(", ")} (aurad started before it was set)`);
    return checkConfig(env[CLIENT_ID_VAR].value, env[TENANT_ID_VAR].value);
  } catch (e) {
    return { ok: false, error: `Teams could not read its configuration from the environment (PowerShell: ${(e as Error).message}).` };
  }
}
