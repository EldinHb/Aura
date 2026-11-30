/// <reference types="node" />
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { freePort, listenOnFreePort } from "./listen";

describe("listenOnFreePort", () => {
  it("tries another port when the listener reports port_in_use (a taken or reserved port)", async () => {
    const tried: number[] = [];
    const l = await listenOnFreePort((port) => {
      tried.push(port);
      const dir = join(mkdtempSync(join(tmpdir(), "teams-listen-")), "flow");
      if (tried.length === 1) return { dir, exit: Promise.resolve({ out: '{"error": "port_in_use"}' }) };
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ready"), String(port));
      return { dir, exit: new Promise<{ out: string }>(() => {}) };
    });
    expect(tried).toHaveLength(2);
    expect(l.port).toBe(tried[1]);
  });

  it("hands back a listener that exited for another reason, for the test to check", async () => {
    const l = await listenOnFreePort(() => ({ dir: join(tmpdir(), "teams-listen-none"), exit: Promise.resolve({ out: '{"error": "timeout"}' }) }));
    expect((await l.exit).out).toContain("timeout");
  });

  it("gives up after the given number of ports", async () => {
    await expect(listenOnFreePort(() => ({ dir: join(tmpdir(), "teams-listen-none"), exit: Promise.resolve({ out: '{"error":"port_in_use"}' }) }), { attempts: 3 })).rejects.toThrow(/after 3 tries/);
  });

  it("gets ports the OS reports free", async () => {
    const p = await freePort();
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(65536);
  });
});
