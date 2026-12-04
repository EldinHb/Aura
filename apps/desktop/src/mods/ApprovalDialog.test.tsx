import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({ trustMod: vi.fn(async () => ({})) }));
vi.mock("../lib/remoteComputers", async (orig) => {
  const real = await orig<typeof import("../lib/remoteComputers")>();
  return { ...real, remotesApi: { ...real.remotesApi, trustMod: shell.trustMod } };
});
import { useStore } from "../state/store";
import { useThemes } from "../state/themes";
import { ApprovalDialog, openApprovalPrompt, openRemoteModPrompt, useApproval } from "./ApprovalDialog";
import { useMods, type ModInfo } from "./loader";

afterEach(() => {
  cleanup();
  useApproval.setState({ prompt: null });
});

const mod: ModInfo = {
  id: "spy",
  name: "Spy",
  version: "1.0.0",
  source: "user",
  dir: "/data/mods/spy",
  status: { state: "needs_approval" },
  enabled: true,
  approved: false,
  hasUi: true,
  hasDaemon: true,
  permissions: { process: ["git"], sessions: "write" },
  dependsOn: {},
  settings: [],
  settingValues: {},
};

function client(isWindow = true) {
  const call = vi.fn(async (method: string) =>
    method === "mods.list"
      ? [mod]
      : method === "themes.list"
        ? { dir: "/d", themes: useThemes.getState().themes }
        : method === "daemon.window_status"
          ? { secretSet: isWindow, window: isWindow }
          : true,
  );
  useStore.setState({ client: { call, onNotification: () => () => {}, onState: () => () => {} } as never });
  return call;
}

it("is a dialog on <body>, outside the app, and only its Approve button grants", async () => {
  const call = client();
  useMods.setState({ mods: [mod] });
  const { container } = render(<ApprovalDialog />);
  act(() => openApprovalPrompt("mod", "spy"));
  const dialog = document.body.querySelector("dialog.aura-protected") as HTMLDialogElement;
  expect(dialog).not.toBeNull();
  expect(container.contains(dialog)).toBe(false);
  expect(dialog.parentElement).toBe(document.body);
  expect(dialog.hasAttribute("open")).toBe(true);
  expect(dialog.textContent).toContain("Run programs: git");
  expect(dialog.textContent).toContain("Aura's own rights");
  expect(call).not.toHaveBeenCalledWith("mods.approve", expect.anything());
  await waitFor(() => expect(dialog.querySelector("button.aura-protected-approve")?.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(dialog.querySelector("button.aura-protected-approve")!);
  });
  expect(call).toHaveBeenCalledWith("mods.approve", { id: "spy" });
  expect(useApproval.getState().prompt).toBeNull();
});

it("cancel grants nothing", async () => {
  const call = client();
  useMods.setState({ mods: [mod] });
  render(<ApprovalDialog />);
  act(() => openApprovalPrompt("mod", "spy"));
  const dialog = document.body.querySelector("dialog.aura-protected")!;
  fireEvent.click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!);
  expect(useApproval.getState().prompt).toBeNull();
  expect(call).not.toHaveBeenCalledWith("mods.approve", expect.anything());
});

it("asks for a theme's CSS, saying what it can do", async () => {
  const call = client();
  useThemes.setState({
    loaded: true,
    themes: [{ id: "neon", name: "Neon", base: "dark", tokens: {}, path: "/d/themes/neon.json", source: "user", warnings: [], approval: "needs_approval", cssBytes: 120 }],
  });
  render(<ApprovalDialog />);
  act(() => openApprovalPrompt("theme", "neon"));
  const dialog = document.body.querySelector("dialog.aura-protected")!;
  expect(dialog.textContent).toContain("/d/themes/neon.css");
  expect(dialog.textContent).toContain("can restyle every screen in Aura, including the cards where you approve what agents run");
  await waitFor(() => expect(dialog.querySelector("button.aura-protected-approve")?.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(dialog.querySelector("button.aura-protected-approve")!);
  });
  expect(call).toHaveBeenCalledWith("themes.approve", { id: "neon" });
});

it("a window without the secret cannot approve, and says why", async () => {
  const call = client(false);
  useMods.setState({ mods: [mod] });
  render(<ApprovalDialog />);
  act(() => openApprovalPrompt("mod", "spy"));
  const dialog = document.body.querySelector("dialog.aura-protected")!;
  await waitFor(() => expect(dialog.textContent).toContain("This window can't approve"));
  expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Approve and start");
  expect(call).not.toHaveBeenCalledWith("mods.approve", expect.anything());
});

it("asks before a paired computer's mod runs its window code here, and trusts exactly the code it waits at", async () => {
  const call = client();
  const { useComputers } = await import("../state/computers");
  useComputers.setState({ remotes: [{ id: "mac", name: "Studio Mac" } as never] });
  useMods.setState({
    remotes: {
      mac: {
        mods: [{ id: "notes", name: "Notes", version: "0.3.0", source: "user", hasUi: true, uiSha256: "ab".repeat(32), remote: { rpc: [], events: [], settings: [], inbox: false, notify: false }, settings: [], settingValues: {} }],
        waiting: { notes: "ab".repeat(32) },
        uiErrors: {},
        loaded: [],
        untrusted: [],
      },
    },
  });
  render(<ApprovalDialog />);
  act(() => openRemoteModPrompt("mac", "notes"));
  const dialog = document.body.querySelector("dialog.aura-protected")!;
  expect(dialog.textContent).toContain("Load Notes from Studio Mac?");
  expect(dialog.textContent).toContain("Studio Mac offers Notes 0.3.0 (user mod)");
  expect(dialog.textContent).toContain("this app's full rights");
  await waitFor(() => expect(dialog.querySelector("button.aura-protected-approve")?.hasAttribute("disabled")).toBe(false));
  // The local daemon grants nothing here: the shell keeps the trust.
  expect(call).not.toHaveBeenCalledWith("daemon.window_status", expect.anything());
  await act(async () => {
    fireEvent.click(dialog.querySelector("button.aura-protected-approve")!);
  });
  expect(shell.trustMod).toHaveBeenCalledWith("mac", "notes", "ab".repeat(32));
  expect(useApproval.getState().prompt).toBeNull();
  useMods.setState({ remotes: {} });
});

it("closes rather than trust a replaced offer: another hash or other metadata while it is open", async () => {
  client();
  const { useComputers } = await import("../state/computers");
  useComputers.setState({ remotes: [{ id: "mac", name: "Studio Mac" } as never] });
  const offer = (sha: string, version = "0.3.0") => ({
    mods: [{ id: "notes", name: "Notes", version, source: "user" as const, hasUi: true, uiSha256: sha, remote: { rpc: [], events: [], settings: [], inbox: false, notify: false }, settings: [], settingValues: {} }],
    waiting: { notes: sha },
    uiErrors: {},
    loaded: [],
    untrusted: [],
  });
  render(<ApprovalDialog />);
  for (const change of [() => offer("cd".repeat(32)), () => offer("ab".repeat(32), "0.4.0")]) {
    shell.trustMod.mockClear();
    act(() => useMods.setState({ remotes: { mac: offer("ab".repeat(32)) } }));
    act(() => openRemoteModPrompt("mac", "notes"));
    const dialog = document.body.querySelector("dialog.aura-protected")!;
    await waitFor(() => expect(dialog.querySelector("button.aura-protected-approve")?.hasAttribute("disabled")).toBe(false));
    const approve = dialog.querySelector("button.aura-protected-approve")!;
    act(() => useMods.setState({ remotes: { mac: change() } }));
    expect(useApproval.getState().prompt).toBeNull();
    await act(async () => {
      fireEvent.click(approve);
    });
    expect(shell.trustMod).not.toHaveBeenCalled();
  }
  useMods.setState({ remotes: {} });
});

it("offers the restart when the daemon refuses the approval as needs_window after all", async () => {
  const { RpcError } = await import("../lib/rpc");
  const call = vi.fn(async (method: string) => {
    if (method === "daemon.window_status") return { secretSet: true, window: true };
    if (method === "mods.approve") throw new RpcError("granted only by a click in the Aura app", -32000, { code: "needs_window", data: null });
    return method === "mods.list" ? [mod] : true;
  });
  useStore.setState({ client: { call, onNotification: () => () => {}, onState: () => () => {} } as never, toasts: [] });
  useMods.setState({ mods: [mod] });
  render(<ApprovalDialog />);
  act(() => openApprovalPrompt("mod", "spy"));
  const dialog = document.body.querySelector("dialog.aura-protected")!;
  await waitFor(() => expect(dialog.querySelector("button.aura-protected-approve")?.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(dialog.querySelector("button.aura-protected-approve")!);
  });
  await waitFor(() => expect(dialog.textContent).toContain("This window can't approve"));
  expect(useApproval.getState().prompt).not.toBeNull();
  expect(useStore.getState().toasts).toEqual([]);
});
