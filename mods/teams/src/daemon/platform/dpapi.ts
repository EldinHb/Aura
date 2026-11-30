// The refresh token on Windows: protected with DPAPI for the current user
// (System.Security.Cryptography.ProtectedData, scope CurrentUser, fixed entropy), the protected
// blob kept as a file in the mod's data folder (`secrets/<account>.dpapi`). Windows PowerShell
// does the (un)protecting: the token goes in on stdin and comes out on stdout, never on a command
// line or in a file in clear. Only the user's own Windows account on this machine can unprotect
// the blob.
//
// Why not Credential Manager: CredWrite/CredRead need C# compiled with Add-Type (slow, writes
// temporary files, blocked where only signed code may run), and the WinRT PasswordVault limits
// a secret's size; DPAPI is what both use underneath.
import type { DaemonApi } from "@aura/mod-sdk/daemon";
import { KeychainError, type SecretStore } from "../keychain";
import { runPowerShell, type PowerShellOptions } from "./powershell";

/** stdin: the secret. stdout: base64 of the protected blob. */
export const PROTECT_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$secret = [Console]::In.ReadToEnd()
$entropy = [Text.Encoding]::UTF8.GetBytes('aura-teams/v1')
$blob = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($secret), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($blob))
[Console]::Out.Flush()
`;

/** stdin: base64 of the protected blob. stdout: the secret. */
export const UNPROTECT_PS1 = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$entropy = [Text.Encoding]::UTF8.GetBytes('aura-teams/v1')
$secret = [Security.Cryptography.ProtectedData]::Unprotect($blob, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($secret))
[Console]::Out.Flush()
`;

/** `secrets/<account>.dpapi`, the account made safe for a file name. */
export function blobPath(account: string): string {
  return `secrets/${account.replace(/[^A-Za-z0-9-]/g, "_")}.dpapi`;
}

export class DpapiStore implements SecretStore {
  private path: string;

  constructor(
    private aura: DaemonApi,
    account: string,
    private ps: Pick<PowerShellOptions, "bin"> = {},
  ) {
    this.path = blobPath(account);
  }

  async load(): Promise<string | null> {
    if (!(await this.aura.fs.exists(this.path))) return null;
    const blob = (await this.aura.fs.readText(this.path)).trim();
    if (!blob) return null;
    // stderr is not looked at: only an exit status and the secret on stdout.
    const r = await runPowerShell(this.aura, UNPROTECT_PS1, { ...this.ps, stdin: blob, timeoutMs: 60_000 });
    if (r.code !== 0) throw new KeychainError(`the saved sign-in could not be unlocked with Windows data protection (PowerShell exited ${r.code})`);
    return r.stdout;
  }

  async save(token: string): Promise<void> {
    const r = await runPowerShell(this.aura, PROTECT_PS1, { ...this.ps, stdin: token, timeoutMs: 60_000 });
    const blob = r.stdout.trim();
    if (r.code !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(blob)) {
      throw new KeychainError(`the sign-in could not be protected with Windows data protection (PowerShell exited ${r.code})`);
    }
    // Write next to it, then move into place: a crash never leaves half a blob.
    const tmp = `${this.path}.tmp`;
    await this.aura.fs.writeText(tmp, blob);
    await this.aura.fs.rename(tmp, this.path);
    if ((await this.load()) !== token) throw new KeychainError("the sign-in could not be saved with Windows data protection");
  }

  /** Deletes the blob (and a leftover temporary one), then checks both are gone. */
  async clear(): Promise<void> {
    const tmp = `${this.path}.tmp`;
    await this.aura.fs.remove(this.path);
    await this.aura.fs.remove(tmp);
    if ((await this.aura.fs.exists(this.path)) || (await this.aura.fs.exists(tmp))) {
      throw new KeychainError("the saved sign-in file is still there after deleting it");
    }
  }
}
