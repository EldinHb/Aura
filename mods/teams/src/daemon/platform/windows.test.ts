// Windows support with PowerShell faked: configuration, the DPAPI store, the listener fallback,
// and the whole sign-in on a "windows" host. (pwsh.test.ts runs the real scripts.)
import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import type { SignInStart, TeamsStatus } from "../../shared/types";
import { CLIENT_ID, decodePowerShell, fakePowerShell, TENANT_ID } from "../../test/fixtures";
import { setup, until } from "../../test/setup";
import { startListener } from "../listener";
import { blobPath, DpapiStore, PROTECT_PS1, UNPROTECT_PS1 } from "./dpapi";
import { platformFor, UNSUPPORTED } from "./index";
import { LISTENER_PS1, powershellListener } from "./listener-ps";
import { encodeCommand, powershellArgs } from "./powershell";
import { ENV_PS1, readConfigWindows } from "./windows-env";

const ENV = { AURA_TEAMS_CLIENT_ID: CLIENT_ID, AURA_TEAMS_TENANT_ID: TENANT_ID };
const ALL = { ENV_PS1, LISTENER_PS1, PROTECT_PS1, UNPROTECT_PS1 };

function windowsHost() {
  const host = createTestHost({ id: "teams", dataDir: "C:\\Users\\ada\\.aura\\mod-data\\teams" });
  (host.api.mod as { platform: string }).platform = "windows";
  return host;
}

describe("PowerShell scripts", () => {
  it("go in as -EncodedCommand (UTF-16LE base64), without a profile or prompts", () => {
    const args = powershellArgs("Write-Output 'é'");
    expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(args[4], "base64").toString("utf16le")).toBe("Write-Output 'é'");
    for (const s of Object.values(ALL)) expect(Buffer.from(encodeCommand(s), "base64").toString("utf16le")).toBe(s);
  });

  it("fit on a Windows command line", () => {
    // CreateProcess allows 32767 characters for the whole command line.
    for (const [name, s] of Object.entries(ALL)) expect(encodeCommand(s).length, name).toBeLessThan(30_000);
  });

  it("are constants: the listener's inputs travel in its environment only", () => {
    const run = powershellListener();
    const a = run.command(50001, "state-a", "C:\\x\\auth\\1", 300);
    const b = run.command(60002, "state-b", "C:\\y\\auth\\2", 60);
    expect(a.args).toEqual(b.args);
    expect(a.env).toEqual({ AURA_TEAMS_PORT: "50001", AURA_TEAMS_STATE: "state-a", AURA_TEAMS_DIR: "C:\\x\\auth\\1", AURA_TEAMS_WAIT: "300" });
    expect(decodePowerShell(a.args)).toBe(LISTENER_PS1);
  });

  it("use Windows PowerShell 5.1 syntax only, and no backticks", () => {
    for (const [name, s] of Object.entries(ALL)) {
      const code = s.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""').replace(/#.*$/gm, "");
      expect(code, name).not.toMatch(/\?\?|\?\.|&&|\|\|/);
      expect(s, name).not.toContain("`");
      expect(s, name).not.toContain("${");
    }
  });
});

describe("configuration on Windows", () => {
  it("reads both variables with PowerShell, falling back to the stored user and machine values", async () => {
    const host = windowsHost();
    const ps = fakePowerShell(host, { env: ENV, scopes: { AURA_TEAMS_TENANT_ID: "user" } });
    expect(await readConfigWindows(host.api)).toEqual({ ok: true, config: { clientId: CLIENT_ID, tenantId: TENANT_ID } });
    expect(ps.calls.map((c) => c.script)).toEqual([ENV_PS1]);
    expect(ENV_PS1).toMatch(/'Process', 'User', 'Machine'/);
  });

  it("names a missing variable", async () => {
    const host = windowsHost();
    fakePowerShell(host, { env: { AURA_TEAMS_CLIENT_ID: CLIENT_ID } });
    expect(await readConfigWindows(host.api)).toEqual({ ok: false, error: expect.stringContaining("AURA_TEAMS_TENANT_ID is not set") });
  });

  it("reports PowerShell that does not run", async () => {
    const host = windowsHost();
    expect(await readConfigWindows(host.api)).toEqual({ ok: false, error: expect.stringContaining("could not read its configuration") });
  });

  it("picks the platform from aura.mod.platform", () => {
    expect((platformFor(windowsHost().api) as { id: string }).id).toBe("windows");
    const mac = createTestHost({ id: "teams" });
    (mac.api.mod as { platform: string }).platform = "macos";
    expect((platformFor(mac.api) as { id: string }).id).toBe("macos");
    expect(platformFor(createTestHost({ id: "teams" }).api)).toEqual({ unsupported: UNSUPPORTED });
  });
});

describe("DPAPI store", () => {
  const ACCOUNT = `${TENANT_ID}/${CLIENT_ID}`;

  it("protects the token on stdin, keeps only the blob in the data folder, and reads it back", async () => {
    const host = windowsHost();
    const ps = fakePowerShell(host);
    const store = new DpapiStore(host.api, ACCOUNT);
    expect(await store.load()).toBeNull();
    await store.save("refresh-SECRET");
    const path = blobPath(ACCOUNT);
    expect(path).toBe(`secrets/${TENANT_ID}_${CLIENT_ID}.dpapi`);
    expect(host.files.get(path)).toBe(btoa("TERCES-hserfer"));
    expect(await store.load()).toBe("refresh-SECRET");
    // The token went in on stdin only: never in arguments, environment or a file.
    expect(ps.calls.find((c) => c.script === PROTECT_PS1)?.stdin).toBe("refresh-SECRET");
    expect(JSON.stringify(ps.calls.map((c) => [c.args, c.env]))).not.toContain("SECRET");
    expect(JSON.stringify([...host.files.entries()])).not.toContain("SECRET");
  });

  it("clears the blob and checks it is gone", async () => {
    const host = windowsHost();
    fakePowerShell(host);
    const store = new DpapiStore(host.api, ACCOUNT);
    await store.save("tok");
    await store.clear();
    expect(host.files.size).toBe(0);
    expect(await store.load()).toBeNull();
    // A file that stays: an error, not a silent success.
    host.api.fs.remove = async () => {};
    await store.save("tok");
    await expect(store.clear()).rejects.toThrow(/still there after deleting it/);
  });

  it("says when the blob cannot be unlocked, without PowerShell's output", async () => {
    const host = windowsHost();
    fakePowerShell(host, { failUnprotect: true });
    host.files.set(blobPath(ACCOUNT), btoa("x"));
    const err = await new DpapiStore(host.api, ACCOUNT).load().then(() => null, (e: Error) => e);
    expect(err?.message).toBe("the saved sign-in could not be unlocked with Windows data protection (PowerShell exited 1)");
  });
});

describe("the listener on Windows", () => {
  it("falls back to PowerShell when python3 is the Store placeholder, with a Windows path", async () => {
    const host = windowsHost();
    host.process.route((bin) => (bin === "python3" ? { code: 9009, stderr: "Python was not found; run without arguments to install from the Microsoft Store" } : undefined));
    const ps = fakePowerShell(host);
    const l = await startListener(host.api, "st", { runners: (platformFor(host.api) as any).listeners(), separator: "\\" });
    expect(host.record.processes.map((p) => p.bin)).toEqual(["python3", "powershell"]);
    expect(ps.listeners[0].port).toBe(l.port);
    const env = ps.calls[0].env!;
    expect(String(env.AURA_TEAMS_DIR)).toMatch(/^C:\\Users\\ada\\\.aura\\mod-data\\teams\\auth\\[0-9a-f]{32}$/);
    await l.cancel();
    expect(await l.done).toEqual({ ok: false, error: "cancelled" });
  });

  it("tries another port when PowerShell finds one taken or reserved", async () => {
    const host = windowsHost();
    const ids = ["00000000-0000-4000-8000-000000000000", "aaaaaaaa-0000-4000-8000-000000000000"];
    let i = 0;
    const uuid = () => ids[Math.floor(i++ / 2) % 2];
    fakePowerShell(host, { busyPorts: [49152] });
    const l = await startListener(host.api, "st", { runners: [powershellListener()], separator: "\\", uuid });
    expect(l.port).not.toBe(49152);
    await l.cancel();
  });
});

describe("Teams on Windows", () => {
  it("signs in through the PowerShell listener and keeps the token with DPAPI", async () => {
    const t = await setup({ platform: "windows", python: false, env: {} });
    // setup() routes printenv for macOS; Windows reads through PowerShell.
    const ps = fakePowerShell(t.host, { env: ENV });
    // The config is read again on sign-in, now that PowerShell answers.
    expect((await t.status()).state).toBe("unconfigured");
    const start = await t.host.call<SignInStart>("signIn");
    expect(start.listening).toBe(true);
    expect(start.redirectUri).toBe(`http://localhost:${ps.listeners[0].port}`);
    ps.browser({ code: "the-code", state: new URL(start.authUrl).searchParams.get("state")! });
    await until(() => t.events("auth").length > 0);
    expect(await t.status()).toMatchObject({ state: "signedIn" } satisfies Partial<TeamsStatus>);
    // setup() puts a MemoryStore in place of the platform's store; DpapiStore is covered above.
    expect(t.store.value).toBe("refresh-1");
  });
});
