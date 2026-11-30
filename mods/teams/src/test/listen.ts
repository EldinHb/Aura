/// <reference types="node" />
// Starting a real redirect listener (python3 or PowerShell) in tests on a port that is free. A
// random port can be taken, or on Windows sit in a range WinNAT or Hyper-V reserved; the listener
// then exits at once with port_in_use. Like production (startListener), the test tries another.
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** A port the OS just handed out on 127.0.0.1 (released again: a listener can take it next). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

export interface Run<T extends { out: string }> {
  dir: string;
  exit: Promise<T>;
}

export interface Listening<T extends { out: string }> extends Run<T> {
  port: number;
}

function portInUse(out: string): boolean {
  try {
    return JSON.parse(out.trim())?.error === "port_in_use";
  } catch {
    return false;
  }
}

/**
 * Runs `run(port)` until a listener holds its port: it wrote `<dir>/ready`, or it exited for a
 * reason other than port_in_use (then the caller sees that exit). Tries up to `attempts` ports.
 */
export async function listenOnFreePort<T extends { out: string }>(run: (port: number) => Run<T>, o: { attempts?: number; readyMs?: number } = {}): Promise<Listening<T>> {
  const attempts = o.attempts ?? 10;
  for (let i = 0; i < attempts; i++) {
    const port = await freePort();
    const r = run(port);
    let exited: T | null = null;
    void r.exit.then((x) => (exited = x));
    const end = Date.now() + (o.readyMs ?? 30_000);
    while (!exited && !existsSync(join(r.dir, "ready"))) {
      if (Date.now() > end) throw new Error(`the listener did not start on port ${port}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const result = exited as T | null;
    if (result && portInUse(result.out)) continue;
    return { port, ...r };
  }
  throw new Error(`no free port for the listener after ${attempts} tries`);
}
