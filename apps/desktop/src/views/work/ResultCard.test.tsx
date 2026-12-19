import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResultSummary, Session, TurnResult } from "../../gen";
import type { RpcClient } from "../../lib/rpc";
import { useStore } from "../../state/store";
import { useResults } from "../../state/results";
import { laterChoices } from "../../components/dialogs/LaterDialog";
import { fixBrief } from "./fix";
import { ResultCard } from "./ResultCard";
import { resultLines } from "./resultModel";
import { RpcError } from "../../lib/rpc";
import { acceptWork, forceReason, reviewWhatsThere } from "../../state/workQueue";

const summary: ResultSummary = { turn_id: "t1", iteration: 2, ended_at: "2026-12-18T10:00:00Z", outcome_line: "Added rate limiting", files: 3, added: 120, deleted: 8, files_truncated: false, tests_run: 0, tests_failed: 0, pr: null };

function full(patch: Partial<TurnResult> = {}): TurnResult {
  return { summary, outcome: "Added rate limiting to the API.", outcome_item_id: "m1", duration_ms: 252_000, cost_usd: 0.41, head_before: null, head_after: null, commits: 2, pushed: true, branch: "feat/rate-limit",
    file_stats: [{ path: "src/rateLimit.ts", added: 96, deleted: 0 }, { path: "src/server.ts", added: 4, deleted: 2 }, { path: "README.md", added: 20, deleted: 6 }],
    since_review: null, tests: [], prs: [], workers: [], delivery: null, proof: null, ...patch };
}

function session(patch: Partial<Session> = {}): Session {
  return { id: "s", title: "Rate limiting", cwd: "/work/api", provider: "claude", status: "idle", mode: "structured", archived: false, pinned: false, pending_count: 0, orchestrator_id: null, folderless: false,
    last_activity: "2026-12-18T10:00:00Z", created_at: "2026-12-18T09:00:00Z", work_state: "review", work_reason: { kind: "result_ready" }, result: summary, iteration: 2, ...patch } as Session;
}

describe("result lines", () => {
  it("leaves out what has no data, always says whether tests ran, and marks gaps", () => {
    const lines = resultLines(summary, full(), { folderless: false, loading: false });
    expect(lines.map((l) => l.key)).toEqual(["files", "tests", "git"]);
    expect(lines[0].text).toBe("3 changed +120 −8   rateLimit.ts +96 −0 · README.md +20 −6 · server.ts +4 −2");
    expect(lines[1]).toEqual({ key: "tests", label: "Tests", text: "— none ran", gap: true });
    expect(lines[2].text).toBe("⎇ feat/rate-limit · 2 commits · pushed");
    expect(resultLines(summary, null, { folderless: false, loading: true })[0].text).toBe("3 changed +120 −8   Counting changes…");
    expect(resultLines({ ...summary, files_truncated: true }, null, { folderless: false, loading: false })[0].text).toBe("3+ files changed +120 −8");
    expect(resultLines(summary, full(), { folderless: true, loading: false }).map((l) => l.key)).toEqual(["tests"]);
  });

  it("shows test evidence from the Proof", () => {
    const proof = { criteria: [], gaps: [], critic: { status: "off" as const, error: null, findings: [], cost_usd: null },
      evidence: [{ kind: "failed_then_passed" as const, command: "pnpm test", exit_code: 0, item_id: "c2", before_item_id: "c1" }, { kind: "fails" as const, command: "cargo test", exit_code: 101, item_id: "c3", before_item_id: null }] };
    const tests = resultLines(summary, full({ proof }), { folderless: false, loading: false }).find((l) => l.key === "tests")!;
    expect(tests.text).toBe("✓ pnpm test failed before, passes now · ✗ cargo test fails (exit 101)");
    expect(tests.gap).toBe(true);
  });
});

describe("Later and Fix", () => {
  it("offers this evening only until 17:00, and next Monday from any day", () => {
    const wed = laterChoices(new Date(2026, 11, 16, 10, 0));
    expect(wed.map((c) => c.id)).toEqual(["hour", "evening", "tomorrow", "monday", "forever"]);
    expect(wed.find((c) => c.id === "monday")!.until!.getDate()).toBe(21);
    const late = laterChoices(new Date(2026, 11, 21, 17, 30));
    expect(late.map((c) => c.id)).not.toContain("evening");
    expect(late.find((c) => c.id === "monday")!.until!.getDate()).toBe(28);
    expect(late.find((c) => c.id === "forever")!.until).toBeNull();
  });

  it("briefs a fix of merged work with the task, the outcome, the PR and the files", () => {
    const pr = { url: "https://github.com/acme/api/pull/318", number: 318 } as never;
    const brief = fixBrief(session(), "Add rate limiting to /login", full(), pr);
    expect(brief).toContain("The original task:\nAdd rate limiting to /login");
    expect(brief).toContain("What it did:\nAdded rate limiting to the API.");
    expect(brief).toContain("#318 (https://github.com/acme/api/pull/318) is merged");
    expect(brief).toContain("- src/server.ts");
  });
});

describe("the card", () => {
  const workAccept = vi.fn(async () => session({ work_state: "done", work_reason: { kind: "accepted" } }));
  beforeEach(() => {
    workAccept.mockClear();
    useResults.setState({ entries: { "s:t1": { status: "ok", result: full() } } });
    useStore.setState({ client: { workAccept } as unknown as RpcClient, sessions: { s: session() }, sessionOrder: ["s"], dialog: { kind: "none" }, toasts: [] });
  });
  afterEach(cleanup);

  it("puts Accept first for the keyboard, and keeps it off while a question is open", () => {
    render(<ResultCard session={session()} place="transcript" />);
    const buttons = [...document.querySelectorAll(".result-actions button, .result-actions a")].map((b) => b.textContent?.replace(/\s+/g, " ").trim());
    expect(buttons.slice(0, 5)).toEqual([expect.stringMatching(/^Accept/), "Ask about this", expect.stringMatching(/^Later ▾/), expect.stringMatching(/^Fix…/), expect.stringMatching(/^Diff/)]);
    expect(screen.getByText("Result · iteration 2 · 4m12s · $0.410")).toBeTruthy();
    cleanup();
    render(<ResultCard session={session({ pending_count: 1, status: "waiting_input" })} place="inspector" />);
    const accept = screen.getByRole("button", { name: /^Accept/ });
    expect(accept).toHaveProperty("disabled", true);
    expect(accept.getAttribute("title")).toBe("Answer the open question first.");
  });

  it("asks before accepting with a serious gap, and stores the gaps it was accepted with", async () => {
    const s = session({ result: { ...summary, gaps: ["sensitive_path", "no_tests_ran"] } });
    const proof = { criteria: [], evidence: [], critic: { status: "off" as const, error: null, findings: [], cost_usd: null },
      gaps: [{ kind: "sensitive_path" as const, paths: [".github/workflows/ci.yml"] }, { kind: "no_tests_ran" as const }] };
    useResults.setState({ entries: { "s:t1": { status: "ok", result: full({ proof }) } } });
    useStore.setState({ sessions: { s } });
    render(<ResultCard session={s} place="transcript" />);
    expect(screen.getByText(/Sensitive path touched: \.github\/workflows\/ci\.yml/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Accept/ }));
    const dialog = useStore.getState().dialog;
    expect(dialog.kind === "confirm" && dialog.title).toBe("Accept with 1 open gap?");
    expect(workAccept).not.toHaveBeenCalled();
    await act(async () => { if (dialog.kind === "confirm") dialog.onConfirm(); });
    // Confirmed serious gaps are sent as forced: the daemon refuses them otherwise.
    expect(workAccept).toHaveBeenCalledWith("s", { force: true, acknowledged_gaps: ["sensitive_path", "no_tests_ran"], checked_criteria: [] });
  });

  it("asks before accepting over a failed turn", () => {
    const s = session({ work_state: "needs_you", work_reason: { kind: "failed", message: "boom" }, blocker: { kind: "failed", message: "boom" } });
    useStore.setState({ sessions: { s } });
    render(<ResultCard session={s} place="transcript" />);
    fireEvent.click(screen.getByRole("button", { name: /^Accept/ }));
    const dialog = useStore.getState().dialog;
    expect(dialog.kind === "confirm" && dialog.message).toBe("The last turn failed. Accept anyway?");
  });

  it("asks before accepting what the daemon only accepts with force: a PR that needs the user, a used-up envelope", () => {
    const pr = session({ work_state: "needs_you", work_reason: { kind: "pr_checks_failing", pr: { number: 318, checked_at: new Date().toISOString() } as never } });
    expect(forceReason(pr)).toBe("Its pull request needs you (#318 checks failing). Accept anyway?");
    expect(forceReason(session({ work_state: "needs_you", work_reason: { kind: "envelope_reached", measure: "usd", used: 5.02, cap: 5 } }))).toBe("Its envelope is used up. Accept what is there anyway?");
    expect(forceReason(session({ work_state: "needs_you", work_reason: { kind: "approval", title: "x" } }))).toBeNull();
    expect(forceReason(session())).toBeNull();
  });

  it("shows a session that changed meanwhile as it is now, and says so", async () => {
    const now = session({ title: "Rate limiting (changed)" });
    const stale = vi.fn(async () => { throw new RpcError("it changed", -32000, { code: "stale" }); });
    useStore.setState({ client: { workAccept: stale, session: vi.fn(async () => now) } as unknown as RpcClient });
    await act(async () => { await acceptWork("s"); });
    expect(useStore.getState().sessions.s.title).toBe("Rate limiting (changed)");
    expect(useStore.getState().toasts.at(-1)?.message).toBe("It changed meanwhile: look again before accepting.");
  });

  it("reviews what is there, and says why it cannot", async () => {
    const ok = vi.fn(async () => session({ work_state: "review" }));
    useStore.setState({ client: { workResultFromLastTurn: ok } as unknown as RpcClient });
    await act(async () => { await reviewWhatsThere("s"); });
    expect(ok).toHaveBeenCalledWith("s");
    useStore.setState({ client: { workResultFromLastTurn: vi.fn(async () => { throw new RpcError("no", -32000, { code: "no_turn" }); }) } as unknown as RpcClient });
    await act(async () => { await reviewWhatsThere("s"); });
    expect(useStore.getState().toasts.at(-1)?.message).toBe("It has no finished turn to review yet.");
  });

  it("never counts a test run without an exit code as a pass", () => {
    const proof = { criteria: [], gaps: [], critic: { status: "off" as const, error: null, findings: [], cost_usd: null },
      evidence: [{ kind: "unknown" as const, command: "pnpm test", exit_code: null, item_id: "c9", before_item_id: null }] };
    const tests = resultLines(summary, full({ proof }), { folderless: false, loading: false }).find((l) => l.key === "tests")!;
    expect(tests).toMatchObject({ text: "? pnpm test — outcome unknown", gap: true });
  });

  it("waits for the Proof when the daemon is still checking, says so, and accepts once it is in", async () => {
    const pendingThenOk = vi.fn()
      .mockRejectedValueOnce(new RpcError("checking", -32000, { code: "proof_pending" }))
      .mockResolvedValueOnce(session({ work_state: "done", work_reason: { kind: "accepted" } }));
    useStore.setState({ client: { workAccept: pendingThenOk, workResult: vi.fn(async () => full()) } as unknown as RpcClient });
    render(<ResultCard session={session()} place="transcript" />);
    await act(async () => { await acceptWork("s"); });
    expect(screen.getByRole("button", { name: /Checking the result…/ })).toHaveProperty("disabled", true);
    await act(async () => { useStore.getState().applyEvent({ type: "result_updated", session_id: "s", turn_id: "t1" }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(pendingThenOk).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: /Checking the result…/ })).toBeNull();
  });

  it("says when it could not read the changes, with Retry", () => {
    useResults.setState({ entries: { "s:t1": { status: "error", error: "no_result" } } });
    render(<ResultCard session={session()} place="transcript" />);
    expect(screen.getByRole("alert").textContent).toContain("Couldn't read the changes: no_result.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
