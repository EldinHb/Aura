// The local redirect listener for the OAuth sign-in. The daemon half (QuickJS) cannot open a
// port, so a small python3 program does, run with `aura.process.run("python3", ["-I", "-S",
// "-c", LISTENER_PY], { stdin })`: the constant script travels in the arguments (`aura-mod build`
// ships only daemon.js, ui.js and ui.css), its inputs (port, state, folder, wait) as one JSON line
// on stdin, so no process listing shows the state; `-I` keeps the user's PYTHON* variables,
// site-packages and the current folder out of it, `-S` skips `site` for a faster start.
//
// process.run resolves only when the program exits, so it talks back through files in a folder
// of the mod's data dir (aura.fs can read and write there):
//   <dir>/ready    written once both sockets listen (holds the port): the daemon half waits for
//                  it before it hands out the authorize URL
//   <dir>/cancel   written by the daemon half to stop it (a new sign-in, a pasted URL, sign-out)
// and its stdout, one JSON object at exit:
//   {"ok": true, "query": {"code", "state", "error", "error_description"}}   the browser came back
//   {"error": "port_in_use" | "bind_failed" | "timeout" | "cancelled", "detail"?: "…"}
// The authorization code goes only to stdout (a pipe to aurad); never to a file. Every way a run
// ends removes its folder; a cancel after the helper exited writes nothing; folders left by a
// daemon that stopped mid-sign-in are swept at start-up (sweepAuthFolders).
//
// It answers only GET /?…&state=<the expected state> with code or error in the query. Other
// requests (a favicon, a stray tab) get a 404 and it keeps waiting; a wrong state gets a page
// saying so. Connections are read without blocking each other, so a browser's idle
// pre-connection cannot hold up the real request.
import type { DaemonApi } from "@aura/mod-sdk/daemon";
import { randomPort, type RandomUuid, type RedirectQuery } from "./pkce";

export const LISTENER_PY = String.raw`
import errno, json, os, select, socket, sys, time
from html import escape
from urllib.parse import urlsplit, parse_qs

# Its inputs come as one JSON line on stdin, never on the command line (which ps shows).
params = json.loads(sys.stdin.readline())
port = int(params["port"])
state = str(params["state"])
folder = str(params["dir"])
deadline = time.time() + float(params["wait"])

def finish(obj, code=0):
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()
    try:
        os.remove(os.path.join(folder, "ready"))
    except OSError:
        pass
    sys.exit(code)

listeners = []
for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
    try:
        s = socket.socket(family, socket.SOCK_STREAM)
    except OSError:
        continue
    try:
        if family == socket.AF_INET6:
            s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        s.bind((host, port))
        s.listen(16)
        s.setblocking(False)
        listeners.append(s)
    except OSError as e:
        s.close()
        if e.errno == errno.EADDRINUSE:
            for x in listeners:
                x.close()
            finish({"error": "port_in_use"}, 3)
        if family == socket.AF_INET:
            finish({"error": "bind_failed", "detail": str(e)}, 4)
        # No IPv6 loopback on this machine: IPv4 alone will do.

os.makedirs(folder, exist_ok=True)
with open(os.path.join(folder, "ready"), "w") as f:
    f.write(str(port))

STYLE = "body{font:16px -apple-system,system-ui,sans-serif;margin:15vh auto;max-width:32em;padding:0 1em;color:#222}h1{font-size:1.3em}"

def page(title, text):
    return ("<!doctype html><meta charset=utf-8><title>%s</title><style>%s</style><h1>%s</h1><p>%s</p>"
            % (escape(title), STYLE, escape(title), escape(text))).encode("utf-8")

def respond(conn, status, body):
    head = ("HTTP/1.1 %s\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: %d\r\n"
            "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n" % (status, len(body)))
    try:
        conn.setblocking(True)
        conn.settimeout(2)
        conn.sendall(head.encode("ascii") + body)
    except OSError:
        pass

def handle(conn, data):
    line = data.split(b"\r\n", 1)[0].decode("latin-1")
    parts = line.split(" ")
    if len(parts) < 2 or parts[0] != "GET":
        respond(conn, "405 Method Not Allowed", page("Not here", "Aura's sign-in helper only answers the sign-in."))
        return None
    url = urlsplit(parts[1])
    query = {k: v[0] for k, v in parse_qs(url.query).items()}
    if url.path != "/" or not ("code" in query or "error" in query):
        respond(conn, "404 Not Found", page("Not here", "Aura's sign-in helper only answers the sign-in."))
        return None
    if query.get("state") != state:
        respond(conn, "400 Bad Request", page("This is not Aura's current sign-in",
                "Start the sign-in again in Aura's Teams section."))
        return None
    if "error" in query:
        respond(conn, "200 OK", page("Sign-in did not finish",
                query.get("error_description") or query["error"]))
    else:
        respond(conn, "200 OK", page("Back to Aura", "Back to Aura to finish signing in \u2014 you can close this tab."))
    keep = ("code", "state", "error", "error_description")
    return {k: query[k] for k in keep if k in query}

clients = {}
cancel = os.path.join(folder, "cancel")
while True:
    now = time.time()
    if now >= deadline:
        finish({"error": "timeout"})
    if os.path.exists(cancel):
        finish({"error": "cancelled"})
    readable, _, _ = select.select(listeners + list(clients), [], [], 0.25)
    for s in readable:
        if s in listeners:
            try:
                conn, _ = s.accept()
                conn.setblocking(False)
                clients[conn] = [b"", now]
            except OSError:
                pass
            continue
        entry = clients.get(s)
        try:
            chunk = s.recv(8192)
        except OSError:
            chunk = b""
        if not chunk:
            clients.pop(s, None)
            s.close()
            continue
        entry[0] += chunk
        if b"\r\n\r\n" in entry[0] or len(entry[0]) > 65536:
            clients.pop(s, None)
            try:
                result = handle(s, entry[0])
            except Exception:
                # A request it cannot parse (GET //[ HTTP/1.1, …): 400, and keep listening.
                result = None
                respond(s, "400 Bad Request", page("Bad request", "Aura's sign-in helper could not read that request."))
            s.close()
            if result is not None:
                finish({"ok": True, "query": result})
    for c, (buf, since) in list(clients.items()):
        if now - since > 60:
            clients.pop(c, None)
            c.close()
`;

export type ListenerResult =
  | { ok: true; query: RedirectQuery }
  | { ok: false; error: "port_in_use" | "bind_failed" | "timeout" | "cancelled" | "failed"; detail?: string };

export interface RunningListener {
  port: number;
  /** Resolves when the helper exits (never rejects). */
  done: Promise<ListenerResult>;
  /** Asks the helper to stop (it exits within a quarter second). */
  cancel(): Promise<void>;
}

/**
 * Removes every listener folder (`auth/` in the mod's data folder). At start-up no listener of
 * this daemon runs yet; what is there was left by one that stopped mid-sign-in.
 */
export async function sweepAuthFolders(aura: DaemonApi): Promise<void> {
  await aura.fs.remove("auth").catch((e) => console.warn("teams: could not remove old sign-in folders", (e as Error)?.message));
}

export class ListenerUnavailable extends Error {
  code = "unavailable";
}

export function parseListenerOutput(stdout: string): ListenerResult {
  try {
    const o = JSON.parse(stdout.trim());
    if (o?.ok === true && o.query && typeof o.query === "object") return { ok: true, query: o.query };
    if (typeof o?.error === "string") return { ok: false, error: o.error, detail: o.detail };
  } catch {
    // fall through
  }
  return { ok: false, error: "failed", detail: "the sign-in helper gave no answer" };
}

/**
 * A program that can be the redirect listener: how to run it for a port, state, folder and wait.
 * All follow the same contract (ready/cancel files, one JSON object on stdout, exit 3 with
 * port_in_use when the port is taken).
 */
export interface HelperRunner {
  /** For messages: "python3", "PowerShell". */
  name: string;
  command(port: number, state: string, dir: string, waitSeconds: number): { bin: string; args: string[]; env?: Record<string, string>; stdin?: string };
  /** How long to wait for `ready` before giving up on a start (default 10 s). */
  readyTimeoutMs?: number;
}

/** python3 with the (constant) script as an argument and its inputs on stdin. */
export const PYTHON_LISTENER: HelperRunner = {
  name: "python3",
  command: (port, state, dir, waitSeconds) => ({
    bin: "python3",
    args: ["-I", "-S", "-c", LISTENER_PY],
    stdin: `${JSON.stringify({ port, state, dir, wait: waitSeconds })}\n`,
  }),
};

export interface ListenerOptions {
  /** How long the helper waits for the browser, in seconds. */
  waitSeconds?: number;
  /** How long to wait for `ready` before giving up on a start (overrides the runner's). */
  readyTimeoutMs?: number;
  attempts?: number;
  uuid?: RandomUuid;
  sleep?: (ms: number) => Promise<void>;
  /** The programs to try, in order (default: python3). */
  runners?: HelperRunner[];
  /** Path separator of `aura.mod.dataDir` ("\\" on Windows). */
  separator?: string;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Starts the helper on a random free port, retrying other ports when one is taken, with the first
 * runner that can listen (one that cannot start, or exits early, gives way to the next). Resolves
 * once it listens. Throws ListenerUnavailable when none can.
 */
export async function startListener(aura: DaemonApi, state: string, o: ListenerOptions = {}): Promise<RunningListener> {
  const problems: string[] = [];
  for (const runner of o.runners ?? [PYTHON_LISTENER]) {
    const r = await tryRunner(aura, runner, state, o);
    if ("port" in r) return r;
    problems.push(`${runner.name}: ${r.problem}`);
  }
  throw new ListenerUnavailable(`the sign-in helper could not listen for the browser (${problems.join("; ")})`);
}

async function tryRunner(aura: DaemonApi, runner: HelperRunner, state: string, o: ListenerOptions): Promise<RunningListener | { problem: string }> {
  const waitSeconds = o.waitSeconds ?? 300;
  const sleep = o.sleep ?? defaultSleep;
  const uuid = o.uuid ?? (() => crypto.randomUUID());
  const sep = o.separator ?? "/";
  let lastDetail = "";
  for (let attempt = 0; attempt < (o.attempts ?? 5); attempt++) {
    const port = randomPort(uuid);
    const nonce = uuid().replace(/-/g, "");
    const rel = `auth/${nonce}`;
    const abs = `${aura.mod.dataDir.replace(/[\\/]+$/, "")}${sep}auth${sep}${nonce}`;
    let finished = false;
    const cleanup = () => aura.fs.remove(rel).catch(() => {});
    const cmd = runner.command(port, state, abs, waitSeconds);
    const done: Promise<ListenerResult> = aura.process
      .run(cmd.bin, cmd.args, { env: cmd.env, stdin: cmd.stdin, timeoutMs: (waitSeconds + 60) * 1000 })
      .then(
        (r) => parseListenerOutput(r.stdout),
        // Only the start of the message: some errors quote the command line, which holds the whole script.
        (e: any): ListenerResult => ({ ok: false, error: "failed", detail: `${e?.code ?? "error"}: ${String(e?.message ?? e).slice(0, 120)}` }),
      )
      .then(async (r) => {
        finished = true;
        await cleanup();
        return r;
      });
    let exited: ListenerResult | null = null;
    void done.then((r) => (exited = r));
    const until = Date.now() + (o.readyTimeoutMs ?? runner.readyTimeoutMs ?? 10_000);
    let ready = false;
    while (!exited && Date.now() < until) {
      if (await aura.fs.exists(`${rel}/ready`).catch(() => false)) {
        ready = true;
        break;
      }
      await sleep(40);
    }
    // Give a just-finished run the chance to report before reading `exited`.
    await Promise.resolve();
    const result = exited as ListenerResult | null;
    if (result && !result.ok && result.error === "port_in_use") continue;
    if (result) {
      lastDetail = result.ok ? "it exited early" : `${result.error}${result.detail ? `: ${result.detail}` : ""}`;
      break;
    }
    // A helper that already exited needs no cancel file (writing one would leave its folder
    // behind); one that exits while it is written has its folder removed again.
    const cancel = async () => {
      if (finished) return;
      await aura.fs.writeText(`${rel}/cancel`, "1").catch(() => {});
      if (finished) await cleanup();
    };
    if (!ready) {
      // Not listening within the time: stop it and say so.
      await cancel();
      lastDetail = "it did not start in time";
      break;
    }
    return { port, done, cancel };
  }
  return { problem: lastDetail || "every port it tried was taken" };
}
