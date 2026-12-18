import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WorktreeCleanupEntry, WorktreeCleanupListing, WorktreeCleanupRow } from "../../gen";
import type { RpcClient } from "../../lib/rpc";
import { useStore } from "../../state/store";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog";

const root = "/code/repo";

function entry(branch: string, patch: Partial<WorktreeCleanupRow> = {}): WorktreeCleanupEntry {
  return {
    tree: { branch, path: `${root}/.aura-worktrees/${branch}`, head: "abc", merged: true, can_delete_branch: true,
      changed: 0, untracked: 0, ignored: 0, unpushed: 0, last_commit: "2026-09-01T10:00:00Z", blocker: null, ...patch },
    sessions: [],
    live_session: false,
  };
}

afterEach(cleanup);

it("preselects safe worktrees and requires a separate confirmation to discard files", async () => {
  const clean = entry("merged");
  const dirty = entry("dirty", { untracked: 1 });
  const ignored = entry("ignored-cache", { ignored: 1 });
  const unmerged = entry("unmerged", { merged: false, can_delete_branch: false, unpushed: 2, blocker: "Merge this worktree before removing it" });
  const live = { ...entry("live"), sessions: ["Worker"], live_session: true };
  const report: WorktreeCleanupListing = { root, base: "origin/main", entries: [clean, dirty, ignored, unmerged, live] };
  const client = {
    projects: vi.fn(async () => [{ repo: true, path: root }]),
    gitListWorktreeCleanup: vi.fn(async () => report),
    gitRemoveWorktree: vi.fn(async () => ({ branch_deleted: false, branch_error: null })),
  };
  useStore.setState({ client: client as unknown as RpcClient, dialog: { kind: "worktree-cleanup" } });
  render(<WorktreeCleanupDialog />);

  const get = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });
  await screen.findByText("merged", { exact: true });
  expect(get("merged").checked).toBe(true);
  expect(get("dirty").checked).toBe(false);
  expect(get("ignored-cache").checked).toBe(false);
  expect(get("unmerged").disabled).toBe(true);
  expect(get("live").disabled).toBe(true);
  fireEvent.click(get("merged"));
  fireEvent.click(get("dirty"));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove 1 worktree" }).disabled).toBe(true);
  fireEvent.click(get("Discard changes"));
  fireEvent.click(get("ignored-cache"));
  fireEvent.click(screen.getByRole("button", { name: "Remove 2 worktrees · 1 ignored" }));
  expect(screen.getByText("Discard worktree changes?")).toBeTruthy();
  expect(screen.getByText(/permanently delete 1 ignored entry/)).toBeTruthy();
  expect(client.gitRemoveWorktree).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes and remove" }));
  await waitFor(() => {
    expect(client.gitRemoveWorktree).toHaveBeenCalledWith(root, {
      path: dirty.tree.path, branch: "dirty", head: "abc", discard_changes: true, delete_branch: false,
      changed: 0, untracked: 1, ignored: 0,
    });
    expect(client.gitRemoveWorktree).toHaveBeenCalledWith(root, {
      path: ignored.tree.path, branch: "ignored-cache", head: "abc", discard_changes: false, delete_branch: false,
      changed: 0, untracked: 0, ignored: 1,
    });
  });
  await screen.findByRole("button", { name: "Remove 0 worktrees" });
});
