// Running Windows PowerShell scripts from the daemon half.
//
// Every Windows has Windows PowerShell 5.1 as `powershell.exe` (permission
// `process: ["powershell"]`; aurad finds `powershell.exe` on PATH). Scripts are constants and go
// in with `-EncodedCommand` (base64 of UTF-16LE): no quoting of a script on a command line, no
// script file, and no execution policy (that applies to script files only). Values never go
// into the script text: they travel in environment variables (names starting `AURA_TEAMS_`) or
// on stdin. Secrets only ever travel on stdin and stdout.
//
// Scripts stick to PowerShell 5.1 syntax (no `??`, `?.`, `&&`, `||`, ternaries) and write their
// results with [Console]::Out.Write, which bypasses PowerShell's host output (and so a
// transcript an administrator may have turned on); JSON they print is ASCII only.
import type { DaemonApi, ProcessResult } from "@aura/mod-sdk/daemon";

/** The program: Windows PowerShell. Tests on other systems pass `pwsh`. */
export const POWERSHELL = "powershell";

/** base64 of the script's UTF-16LE bytes, as `-EncodedCommand` wants it. */
export function encodeCommand(script: string): string {
  let bin = "";
  for (let i = 0; i < script.length; i++) {
    const c = script.charCodeAt(i);
    bin += String.fromCharCode(c & 0xff, c >> 8);
  }
  return btoa(bin);
}

export function powershellArgs(script: string): string[] {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodeCommand(script)];
}

export interface PowerShellOptions {
  bin?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}

export function runPowerShell(aura: DaemonApi, script: string, o: PowerShellOptions = {}): Promise<ProcessResult> {
  return aura.process.run(o.bin ?? POWERSHELL, powershellArgs(script), {
    env: o.env,
    stdin: o.stdin,
    // Windows PowerShell can take seconds to start on a cold machine.
    timeoutMs: o.timeoutMs ?? 60_000,
  });
}

/**
 * A PowerShell function `J` that writes a string as an ASCII-only JSON string literal, shared by
 * the scripts that print JSON.
 */
export const PS_JSON_STRING = String.raw`
function J($value) {
  if ($null -eq $value) { return 'null' }
  $s = [string]$value
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  foreach ($ch in $s.ToCharArray()) {
    $i = [int]$ch
    if ($ch -eq '"') { [void]$sb.Append('\"') }
    elseif ($ch -eq '\') { [void]$sb.Append('\\') }
    elseif ($i -lt 32 -or $i -gt 126) { [void]$sb.Append(('\u{0:x4}' -f $i)) }
    else { [void]$sb.Append($ch) }
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}
function Out-Text([string]$s) {
  [Console]::Out.Write($s)
  [Console]::Out.Flush()
}
`;
