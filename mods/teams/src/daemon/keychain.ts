// The refresh token in the macOS login Keychain, through /usr/bin/security (permission
// `process: ["security"]`), service "aura-teams".
//
// The token never goes on a command line (where `ps` shows it): writes go through
// `security -i`, which reads its commands from stdin. That reader takes lines of up to about
// 4 KB, so a token is stored in chunks of CHUNK characters, one item each
// (`<account>#0`, `<account>#1`, …), behind a header item `<account>` holding
// "v1:<chunks>". Reads use `find-generic-password -w`, whose stdout is the secret alone.
// Nothing `security` prints is ever logged: its error output can echo the command.
import type { DaemonApi } from "@aura/mod-sdk/daemon";

export const SERVICE = "aura-teams";
export const CHUNK = 3000;
const MAX_CHUNKS = 16;
/** Characters that survive `security -i`'s quoted words unchanged. */
const SAFE = /^[A-Za-z0-9._~*!+/=-]*$/;

export class KeychainError extends Error {
  code = "keychain";
}

export interface SecretStore {
  load(): Promise<string | null>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

/** Stored form: the token itself when safe, else "b64:" + its base64. */
export function encodeSecret(token: string): string {
  if (SAFE.test(token)) return token;
  const bytes = new TextEncoder().encode(token);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `b64:${btoa(bin)}`;
}

export function decodeSecret(stored: string): string {
  if (!stored.startsWith("b64:")) return stored;
  const bin = atob(stored.slice(4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

export function chunks(s: string, size = CHUNK): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [""];
}

const q = (s: string) => {
  if (!SAFE.test(s.replace(/[#:]/g, ""))) throw new KeychainError("unexpected characters in a Keychain item");
  return `"${s}"`;
};

export class Keychain implements SecretStore {
  constructor(
    private aura: DaemonApi,
    /** One sign-in per app registration: `<tenantId>/<clientId>`. */
    private account: string,
  ) {}

  private async find(account: string): Promise<string | null> {
    const r = await this.aura.process.run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], { timeoutMs: 20_000 });
    if (r.code === 44) return null; // errSecItemNotFound
    if (r.code !== 0) throw new KeychainError(`the Keychain could not be read (security exited ${r.code})`);
    return r.stdout.replace(/\r?\n$/, "");
  }

  async load(): Promise<string | null> {
    const header = await this.find(this.account);
    if (header === null) return null;
    const m = /^v1:(\d+)$/.exec(header);
    if (!m) return null;
    const n = Number(m[1]);
    if (n < 1 || n > MAX_CHUNKS) return null;
    let stored = "";
    for (let i = 0; i < n; i++) {
      const part = await this.find(`${this.account}#${i}`);
      if (part === null) return null;
      stored += part;
    }
    return decodeSecret(stored);
  }

  private async script(lines: string[]): Promise<void> {
    // The exit status of `security -i` does not say whether every line worked; callers check.
    await this.aura.process.run("security", ["-i"], { stdin: `${lines.join("\n")}\n`, timeoutMs: 20_000 });
  }

  async save(token: string): Promise<void> {
    const parts = chunks(encodeSecret(token));
    if (parts.length > MAX_CHUNKS) throw new KeychainError("the sign-in is too large to keep in the Keychain");
    const lines = parts.map((p, i) => `add-generic-password -U -s ${q(SERVICE)} -a ${q(`${this.account}#${i}`)} -w ${q(p)}`);
    // Stale chunks of a longer earlier token (a missing item is a harmless error).
    for (let i = parts.length; i < MAX_CHUNKS; i++) lines.push(`delete-generic-password -s ${q(SERVICE)} -a ${q(`${this.account}#${i}`)}`);
    lines.push(`add-generic-password -U -s ${q(SERVICE)} -a ${q(this.account)} -w ${q(`v1:${parts.length}`)}`);
    await this.script(lines);
    if ((await this.load()) !== token) throw new KeychainError("the sign-in could not be saved in the Keychain");
  }

  /**
   * Deletes the header and every chunk item, one `security delete-generic-password` each (only
   * the service and account names are on its command line), accepting success or "not found"
   * (44) only; then checks that none is left. Throws when one could not be deleted. `security`'s
   * output is never put in the error.
   */
  async clear(): Promise<void> {
    const accounts = [this.account, ...Array.from({ length: MAX_CHUNKS }, (_, i) => `${this.account}#${i}`)];
    const failed: string[] = [];
    for (const account of accounts) {
      const r = await this.aura.process.run("security", ["delete-generic-password", "-s", SERVICE, "-a", account], { timeoutMs: 20_000 });
      if (r.code !== 0 && r.code !== 44) failed.push(`exit ${r.code}`);
    }
    if (failed.length) throw new KeychainError(`${failed.length} Keychain item(s) could not be deleted (security ${failed[0]})`);
    for (const account of accounts) {
      if ((await this.find(account)) !== null) throw new KeychainError("a Keychain item is still there after deleting it");
    }
  }
}
