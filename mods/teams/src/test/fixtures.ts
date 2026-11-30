// Test doubles for the teams mod's daemon half: obviously fake app ids, Microsoft's token
// endpoint and Graph on the test host's aura.http, the python3 listener and printenv on its
// aura.process, and an in-memory secret store in place of the Keychain.
import { createTestHost, type HttpRequest } from "@aura/mod-sdk/testing";
import type { GraphChat, GraphMessage } from "../daemon/chats";
import type { SecretStore } from "../daemon/keychain";

export const CLIENT_ID = "00000000-0000-0000-0000-000000000001";
export const TENANT_ID = "00000000-0000-0000-0000-000000000002";
export const ME = { id: "user-me", displayName: "Me Myself", mail: "me@example.test", userPrincipalName: "me@example.test" };
export const ANN = { id: "user-ann", displayName: "Ann Example" };
export const BOB = { id: "user-bob", displayName: "Bob Example" };

/** printenv answers from `env` (a missing key: exit 1, as printenv does). */
export function routeEnv(host: ReturnType<typeof createTestHost>, env: Record<string, string | undefined>) {
  host.process.route((bin, args) => {
    if (bin !== "printenv") return undefined;
    const v = env[args[0]];
    return v === undefined ? { code: 1, stdout: "" } : { code: 0, stdout: `${v}\n` };
  });
}

export class MemoryStore implements SecretStore {
  value: string | null = null;
  saves: string[] = [];
  clears = 0;
  failSave = false;
  failClear = false;
  /** When set, save() waits for it before writing. */
  holdSave: Promise<void> | null = null;
  /** What happened, in order: "save:<token>", "clear". */
  log: string[] = [];
  async load() {
    return this.value;
  }
  async save(token: string) {
    if (this.failSave) throw new Error("keychain locked");
    if (this.holdSave) await this.holdSave;
    this.saves.push(token);
    this.log.push(`save:${token}`);
    this.value = token;
  }
  async clear() {
    this.clears++;
    if (this.failClear) throw new Error("1 Keychain item(s) could not be deleted (security exit 1)");
    this.log.push("clear");
    this.value = null;
  }
}

/** A promise and the function that resolves it. */
export function gate<T = void>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

/** The python3 listener: says it is ready, then waits for `browser(query)` or a cancel file. */
export function fakePython(host: ReturnType<typeof createTestHost>, opts: { busyPorts?: number[]; holdReady?: Promise<void> } = {}) {
  const runs: Array<{ port: number; state: string; rel: string; resolve: (stdout: string) => void; finished: boolean }> = [];
  host.process.route((bin, _args, o) => {
    if (bin !== "python3") return undefined;
    // The listener's inputs come on stdin as one JSON line.
    const params = JSON.parse(o.stdin ?? "{}");
    const [port, state, abs] = [Number(params.port), String(params.state), String(params.dir)];
    const rel = abs.slice(host.api.mod.dataDir.length + 1);
    if (opts.busyPorts?.includes(port)) return { code: 3, stdout: JSON.stringify({ error: "port_in_use" }) };
    return new Promise((resolve) => {
      const run = {
        port,
        state,
        rel,
        finished: false,
        resolve: (stdout: string) => {
          if (run.finished) return;
          run.finished = true;
          clearInterval(watch);
          host.files.delete(`${rel}/ready`);
          resolve({ code: 0, stdout });
        },
      };
      const watch = setInterval(() => {
        if (host.files.has(`${rel}/cancel`)) run.resolve(JSON.stringify({ error: "cancelled" }));
      }, 2);
      runs.push(run);
      if (opts.holdReady) void opts.holdReady.then(() => run.finished || host.files.set(`${rel}/ready`, String(port)));
      else host.files.set(`${rel}/ready`, String(port));
    });
  });
  return {
    runs,
    last: () => runs[runs.length - 1],
    /** The browser comes back to the listener with this query. */
    browser(query: Record<string, string>) {
      runs[runs.length - 1].resolve(JSON.stringify({ ok: true, query }));
    },
  };
}

export function form(req: HttpRequest): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(req.body ?? ""));
}

export function chat(over: Partial<GraphChat> & { id: string }): GraphChat {
  return {
    topic: null,
    chatType: "oneOnOne",
    webUrl: `https://teams.example.test/${over.id}`,
    members: [
      { displayName: ME.displayName, userId: ME.id },
      { displayName: ANN.displayName, userId: ANN.id },
    ],
    lastMessagePreview: null,
    viewpoint: { isHidden: false, lastMessageReadDateTime: "2026-11-30T09:00:00Z" },
    ...over,
  };
}

export function preview(id: string, from: { id: string; displayName: string }, at: string, text = "hello") {
  return { id, createdDateTime: at, isDeleted: false, messageType: "message", body: { contentType: "text", content: text }, from: { user: from } };
}

export function message(id: string, from: { id: string; displayName: string } | null, at: string, html = "<p>hi</p>", over: Partial<GraphMessage> = {}): GraphMessage {
  return {
    id,
    messageType: "message",
    createdDateTime: at,
    lastEditedDateTime: null,
    deletedDateTime: null,
    importance: "normal",
    from: from ? { user: from } : null,
    body: { contentType: "html", content: html },
    attachments: [],
    mentions: [],
    ...over,
  };
}

export interface FakeMicrosoft {
  /** Token requests (form bodies). */
  tokenCalls: Array<Record<string, string>>;
  /** Graph requests. */
  graphCalls: HttpRequest[];
  chats: GraphChat[];
  messages: Record<string, GraphMessage[]>;
  /** Next answers of the token endpoint, consumed in order (a promise holds it); then a default success. */
  tokenAnswers: Array<{ status: number; body: unknown } | Promise<{ status: number; body: unknown }>>;
  /** Overrides Graph's answer for a request (return undefined to fall through). */
  graphOverride:
    | ((
        req: HttpRequest,
      ) =>
        | { status: number; body?: unknown; headers?: Record<string, string> }
        | undefined
        | Promise<{ status: number; body?: unknown; headers?: Record<string, string> } | undefined>)
    | null;
  issued: number;
}

/** Microsoft's token endpoint and the Graph calls the mod makes, on the host's aura.http. */
export function fakeMicrosoft(host: ReturnType<typeof createTestHost>): FakeMicrosoft {
  const ms: FakeMicrosoft = { tokenCalls: [], graphCalls: [], chats: [], messages: {}, tokenAnswers: [], graphOverride: null, issued: 0 };
  host.http.route(async (req) => {
    if (req.url === `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`) {
      ms.tokenCalls.push(form(req));
      const next = ms.tokenAnswers.shift();
      if (next) return await next;
      ms.issued++;
      return { status: 200, body: { token_type: "Bearer", access_token: `access-${ms.issued}`, expires_in: 3600, refresh_token: `refresh-${ms.issued}` } };
    }
    if (!req.url.startsWith("https://graph.microsoft.com/v1.0/")) return undefined;
    ms.graphCalls.push(req);
    const o = await ms.graphOverride?.(req);
    if (o) return o;
    const path = req.url.slice("https://graph.microsoft.com/v1.0".length);
    if (path.startsWith("/me?")) return { status: 200, body: ME };
    if (path.startsWith("/me/chats?")) return { status: 200, body: { value: ms.chats } };
    const list = /^\/me\/chats\/([^/]+)\/messages/.exec(path);
    if (list) return { status: 200, body: { value: [...(ms.messages[decodeURIComponent(list[1])] ?? [])].reverse() } };
    const send = /^\/chats\/([^/]+)\/messages$/.exec(path);
    if (send && req.method === "POST") {
      const body = JSON.parse(req.body ?? "{}");
      return { status: 201, body: message(`sent-${ms.graphCalls.length}`, ME, "2026-11-30T12:00:00Z", body.body.content) };
    }
    if (/^\/chats\/[^/]+\/markChat(Read|Unread)ForUser$/.test(path)) return { status: 204, body: undefined };
    return { status: 404, body: { error: { code: "NotFound", message: `no fake for ${path}` } } };
  });
  return ms;
}

/** Everything the mod emitted, stored, notified and put in the inbox, as one string. */
export function everythingVisible(host: ReturnType<typeof createTestHost>): string {
  return JSON.stringify({
    emitted: host.record.emitted,
    notifications: host.record.notifications,
    inbox: host.record.inbox,
    kv: [...host.kv.entries()],
    collections: [...host.collections.entries()].map(([k, m]) => [k, [...m.entries()]]),
    files: [...host.files.entries()],
  });
}

/** The script a `powershell -EncodedCommand <b64>` call runs. */
export function decodePowerShell(args: string[]): string {
  const i = args.indexOf("-EncodedCommand");
  if (i < 0) return "";
  const bytes = Uint8Array.from(atob(args[i + 1]), (c) => c.charCodeAt(0));
  return new TextDecoder("utf-16le").decode(bytes);
}

/**
 * Windows PowerShell on the test host: the env script answers from `env` (process scope unless
 * `scopes` says otherwise), the DPAPI scripts "protect" by reversing and base64, and the listener
 * says it is ready (from its AURA_TEAMS_DIR) and waits for `browser(query)` or a cancel file.
 */
export function fakePowerShell(
  host: ReturnType<typeof createTestHost>,
  o: { env?: Record<string, string | undefined>; scopes?: Record<string, "process" | "user" | "machine">; failUnprotect?: boolean; busyPorts?: number[] } = {},
) {
  const calls: Array<{ script: string; args: string[]; env?: Record<string, string | null>; stdin?: string }> = [];
  const listeners: Array<{ port: number; state: string; rel: string; resolve: (stdout: string) => void; finished: boolean }> = [];
  host.process.route(async (bin, args, opts) => {
    if (bin !== "powershell") return undefined;
    const script = decodePowerShell(args);
    calls.push({ script, args, env: opts.env, stdin: opts.stdin });
    if (script.includes("GetEnvironmentVariable")) {
      const part = (n: string) => {
        const v = o.env?.[n];
        return `"${n}":{"value":${v === undefined ? "null" : JSON.stringify(v)},"source":${v === undefined ? "null" : `"${o.scopes?.[n] ?? "process"}"`}}`;
      };
      return { code: 0, stdout: `{${part("AURA_TEAMS_CLIENT_ID")},${part("AURA_TEAMS_TENANT_ID")}}` };
    }
    if (script.includes("ProtectedData]::Protect(")) return { code: 0, stdout: btoa([...(opts.stdin ?? "")].reverse().join("")) };
    if (script.includes("ProtectedData]::Unprotect(")) {
      if (o.failUnprotect) return { code: 1, stderr: "CryptographicException: Key not valid for use in specified state." };
      return { code: 0, stdout: [...atob((opts.stdin ?? "").trim())].reverse().join("") };
    }
    if (script.includes("TcpListener")) {
      const env = opts.env ?? {};
      const port = Number(env.AURA_TEAMS_PORT);
      if (o.busyPorts?.includes(port)) return { code: 3, stdout: '{"error":"port_in_use"}' };
      const abs = String(env.AURA_TEAMS_DIR);
      const rel = abs.slice(host.api.mod.dataDir.length + 1).replace(/\\/g, "/");
      return new Promise((resolve) => {
        const run = {
          port,
          state: String(env.AURA_TEAMS_STATE),
          rel,
          finished: false,
          resolve: (stdout: string) => {
            if (run.finished) return;
            run.finished = true;
            clearInterval(watch);
            host.files.delete(`${rel}/ready`);
            resolve({ code: 0, stdout });
          },
        };
        const watch = setInterval(() => {
          if (host.files.has(`${rel}/cancel`)) run.resolve('{"error":"cancelled"}');
        }, 2);
        host.files.set(`${rel}/ready`, String(port));
        listeners.push(run);
      });
    }
    return { code: 1, stderr: "unknown script" };
  });
  return {
    calls,
    listeners,
    browser(query: Record<string, string>) {
      listeners[listeners.length - 1].resolve(JSON.stringify({ ok: true, query }));
    },
  };
}
