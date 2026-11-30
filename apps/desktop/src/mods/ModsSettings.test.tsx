import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useStore } from "../state/store";
import { ModsSettings } from "./ModsSettings";
import { useMods, type ModInfo, type RemoteSpec } from "./loader";

afterEach(() => {
  cleanup();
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

function client() {
  const call = vi.fn(async (method: string) => (method === "mods.dirs" ? { user: null, dev: null } : method === "mods.list" ? useMods.getState().mods : {}));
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
