/// <reference types="node" />
// The Windows scripts in a real PowerShell: Windows PowerShell 5.1 (`powershell`) on Windows, else
// PowerShell 7 (`pwsh`) when it is installed (macOS: `brew install powershell`; GitHub's Ubuntu
// runners have it). Skipped without one. DPAPI exists on Windows only: elsewhere the DPAPI scripts
// must fail cleanly, without the secret in their output.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { idleConnection, raw } from "../../test/net";
import { haveProgram } from "../../test/shells";
import { PROTECT_PS1, UNPROTECT_PS1 } from "./dpapi";
import { LISTENER_PS1 } from "./listener-ps";
import { powershellArgs } from "./powershell";
import { ENV_PS1 } from "./windows-env";

const onWindows = process.platform === "win32";
const BIN = onWindows ? "powershell" : "pwsh";
const available = haveProgram(BIN, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"]);

function ps(script: string, o: { env?: Record<string, string>; stdin?: string } = {}) {
  const child = spawn(BIN, powershellArgs(script), { env: { ...process.env, ...o.env } });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  if (o.stdin !== undefined) child.stdin.end(o.stdin);
  else child.stdin.end();
  return new Promise<{ code: number | null; out: string; err: string }>((r) => child.on("exit", (code) => r({ code, out, err })));
}

function get(port: number, path: string, host = "127.0.0.1"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function until(fn: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const port = () => 49152 + Math.floor(Math.random() * 16000);

describe.skipIf(!available)(`the Windows scripts in ${BIN}`, () => {
  it("parse without errors", async () => {
    const parse = `$src = [Console]::In.ReadToEnd(); $t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$t, [ref]$e); [Console]::Out.Write($e.Count)`;
    for (const s of [ENV_PS1, LISTENER_PS1, PROTECT_PS1, UNPROTECT_PS1]) {
      expect((await ps(parse, { stdin: s })).out).toBe("0");
    }
  }, 60_000);

  it("the env script reads aurad's environment as JSON, null for what is missing", async () => {
    const r = await ps(ENV_PS1, { env: { AURA_TEAMS_CLIENT_ID: "00000000-0000-0000-0000-000000000001", AURA_TEAMS_TENANT_ID: "" } });
    expect(r.code).toBe(0);
    const o = JSON.parse(r.out);
    expect(o.AURA_TEAMS_CLIENT_ID).toEqual({ value: "00000000-0000-0000-0000-000000000001", source: "process" });
    // Not set in this process; on a Windows test machine it could be set for the user.
    if (!onWindows) expect(o.AURA_TEAMS_TENANT_ID).toEqual({ value: null, source: null });
  }, 30_000);

  describe("the listener", () => {
    function run(p: number, state: string, wait = 30) {
      const dir = join(mkdtempSync(join(tmpdir(), "teams-ps-")), "flow");
      const exit = ps(LISTENER_PS1, { env: { AURA_TEAMS_PORT: String(p), AURA_TEAMS_STATE: state, AURA_TEAMS_DIR: dir, AURA_TEAMS_WAIT: String(wait) } });
      return { dir, exit };
    }

    it("answers only the sign-in with the right state, keeps listening after junk, then prints the query", async () => {
      const p = port();
      const { dir, exit } = run(p, "goodstate");
      await until(() => existsSync(join(dir, "ready")));
      expect((await get(p, "/favicon.ico")).status).toBe(404);
      expect((await get(p, "/?code=x&state=bad")).status).toBe(400);
      expect(await raw(p, "GET //[ HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1\.1 4\d\d /);
      expect(await raw(p, "\x00\xff garbage\r\n\r\n")).toMatch(/^HTTP\/1\.1 4\d\d /);
      const ok = await get(p, "/?code=the-code%2B1&state=goodstate&session_state=s");
      expect(ok.status).toBe(200);
      expect(ok.body).toContain("Back to Aura to finish signing in \u2014 you can close this tab.");
    expect(ok.body).not.toContain("Signed in");
      const r = await exit;
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out)).toEqual({ ok: true, query: { code: "the-code+1", state: "goodstate" } });
      expect(existsSync(join(dir, "ready"))).toBe(false);
    }, 60_000);

    it("escapes Entra's error description and keeps its non-ASCII text", async () => {
      const p = port();
      const { dir, exit } = run(p, "s");
      await until(() => existsSync(join(dir, "ready")));
      const r = await get(p, "/?error=access_denied&error_description=%3Cscript%3Ex%C3%A9%3C%2Fscript%3E&state=s");
      expect(r.body).toContain("&lt;script&gt;");
      expect(r.body).not.toContain("<script>");
      expect(JSON.parse((await exit).out).query).toEqual({ state: "s", error: "access_denied", error_description: "<script>xé</script>" });
    }, 60_000);

    it("is not held up by an idle connection", async () => {
      const p = port();
      const { dir, exit } = run(p, "s");
      await until(() => existsSync(join(dir, "ready")));
      const idle = await idleConnection(p);
      expect((await get(p, "/?code=c&state=s")).status).toBe(200);
      idle.destroy();
      expect(JSON.parse((await exit).out).ok).toBe(true);
    }, 60_000);

    it("says port_in_use (exit 3) when the port is taken, and stops on a cancel file", async () => {
      const p = port();
      const first = run(p, "s");
      await until(() => existsSync(join(first.dir, "ready")));
      const second = await run(p, "s").exit;
      expect(second.code).toBe(3);
      expect(JSON.parse(second.out)).toEqual({ error: "port_in_use" });
      writeFileSync(join(first.dir, "cancel"), "1");
      expect(JSON.parse((await first.exit).out)).toEqual({ error: "cancelled" });
    }, 60_000);

    it("times out", async () => {
      const r = await run(port(), "s", 0.5).exit;
      expect(JSON.parse(r.out)).toEqual({ error: "timeout" });
    }, 60_000);
  });

  it.skipIf(!onWindows)("DPAPI round-trips a token through stdin and stdout", async () => {
    const token = `0.A${"x".repeat(3000)}-secret_token`;
    const p = await ps(PROTECT_PS1, { stdin: token });
    expect(p.code).toBe(0);
    expect(p.out).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(p.out).not.toContain("secret_token");
    const u = await ps(UNPROTECT_PS1, { stdin: p.out });
    expect(u.out).toBe(token);
  }, 60_000);

  it.skipIf(onWindows)("DPAPI fails cleanly where it does not exist, without the token in any output", async () => {
    const r = await ps(PROTECT_PS1, { stdin: "tok-SECRET-123" });
    expect(r.code).not.toBe(0);
    expect(r.out).toBe("");
    expect(r.err).not.toContain("tok-SECRET-123");
  }, 30_000);
});
