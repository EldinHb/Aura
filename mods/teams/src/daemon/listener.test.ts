/// <reference types="node" />
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { LISTENER_PY, ListenerUnavailable, parseListenerOutput, startListener } from "./listener";
import { fakePython } from "../test/fixtures";
import { raw } from "../test/net";
import { haveProgram } from "../test/shells";

describe("startListener", () => {
  it("waits for the helper to listen, then hands back its port and its answer", async () => {
    const host = createTestHost({ id: "teams" });
    const py = fakePython(host);
    const l = await startListener(host.api, "st");
    expect(l.port).toBe(py.last().port);
    expect(py.last().state).toBe("st");
    const { args, stdin } = host.record.processes[0];
    // The state (and every other input) goes on stdin, never on the command line.
    expect(args).toEqual(["-I", "-S", "-c", LISTENER_PY]);
    const params = JSON.parse(stdin!);
    expect(params).toEqual({ port: l.port, state: "st", dir: expect.stringMatching(new RegExp(`^${host.api.mod.dataDir}/auth/[0-9a-f]{32}$`)), wait: 300 });
    py.browser({ code: "c", state: "st" });
    expect(await l.done).toEqual({ ok: true, query: { code: "c", state: "st" } });
    // Its folder goes with it, and a cancel after it exited writes nothing.
    await l.cancel();
    expect([...host.files.keys()].filter((k) => k.startsWith("auth/"))).toEqual([]);
  });

  it("tries another port when one is taken", async () => {
    const host = createTestHost({ id: "teams" });
    const uuids = ["00000000-0000-4000-8000-000000000000", "aaaaaaaa-0000-4000-8000-000000000000"];
    let i = 0;
    const uuid = () => uuids[Math.floor(i++ / 2) % 2];
    const py = fakePython(host, { busyPorts: [49152] });
    const l = await startListener(host.api, "st", { uuid });
    expect(host.record.processes.map((p) => JSON.parse(p.stdin!).port)).toEqual([49152, l.port]);
    expect(l.port).not.toBe(49152);
    await l.cancel();
    expect(await l.done).toEqual({ ok: false, error: "cancelled" });
    expect(py.runs).toHaveLength(1);
  });

  it("gives up with ListenerUnavailable when python3 is missing", async () => {
    const host = createTestHost({ id: "teams" });
    await expect(startListener(host.api, "st")).rejects.toBeInstanceOf(ListenerUnavailable);
  });

  it("reads the helper's output", () => {
    expect(parseListenerOutput('{"error": "timeout"}')).toEqual({ ok: false, error: "timeout" });
    expect(parseListenerOutput("")).toMatchObject({ ok: false, error: "failed" });
  });
});

const python = haveProgram("python3", ["--version"]);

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

async function until(fn: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.skipIf(!python)("the real python3 helper", () => {
  function run(port: number, state: string, wait = 20) {
    const dir = join(mkdtempSync(join(tmpdir(), "teams-listener-")), "flow");
    const child = spawn("python3", ["-I", "-S", "-c", LISTENER_PY]);
    child.stdin.end(`${JSON.stringify({ port, state, dir, wait })}\n`);
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    const exit = new Promise<{ code: number | null; out: string }>((r) => child.on("exit", (code) => r({ code, out })));
    return { dir, exit };
  }
  /** A port from the dynamic range; on a busy machine it may be taken, see `listening`. */
  const port = () => 49152 + Math.floor(Math.random() * 16000);
  /**
   * The helper on a random port, once it is listening (`ready`) or has ended for another reason
   * than the port; started again on another port when that one is taken (it says port_in_use).
   * A random port alone made these tests fail now and then on a busy machine.
   */
  async function listening(state: string, wait = 20, pick: () => number = port) {
    for (let i = 0; i < 5; i++) {
      const p = pick();
      const r = run(p, state, wait);
      const ended = { out: null as string | null };
      void r.exit.then((e) => (ended.out = e.out));
      await until(() => ended.out !== null || existsSync(join(r.dir, "ready")));
      if (ended.out === null || !ended.out.includes("port_in_use")) return { ...r, port: p };
    }
    throw new Error("every port tried was taken");
  }

  it("answers only the sign-in with the right state, then prints the query and exits", async () => {
    const { dir, exit, port: p } = await listening("goodstate");
    expect(readFileSync(join(dir, "ready"), "utf8")).toBe(String(p));
    expect((await get(p, "/favicon.ico")).status).toBe(404);
    expect((await get(p, "/?code=x&state=bad")).status).toBe(400);
    const ok = await get(p, "/?code=the-code&state=goodstate&session_state=s");
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("Back to Aura to finish signing in \u2014 you can close this tab.");
    expect(ok.body).not.toContain("Signed in");
    const { code, out } = await exit;
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({ ok: true, query: { code: "the-code", state: "goodstate" } });
    expect(existsSync(join(dir, "ready"))).toBe(false);
  });

  it("answers 400 to a request it cannot parse and keeps listening", async () => {
    const { exit, port: p } = await listening("s");
    expect(await raw(p, "GET //[ HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/^HTTP\/1\.1 400 /);
    expect(await raw(p, "\x00\xff garbage\r\n\r\n")).toMatch(/^HTTP\/1\.1 (400|405) /);
    expect((await get(p, "/?code=c&state=s")).status).toBe(200);
    expect(JSON.parse((await exit).out)).toEqual({ ok: true, query: { code: "c", state: "s" } });
  });

  it("escapes Entra's error description in its page", async () => {
    const { exit, port: p } = await listening("s");
    const r = await get(p, "/?error=access_denied&error_description=%3Cscript%3Ex%3C%2Fscript%3E&state=s");
    expect(r.body).toContain("&lt;script&gt;");
    expect(r.body).not.toContain("<script>");
    expect(JSON.parse((await exit).out).query.error).toBe("access_denied");
  });

  it("says port_in_use when the port is taken, and stops on a cancel file", async () => {
    const first = await listening("s");
    const second = await run(first.port, "s").exit;
    expect(second.code).toBe(3);
    expect(JSON.parse(second.out)).toEqual({ error: "port_in_use" });
    writeFileSync(join(first.dir, "cancel"), "1");
    expect(JSON.parse((await first.exit).out)).toEqual({ error: "cancelled" });
  });

  it("the tests' own start tries another port when one is taken", async () => {
    const taken = await listening("s");
    const tries = [taken.port, port()];
    const other = await listening("s", 20, () => tries.shift() ?? port());
    expect(other.port).not.toBe(taken.port);
    expect(existsSync(join(other.dir, "ready"))).toBe(true);
    for (const r of [taken, other]) writeFileSync(join(r.dir, "cancel"), "1");
    await Promise.all([taken.exit, other.exit]);
  });

  it("times out", async () => {
    const { exit } = await listening("s", 0.3);
    expect(JSON.parse((await exit).out)).toEqual({ error: "timeout" });
  });
});
