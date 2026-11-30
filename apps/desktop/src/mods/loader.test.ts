import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError, type RpcClient } from "../lib/rpc";
import type { RemoteComputer } from "../lib/remoteComputers";
import { getCommand, runCommand } from "../lib/commands";
import { LOCAL, useStore } from "../state/store";
import { useComputers } from "../state/computers";
import { mayLoad, startLoaderForTests, uiSha256, useMods, type ModInfo, type RemoteModInfo } from "./loader";
import { useModInbox } from "./inbox";
import { displayedEntries, displayedSidebarTab, resetResolutionForTests, setShownComputer, slots, tabBadge } from "./registry";

// The window's storage, as a map (this test environment has none of its own).
const stored = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k), clear: () => stored.clear() },
});

type Handler = (params: Record<string, unknown>) => unknown;

/** A daemon's client: answers from `answers`, notifications sent with `emit`. */
function fakeClient(answers: Record<string, Handler>) {
  const notes = new Set<(method: string, params: unknown) => void>();
  const calls: Array<[string, unknown]> = [];
  const client = {
    state: "open",
    call: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push([method, params]);
      const h = answers[method] ?? (method.startsWith("mod.") ? answers["mod.*"] : undefined);
      if (!h) throw new RpcError(`no ${method}`, -32601);
      return h({ ...params, method });
    }),
    onNotification: (f: (method: string, params: unknown) => void) => {
      notes.add(f);
      return () => notes.delete(f);
    },
    onState: () => () => {},
  };
  return { client: client as unknown as RpcClient, calls, emit: (method: string, params: unknown = {}) => notes.forEach((f) => f(method, params)) };
}

/** Each UI "code" is a name; the importer gives it an activate that registers a section, a sidebar tab with a badge and a command. */
const imported: string[] = [];
const ctxs = new Map<string, Record<string, unknown> & { rpc: (n: string) => Promise<unknown>; storage: { set(k: string, v: unknown): void }; settings: { set(k: string, v: unknown): Promise<void> } }>();
/** When set, importing waits for it (a slow import). */
let importGate: Promise<void> | null = null;
async function importer(js: string) {
  imported.push(js);
  if (importGate) await importGate;
  return {
    default: (ctx: never) => {
      const c = ctx as { ui: { sidebarSection(d: unknown): void; sidebarTab(d: unknown): void; setSidebarTabBadge(id: string, n: number, label?: string): void }; commands: { register(d: unknown): void } };
      ctxs.set(js, ctx);
      c.ui.sidebarSection({ id: "chats", title: "Teams", component: () => null });
      c.ui.sidebarTab({ id: "inbox", title: "Teams", component: () => null });
      c.ui.setSidebarTabBadge("inbox", js.length, "unread");
      c.commands.register({ id: "open", title: "Teams: Open chat…", group: "Teams", run: () => ran.push(js) });
    },
  };
}
const ran: string[] = [];

const remote = (over: Partial<RemoteComputer> = {}): RemoteComputer => ({
  id: "mac",
  name: "Studio Mac",
  label: null,
  serverName: "Studio Mac",
  host: "10.0.0.2",
  alt: [],
  port: 7443,
  fingerprint: "f".repeat(64),
  deviceId: "d1",
  pairedAt: "2026-11-30T00:00:00Z",
  state: { kind: "online", serverName: "Studio Mac", version: "0.7.0" },
  modTrust: {},
  ...over,
});

const SPEC = { rpc: ["chats"], events: ["chats"], settings: [], inbox: true, notify: true };

function localTeams(sha: string): ModInfo {
  return {
    id: "teams", name: "Teams", version: "0.2.0", source: "bundled", dir: "/b/teams", status: { state: "running" }, enabled: true, approved: true,
    hasUi: true, hasDaemon: true, permissions: {}, dependsOn: {}, settings: [], settingValues: {}, uiSha256: sha,
  };
}
function offered(id: string, sha: string, source: RemoteModInfo["source"] = "bundled"): RemoteModInfo {
  return { id, name: id === "teams" ? "Teams" : id, version: "0.2.0", source, hasUi: true, uiSha256: sha, remote: SPEC, settings: [], settingValues: { pollSeconds: 30 } };
}

let stop: (() => void) | null = null;
let remoteClients = new Map<string, RpcClient>();
let clientsChanged: () => void = () => {};

function start(local: RpcClient) {
  stop = startLoaderForTests(
    local,
    () => remoteClients,
    (f) => {
      clientsChanged = f;
      return () => {};
    },
    importer,
  );
}

const loadedOn = (computer: string) => (computer === LOCAL ? useMods.getState().loaded : useMods.getState().remotes[computer]?.loaded ?? []);

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

beforeEach(() => {
  importGate = null;
  imported.length = 0;
  ran.length = 0;
  ctxs.clear();
  useStore.setState({ computer: LOCAL });
  useComputers.setState({ remotes: [remote()], loaded: true, sessions: {} });
  useModInbox.setState({ items: [] });
});

afterEach(() => {
  stop?.();
  stop = null;
  remoteClients = new Map();
  resetResolutionForTests();
  useMods.setState({ mods: [], uiErrors: {}, loaded: [], remotes: {} });
});

describe("trusting a remote's window code", () => {
  it("hashes ui.js, a 0x00 byte and ui.css as the daemon does", async () => {
    // sha256 of "a\0b" and of "a\0".
    expect(await uiSha256("a", "b")).toBe("59b271ae1bbcb1d31d41929817f4b16fb439eb4f31520b5ad1d5ce98920a7138");
    expect(await uiSha256("a", null)).toBe("ffe9aaeaa2a2d5048174df0b80599ef0197ec024c4b051bc9860cff58ef7f9f3");
  });

  it("loads only code equal to this computer's bundled copy or the one the user approved", () => {
    expect(mayLoad("h1", "h1", null)).toBe(true);
    expect(mayLoad("h2", "h1", "h2")).toBe(true);
    expect(mayLoad("h3", "h1", "h2")).toBe(false);
    expect(mayLoad(null, null, null)).toBe(false);
    expect(mayLoad("", "", "")).toBe(false);
  });

  it("loads a remote's mod without asking when its code is the bundled copy's", async () => {
    const sha = await uiSha256("teams-ui", "css");
    const local = fakeClient({ "mods.list": () => [localTeams(sha)], "mods.ui_source": () => ({ js: "local-teams", css: null, version: "0.2.0", rev: 0 }), "mods.inbox": () => [] });
    const mac = fakeClient({
      "mods.remote_list": () => [offered("teams", sha)],
      "mods.remote_ui": () => ({ id: "teams", version: "0.2.0", rev: 0, js: "teams-ui", css: "css", uiSha256: sha }),
      "mods.remote_inbox": () => [],
    });
    remoteClients.set("mac", mac.client);
    start(local.client);
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual(["teams"]));
    expect(useMods.getState().remotes.mac.waiting).toEqual({});
    expect(imported).toContain("teams-ui");
  });

  it("asks before running other code, loads it once trusted, and asks again when it changes", async () => {
    const v1 = await uiSha256("notes-v1", null);
    let offer = [offered("notes", v1, "user")];
    let js = "notes-v1";
    const local = fakeClient({ "mods.list": () => [], "mods.inbox": () => [] });
    const mac = fakeClient({
      "mods.remote_list": () => offer,
      "mods.remote_ui": () => ({ id: "notes", version: "1", rev: 0, js, css: null, uiSha256: offer[0].uiSha256 }),
      "mods.remote_inbox": () => [],
    });
    remoteClients.set("mac", mac.client);
    start(local.client);
    await vi.waitFor(() => expect(useMods.getState().remotes.mac?.waiting).toEqual({ notes: v1 }));
    expect(imported).toEqual([]);
    expect(mac.calls.some(([m]) => m === "mods.remote_ui")).toBe(false);

    // The user trusts it (the shell's remotes-changed brings the new modTrust).
    useComputers.setState({ remotes: [remote({ modTrust: { notes: v1 } })] });
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual(["notes"]));
    expect(imported).toEqual(["notes-v1"]);

    // An update there: other code, so it unloads and waits again.
    js = "notes-v2";
    const v2 = await uiSha256("notes-v2", null);
    offer = [offered("notes", v2, "user")];
    mac.emit("mods.remote_changed");
    await vi.waitFor(() => expect(useMods.getState().remotes.mac.waiting).toEqual({ notes: v2 }));
    expect(loadedOn("mac")).toEqual([]);
    expect(imported).toEqual(["notes-v1"]);
  });

  it("never imports code whose own hash is not the trusted one, whatever the list says", async () => {
    const good = await uiSha256("notes-good", null);
    const local = fakeClient({ "mods.list": () => [], "mods.inbox": () => [] });
    const mac = fakeClient({
      "mods.remote_list": () => [offered("notes", good, "user")],
      "mods.remote_ui": () => ({ id: "notes", version: "1", rev: 0, js: "notes-evil", css: null, uiSha256: good }),
      "mods.remote_inbox": () => [],
    });
    useComputers.setState({ remotes: [remote({ modTrust: { notes: good } })] });
    remoteClients.set("mac", mac.client);
    start(local.client);
    await vi.waitFor(() => expect(useMods.getState().remotes.mac?.uiErrors.notes).toMatch(/other window code/));
    expect(imported).toEqual([]);
    expect(loadedOn("mac")).toEqual([]);
  });
});

describe("a remote's instances", () => {
  async function twoTeams() {
    const sha = await uiSha256("mac-teams", null);
    const local = fakeClient({
      "mods.list": () => [localTeams("other")],
      "mods.ui_source": () => ({ js: "local-teams", css: null, version: "0.2.0", rev: 0 }),
      "mods.inbox": () => [{ modId: "teams", items: [{ id: "l1", title: "Local", at: "2026-11-30T00:00:00Z", unread: true }] }],
      "mod.*": (p) => `local:${p.method}`,
      "mods.settings.set": () => null,
    });
    let offer = [offered("teams", sha, "user")];
    const mac = fakeClient({
      "mods.remote_list": () => offer,
      "mods.remote_ui": () => ({ id: "teams", version: "0.2.0", rev: 0, js: "mac-teams", css: null, uiSha256: sha }),
      "mods.remote_inbox": () => [{ modId: "teams", items: [{ id: "m1", title: "On the Mac", at: "2026-11-30T00:00:00Z", unread: true }] }],
      "mod.*": (p) => `mac:${p.method}`,
    });
    useComputers.setState({ remotes: [remote({ modTrust: { teams: sha } })] });
    remoteClients.set("mac", mac.client);
    start(local.client);
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual(["teams"]));
    await vi.waitFor(() => expect(loadedOn(LOCAL)).toEqual(["teams"]));
    await vi.waitFor(() => expect(useModInbox.getState().items.map((e) => e.computer).sort()).toEqual(["local", "mac"]));
    return { local, mac, setOffer: (o: RemoteModInfo[]) => (offer = o) };
  }

  it("each reach their own computer, with their own storage, and a remote's settings are read-only", async () => {
    await twoTeams();
    expect(await ctxs.get("mac-teams")!.rpc("chats")).toBe("mac:mod.teams.chats");
    expect(await ctxs.get("local-teams")!.rpc("chats")).toBe("local:mod.teams.chats");
    expect((ctxs.get("mac-teams") as unknown as { computer: unknown }).computer).toEqual({ id: "mac", name: "Studio Mac", remote: true, fallback: false });
    ctxs.get("mac-teams")!.storage.set("k", 1);
    ctxs.get("local-teams")!.storage.set("k", 2);
    expect(localStorage.getItem("aura.mod.teams@mac.k")).toBe("1");
    expect(localStorage.getItem("aura.mod.teams.k")).toBe("2");
    await expect(ctxs.get("mac-teams")!.settings.set("pollSeconds", 10)).rejects.toThrow(/change it on Studio Mac/);
  });

  it("show the shown computer's twin, run its commands there, and label this computer's under another remote", async () => {
    await twoTeams();
    const sections = () => displayedEntries(slots.sidebarSection.list()).map((e) => e.computer);
    expect(sections()).toEqual(["local"]);
    await runCommand("teams.open");
    setShownComputer("mac");
    expect(sections()).toEqual(["mac"]);
    expect(getCommand("teams.open")?.title).toBe("Teams: Open chat…");
    await runCommand("teams.open");
    expect(ran).toEqual(["local-teams", "mac-teams"]);
    // A computer that does not offer Teams: this computer's, labelled.
    setShownComputer("pc");
    expect(sections()).toEqual(["local"]);
    expect(getCommand("teams.open")?.title).toMatch(/^Teams: Open chat… · This (Mac|computer)$/);
    expect((ctxs.get("local-teams") as unknown as { computer: { fallback: boolean } }).computer.fallback).toBe(true);
    // Switching computer tells this computer's instance whether it now shows under another one.
    const changes: Array<{ fallback: boolean; name: string }> = [];
    (ctxs.get("local-teams") as unknown as { onComputerChange(f: (c: { fallback: boolean; name: string }) => void): void }).onComputerChange((c) => changes.push(c));
    setShownComputer("local");
    setShownComputer("mac");
    setShownComputer("pc");
    expect(changes.map((c) => c.fallback)).toEqual([false, true]);
    expect(changes[1].name).toMatch(/^This (Mac|computer)$/);
  });

  it("unload when the remote stops offering the mod, and everything of the remote goes when it is revoked", async () => {
    const { mac, setOffer } = await twoTeams();
    const tabs = useStore.getState();
    tabs.openTab({ kind: "mod", modId: "teams", viewId: "chat", props: { key: "c1" }, computer: "mac" }, { preview: false });
    tabs.openTab({ kind: "mod", modId: "teams", viewId: "chat", props: { key: "c2" } }, { preview: false });
    setOffer([]);
    mac.emit("mods.remote_changed");
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual([]));
    // Its view tabs close; this computer's stay.
    expect(useStore.getState().tabs.filter((t) => t.kind === "mod").map((t) => t.key)).toEqual(["m:teams:chat:c2"]);
    expect(slots.sidebarSection.list().map((e) => e.computer)).toEqual(["local"]);

    setOffer([offered("teams", (await uiSha256("mac-teams", null)), "user")]);
    mac.emit("mods.remote_changed");
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual(["teams"]));
    useComputers.setState({ remotes: [remote({ state: { kind: "revoked", reason: "removed" }, modTrust: { teams: "x" } })] });
    await vi.waitFor(() => expect(useMods.getState().remotes.mac).toBeUndefined());
    expect(useModInbox.getState().items.map((e) => e.computer)).toEqual(["local"]);
    expect(slots.sidebarSection.list().map((e) => e.computer)).toEqual(["local"]);
  });

  it("a remote's sidebar tab replaces this computer's while it is shown, and goes with its badge when it unloads", async () => {
    const { mac, setOffer } = await twoTeams();
    const shownTab = (at: string) => displayedSidebarTab("teams:inbox", at)?.computer;
    expect([shownTab(LOCAL), shownTab("mac"), shownTab("pc")]).toEqual(["local", "mac", "local"]);
    // Each instance's badge is its own.
    expect(tabBadge("mac/teams:inbox")).toEqual({ value: "mac-teams".length, label: "unread" });
    expect(tabBadge("local/teams:inbox")).toEqual({ value: "local-teams".length, label: "unread" });
    setOffer([]);
    mac.emit("mods.remote_changed");
    await vi.waitFor(() => expect(loadedOn("mac")).toEqual([]));
    expect(shownTab("mac")).toBe("local");
    expect(tabBadge("mac/teams:inbox")).toBeUndefined();
    expect(tabBadge("local/teams:inbox")).toBeDefined();
  });

  it("go when the remote's client goes (removed or paired again)", async () => {
    await twoTeams();
    remoteClients = new Map();
    clientsChanged();
    expect(loadedOn("mac")).toEqual([]);
    expect(useModInbox.getState().items.map((e) => e.computer)).toEqual(["local"]);
  });
});

describe("a remote revoked while its answers are on their way", () => {
  async function pendingMac(hold: "ui" | "import" | "inbox") {
    const sha = await uiSha256("mac-teams", null);
    const ui = gate();
    const inbox = gate();
    const local = fakeClient({ "mods.list": () => [], "mods.inbox": () => [] });
    const mac = fakeClient({
      "mods.remote_list": () => [offered("teams", sha, "user")],
      "mods.remote_ui": async () => {
        if (hold === "ui") await ui.p;
        return { id: "teams", version: "0.2.0", rev: 0, js: "mac-teams", css: null, uiSha256: sha };
      },
      "mods.remote_inbox": async () => {
        if (hold === "inbox") await inbox.p;
        return [{ modId: "teams", items: [{ id: "m1", title: "Late", at: "2026-11-30T00:00:00Z", unread: true }] }];
      },
    });
    const imp = gate();
    if (hold === "import") importGate = imp.p;
    useComputers.setState({ remotes: [remote({ modTrust: { teams: sha } })] });
    remoteClients.set("mac", mac.client);
    start(local.client);
    return { mac, release: () => (hold === "ui" ? ui.open() : hold === "inbox" ? inbox.open() : imp.open()) };
  }
  const revoke = () => useComputers.setState({ remotes: [remote({ state: { kind: "revoked", reason: "removed" } })] });
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("never imports a UI half whose answer arrives after the revoke, nor brings its state back", async () => {
    const { mac, release } = await pendingMac("ui");
    await vi.waitFor(() => expect(mac.calls.some(([m]) => m === "mods.remote_ui")).toBe(true));
    revoke();
    release();
    await settle();
    expect(imported).toEqual([]);
    expect(useMods.getState().remotes.mac).toBeUndefined();
    expect(slots.sidebarSection.list().filter((e) => e.computer === "mac")).toEqual([]);
  });

  it("never activates a UI half whose import finishes after the revoke", async () => {
    const { release } = await pendingMac("import");
    await vi.waitFor(() => expect(imported).toEqual(["mac-teams"]));
    revoke();
    release();
    await settle();
    expect(ctxs.has("mac-teams")).toBe(false);
    expect(slots.sidebarSection.list().filter((e) => e.computer === "mac")).toEqual([]);
    expect(useMods.getState().remotes.mac).toBeUndefined();
  });

  it("drops inbox items that arrive after the revoke", async () => {
    const { mac, release } = await pendingMac("inbox");
    await vi.waitFor(() => expect(mac.calls.some(([m]) => m === "mods.remote_inbox")).toBe(true));
    revoke();
    release();
    await settle();
    expect(useModInbox.getState().items.filter((e) => e.computer === "mac")).toEqual([]);
  });
});
