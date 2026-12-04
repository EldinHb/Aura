import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RpcError } from "../lib/rpc";
import { useStore } from "../state/store";

const tauri = vi.hoisted(() => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
import { ModsSettings } from "./ModsSettings";
import { useMods, type ModInfo, type RemoteSpec } from "./loader";

afterEach(() => {
  cleanup();
  tauri.invoke.mockClear();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  useMods.setState({ mods: [], remotes: {} });
});

const MANIFEST: RemoteSpec = { rpc: ["chats", "send", "pin"], events: ["chats"], settings: ["pollSeconds"], inbox: true, notify: false };
const GRANTED: RemoteSpec = { rpc: ["chats", "send"], events: ["chats"], settings: ["pollSeconds"], inbox: true, notify: false };

function teams(over: Partial<ModInfo>): ModInfo {
  return {
    id: "teams", name: "Teams", version: "0.3.0", source: "bundled", dir: "/b/teams", status: { state: "running" }, enabled: true, approved: true,
    hasUi: true, hasDaemon: true, permissions: {}, dependsOn: {}, settings: [], settingValues: {},
    remote: MANIFEST, remoteEnabled: false, remoteGranted: null, remoteNeedsReview: false, remoteRevision: "rev-1", ...over,
  };
}

/** `window`: whether the daemon counts this window as the app's; `refuse`: mods.remote_set answers needs_window anyway. */
function client({ window = true, refuse = false } = {}) {
  const call = vi.fn(async (method: string) => {
    if (method === "daemon.window_status") return { secretSet: true, window };
    if (method === "mods.remote_set" && refuse) throw new RpcError("granted only by a click in the Aura app", -32000, { code: "needs_window", data: null });
    return method === "mods.dirs" ? { user: null, dev: null } : method === "mods.list" ? useMods.getState().mods : {};
  });
  useStore.setState({ client: { call, remoteStatus: async () => ({ enabled: true }), onNotification: () => () => {}, onState: () => () => {} } as never });
  return call;
}

it("turns paired computers' use on with the list it shows and the mod revision it was shown for", async () => {
  const call = client();
  useMods.setState({ mods: [teams({})] });
  render(<ModsSettings />);
  expect(screen.getByText(/Paired computers may call: chats, send, pin/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Allow paired computers to use this mod/));
  });
  expect(call).toHaveBeenCalledWith("mods.remote_set", { id: "teams", enabled: true, spec: MANIFEST, revision: "rev-1" });
});

it("accepts an update's grown list with that list and revision, and turns it off without either", async () => {
  const call = client();
  useMods.setState({ mods: [teams({ remoteEnabled: true, remoteGranted: GRANTED, remoteNeedsReview: true, remoteRevision: "rev-2" })] });
  render(<ModsSettings />);
  expect(screen.getByText(/also wants paired computers to use/).textContent).toContain("pin");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  });
  expect(call).toHaveBeenCalledWith("mods.remote_set", { id: "teams", enabled: true, spec: MANIFEST, revision: "rev-2" });
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Allow paired computers to use this mod/));
  });
  expect(call).toHaveBeenCalledWith("mods.remote_set", { id: "teams", enabled: false });
});

const CANNOT = /This window can't let paired computers use this mod: Aura's background service was not started by this app/;

it("in a window the daemon does not count as the app's, explains and offers the restart instead of calling", async () => {
  const call = client({ window: false });
  (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
  const reload = vi.fn();
  vi.stubGlobal("location", { ...location, reload });
  useMods.setState({ mods: [teams({})] });
  render(<ModsSettings />);
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Allow paired computers to use this mod/));
  });
  expect(call).not.toHaveBeenCalledWith("mods.remote_set", expect.anything());
  expect(screen.getByRole("alert").textContent).toMatch(CANNOT);
  expect(screen.getByRole("alert").textContent).toContain("Restart the background service to let paired computers use this mod");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Restart background service" }));
  });
  expect(tauri.invoke).toHaveBeenCalledWith("restart_daemon");
  expect(reload).toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it("says the same when the daemon answers needs_window, and for an update's Allow", async () => {
  const call = client({ refuse: true });
  useMods.setState({ mods: [teams({})] });
  render(<ModsSettings />);
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Allow paired computers to use this mod/));
  });
  expect(call).toHaveBeenCalledWith("mods.remote_set", expect.objectContaining({ enabled: true }));
  expect(screen.getByRole("alert").textContent).toMatch(CANNOT);
  cleanup();

  const untrusted = client({ window: false });
  useMods.setState({ mods: [teams({ remoteEnabled: true, remoteGranted: GRANTED, remoteNeedsReview: true })] });
  render(<ModsSettings />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  });
  expect(untrusted).not.toHaveBeenCalledWith("mods.remote_set", expect.anything());
  expect(screen.getByRole("alert").textContent).toMatch(CANNOT);
});

it("turns it off from any window: off needs no window", async () => {
  const call = client({ window: false });
  useMods.setState({ mods: [teams({ remoteEnabled: true, remoteGranted: MANIFEST })] });
  render(<ModsSettings />);
  await act(async () => {
    fireEvent.click(screen.getByLabelText(/Allow paired computers to use this mod/));
  });
  expect(call).toHaveBeenCalledWith("mods.remote_set", { id: "teams", enabled: false });
  expect(screen.queryByRole("alert")).toBeNull();
});
