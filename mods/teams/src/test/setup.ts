// The daemon half on a test host, signed in or not, with Microsoft and the helpers faked.
import { createTestHost } from "@aura/mod-sdk/testing";
import { activate } from "../daemon";
import type { SignInStart, TeamsStatus } from "../shared/types";
import type { TeamsOptions } from "../daemon/teams";
import { CLIENT_ID, fakeMicrosoft, fakePython, MemoryStore, routeEnv, TENANT_ID } from "./fixtures";

export const ENV = { AURA_TEAMS_CLIENT_ID: CLIENT_ID, AURA_TEAMS_TENANT_ID: TENANT_ID };

export async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 2));
  }
}

export interface SetupOptions {
  env?: Record<string, string | undefined>;
  stored?: string | null;
  settings?: Record<string, any>;
  platform?: "macos" | "linux" | "windows";
  python?: boolean;
  /** The fake python3 listener reports ready only once this resolves. */
  holdReady?: Promise<void>;
  snapshot?: unknown;
  teams?: Partial<TeamsOptions>;
  /** Files in the mod's data folder before start-up. */
  files?: Record<string, string>;
}

export async function setup(o: SetupOptions = {}) {
  const host = createTestHost({ id: "teams", settings: { pollSeconds: 30, notify: true, agentSending: "ask", ...o.settings } });
  (host.api.mod as { platform: string }).platform = o.platform ?? "macos";
  routeEnv(host, o.env ?? ENV);
  const py = o.python === false ? null : fakePython(host, { holdReady: o.holdReady });
  const ms = fakeMicrosoft(host);
  const store = new MemoryStore();
  store.value = o.stored ?? null;
  if (o.snapshot) host.kv.set("snapshot", o.snapshot);
  for (const [path, text] of Object.entries(o.files ?? {})) host.files.set(path, text);
  let now = Date.parse("2026-11-30T12:00:00Z");
  const { teams, dispose } = activate(host.api, { store: () => store, loop: false, now: () => now, ...o.teams });
  await teams.started();
  const events = <T,>(name: string) => host.record.emitted.filter((e) => e.name === name).map((e) => e.payload as T);
  return {
    host,
    py,
    ms,
    store,
    teams,
    dispose,
    events,
    advance: (msec: number) => {
      now += msec;
    },
    status: () => host.call<TeamsStatus>("status"),
    /** Sign in through the listener, as the browser would. */
    async signIn() {
      const start = await host.call<SignInStart>("signIn");
      const state = new URL(start.authUrl).searchParams.get("state")!;
      const before = events("auth").length;
      py!.browser({ code: "the-code", state });
      await until(() => events("auth").length > before);
      return start;
    },
  };
}

