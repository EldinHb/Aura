import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AirlockAction, Recap, Session } from "../../gen";
import type { RpcClient } from "../../lib/rpc";
import { useStore } from "../../state/store";
import { useWorkViews } from "../../state/workViews";
import { useResults } from "../../state/results";
import { AirlockCard, commandLine } from "./AirlockCard";
import { DESK_NEXT_MS, Desk, deskItems, nextAfter } from "./Desk";
import { Handover, handoverBlocks } from "./Handover";
import { useRecap } from "../../state/recap";

function session(id: string, patch: Partial<Session> = {}): Session {
  return { id, title: id.toUpperCase(), cwd: `/work/${id}`, provider: "claude", status: "idle", mode: "structured", archived: false, pinned: false, pending_count: 0, orchestrator_id: null,
    last_activity: "2026-12-18T10:00:00Z", created_at: "2026-12-18T09:00:00Z", workspace: "w", work_state: "idle", work_reason: { kind: "none" }, ...patch } as Session;
}
const failed = (id: string, since: string) => session(id, { work_state: "needs_you", work_reason: { kind: "failed", message: "boom" }, blocker: { kind: "failed", message: "boom" }, work_since: since });
const ready = (id: string, since: string) => session(id, { work_state: "review", work_reason: { kind: "result_ready" }, review: { turn_id: "t", since } });
const push = (id: string, patch: Partial<AirlockAction> = {}): AirlockAction => ({ id, session_id: "r1", leader_id: "r1", repo_root: "/work/api", cwd: "/work/api", kind: "push", source: "shim", argv: ["git", "push", "origin", "feat/x"],
  summary: "Push feat/x → origin", warnings: ["force_push"], fingerprint: "f1", status: "staged", staged_at: "2026-12-18T10:00:00Z", decided_at: null, decline_note: null, receipt: null,
  payload: { kind: "push", remote: "origin", remote_url: "https://github.com/acme/api.git", refs: [{ local_ref: "refs/heads/feat/x", remote_ref: "refs/heads/feat/x", old_sha: "a1b2c3d4", new_sha: "9f8e7d6c", force: true, commits: [{ sha: "9f8e7d6c", subject: "Add limiter" }], diff: { files: 4, added: 120, deleted: 8 } }] }, ...patch });

describe("the Desk's queue", () => {
  const n1 = failed("n1", "2026-12-18T08:00:00Z");
  const n2 = failed("n2", "2026-12-18T09:00:00Z");
  const r1 = ready("r1", "2026-12-18T07:00:00Z");
  it("is Needs you, then Ready, then Staged, and moves on in the same group, then the next", () => {
    const items = deskItems({ needs_you: [n1, n2], review: [r1] }, [push("a1")], { n1, n2, r1 });
    expect(items.map((i) => i.key)).toEqual(["s:n1", "s:n2", "s:r1", "a:a1"]);
    // n1 (at 0) was resolved: n2 is now first of Needs you.
    expect(nextAfter(items.filter((i) => i.key !== "s:n1"), "needs_you", 0)?.key).toBe("s:n2");
    // The last of Needs you resolved: Ready's first.
    expect(nextAfter(items.filter((i) => i.group !== "needs_you"), "needs_you", 1)?.key).toBe("s:r1");
  });

  it("takes in other computers' items after the shown computer's, in each group, with their computer", () => {
    const far = failed("far", "2026-12-18T06:00:00Z");
    const items = deskItems({ needs_you: [n1], review: [r1] }, [], { n1, r1 }, [{ computer: "mini", queues: { needs_you: [far], review: [] }, staged: [push("a9", { session_id: "far", leader_id: "far" })], sessions: { far } }]);
    expect(items.map((i) => [i.key, i.computer])).toEqual([["s:n1", undefined], ["c:mini:s:far", "mini"], ["s:r1", undefined], ["c:mini:a:a9", "mini"]]);
  });

  describe("on screen", () => {
    const markSeen = vi.fn(async (id: string) => session(id));
    beforeEach(() => {
      vi.useFakeTimers();
      Element.prototype.scrollIntoView = vi.fn();
      useResults.setState({ entries: {} });
      useWorkViews.setState({ airlock: {}, envelopes: {}, collisions: {} });
      useStore.setState({ client: { markSeen, workResult: () => new Promise(() => {}) } as unknown as RpcClient, sessions: { n1, n2, r1: { ...r1, attention: "done" } }, sessionOrder: ["n1", "n2", "r1"], workspaces: [], transcripts: {}, deskOpen: true, dialog: { kind: "none" } });
    });
    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    it("moves with j/k without marking seen at once, and leaves with Esc", () => {
      render(<Desk />);
      const desk = screen.getByRole("region", { name: "Desk" });
      expect(screen.getByText("2 need you · 1 ready · 0 staged")).toBeTruthy();
      fireEvent.keyDown(desk, { key: "j" });
      fireEvent.keyDown(desk, { key: "j" });
      expect(document.querySelector(".desk-row.on")?.getAttribute("data-desk-key")).toBe("s:r1");
      expect(markSeen).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(1000); });
      expect(markSeen).toHaveBeenCalledWith("r1");
      fireEvent.keyDown(desk, { key: "Escape" });
      expect(useStore.getState().deskOpen).toBe(false);
    });

    it("shows a resolved item for a moment, then the next one of its group", () => {
      render(<Desk />);
      act(() => useStore.setState({ sessions: { n2, r1 } }));
      expect(screen.getByRole("status").textContent).toContain("Done ✓");
      // The daemon's updates keep coming meanwhile: the next item still comes up.
      act(() => { vi.advanceTimersByTime(200); useStore.setState({ sessions: { n2: { ...n2 }, r1 } }); });
      act(() => { vi.advanceTimersByTime(DESK_NEXT_MS); });
      expect(document.querySelector(".desk-row.on")?.getAttribute("data-desk-key")).toBe("s:n2");
    });

    it("shows the open approval from the daemon when the history has none", async () => {
      const asks = session("q", { work_state: "needs_you", work_reason: { kind: "approval", title: "git push" }, pending_count: 1, status: "waiting_approval" });
      const approval = { id: "ap", session_id: "q", turn_id: null, item_id: null, kind: "command" as const, title: "git push", description: null, payload: { command: "git push origin main" }, options: ["accept" as const, "decline" as const], created_at: "" };
      const pending = vi.fn(async () => ({ approvals: [approval], inputs: [] }));
      useStore.setState({
        client: { markSeen, pending } as unknown as RpcClient,
        sessions: { q: asks },
        transcripts: { q: { loaded: true, loading: false, lastSeq: 0, turns: [], order: [], items: {}, approvals: {}, inputs: {}, notices: [], providerInfo: {} } },
      });
      render(<Desk />);
      await act(async () => { await Promise.resolve(); });
      expect(pending).toHaveBeenCalled();
      expect(document.querySelector(".desk-card [data-approval-id='ap']")).not.toBeNull();
      expect(screen.queryByText("Loading what it asks…")).toBeNull();
    });

    it("says when it is clear, with what is coming", () => {
      const later = session("l", { work_state: "later", work_reason: { kind: "later", until: "2026-12-19T09:00:00Z" }, later: { until: "2026-12-19T09:00:00Z", set_at: "" } });
      useStore.setState({ sessions: { l: later } });
      render(<Desk />);
      expect(screen.getByText("Desk is clear.")).toBeTruthy();
      expect(screen.getByText(/^Back .*: L$/)).toBeTruthy();
    });
  });
});

describe("a staged action", () => {
  const airlockConfirm = vi.fn(async () => push("a1", { status: "running" }));
  beforeEach(() => {
    vi.useFakeTimers();
    airlockConfirm.mockClear();
    useStore.setState({ client: { airlockConfirm } as unknown as RpcClient, sessions: { r1: ready("r1", "") } });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the exact command and its warnings, and runs only when held", async () => {
    render(<AirlockCard action={push("a1")} />);
    expect(screen.getByText("git push origin feat/x")).toBeTruthy();
    expect(screen.getByText(/FORCE push: overwrites the remote branch at a1b2c3d/)).toBeTruthy();
    const hold = screen.getByRole("button", { name: /Hold Enter to push/ });
    expect(hold.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.keyDown(hold, { key: "Enter" });
    act(() => { vi.advanceTimersByTime(400); });
    fireEvent.keyUp(hold, { key: "Enter" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(airlockConfirm).not.toHaveBeenCalled();
    fireEvent.keyDown(hold, { key: "Enter" });
    await act(async () => { vi.advanceTimersByTime(800); });
    expect(airlockConfirm).toHaveBeenCalledWith("a1", "f1");
  });

  it("offers only Decline and Copy command for what Aura cannot run, and says a diff it cannot read is unknown", () => {
    const manual = push("m1", { kind: "issue_write", argv: ["gh", "my-alias", "a b"], summary: "gh my-alias (Aura cannot run this)", warnings: [],
      payload: { kind: "issue_write", argv_summary: "gh my-alias", fields: { args: ["my-alias", "a b"], runnable: false } } });
    render(<AirlockCard action={manual} />);
    expect(screen.getByText(/Aura can't run this kind of command/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Hold Enter/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /View payload/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Decline/ })).toBeTruthy();
    expect(commandLine(manual.argv)).toBe("gh my-alias 'a b'");
    cleanup();
    render(<AirlockCard action={push("a2", { warnings: ["old_sha_unknown"] })} />);
    expect(screen.getByText("Diff unknown: can't read the remote")).toBeTruthy();
    expect(screen.queryByText(/4 files \+120/)).toBeNull();
  });

  it("cannot be confirmed once it changed: it is staged again", () => {
    render(<AirlockCard action={push("a1", { status: "stale" })} />);
    expect(screen.getByText(/Changed since it was staged/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Hold Enter/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Re-stage" })).toBeTruthy();
  });
});

it("hands over in blocks: judgement, ready, merged, failed", () => {
  const r: Recap = { since: "", needs_you: 2, review: 1, done: 1, merged: 1, failed: 1, entries: [
    { session_id: "a", title: "A", to: "needs_you", reason: { kind: "failed", message: "x" }, at: "" },
    { session_id: "b", title: "B", to: "needs_you", reason: { kind: "approval", title: "push" }, at: "" },
    { session_id: "c", title: "C", to: "review", reason: { kind: "result_ready" }, at: "" },
    { session_id: "d", title: "D", to: "done", reason: { kind: "merged", pr: { number: 7 } as never }, at: "" },
  ] };
  const b = handoverBlocks(r);
  expect([b.judgement.length, b.ready.length, b.merged.length, b.failed.length]).toEqual([2, 1, 1, 1]);
});

it("says how many turns are unpriced when the total is only a floor, with a link to the prices", async () => {
  const summary = vi.fn(async () => ({ totals: { unpricedTurns: 2 } }));
  useStore.setState({ client: { call: summary, state: "open" } as unknown as RpcClient, computer: "local", sessions: {}, dialog: { kind: "none" } });
  useRecap.setState({ shown: { kind: "handover", shownAt: "", computerOf: {}, recap: { since: new Date(Date.now() - 5 * 3_600_000).toISOString(), needs_you: 0, review: 1, done: 0, merged: 0, failed: 0, entries: [],
    spend_usd: null, active_minutes: 3, running: [], airlock_staged: 0, envelopes_warned: [], spend_by_session: [{ session_id: "a", title: "A", cost_usd: 0.07, estimated: false }] } } });
  render(<Handover />);
  await act(async () => { await Promise.resolve(); });
  expect(document.querySelector(".handover-big")?.textContent).toBe("at least $0.070 · 2 turns unpriced — set prices in Settings → Usage");
  fireEvent.click(screen.getByRole("button", { name: "set prices in Settings → Usage" }));
  expect(useStore.getState().dialog).toEqual({ kind: "settings", tab: "usage" });
  cleanup();
  useRecap.setState({ shown: null });
});
