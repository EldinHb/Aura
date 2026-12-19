import { describe, expect, it } from "vitest";
import type { PrFact, Session, WorkReason, WorkState } from "../gen";
import { doneGroupOf, middleTruncate, queuePosition, reasonText, sortSection, testsText, workQueues } from "./work";
import { selectNeedsYouCount } from "./workQueue";

const NOW = Date.parse("2026-12-18T12:00:00Z");

function session(id: string, state: WorkState, reason: WorkReason, patch: Partial<Session> = {}): Session {
  return { id, title: id, status: "idle", pending_count: 0, archived: false, pinned: false, orchestrator_id: null, last_activity: "2026-12-18T11:00:00Z",
    work_state: state, work_reason: reason, ...patch } as Session;
}

const pr = (patch: Partial<PrFact> = {}): PrFact => ({ url: "u", repo: "acme/api", number: 318, title: "t", state: "open", checks: "pending", checks_passed: 2, checks_total: 5,
  review: "required", mergeable: null, merge_queued: false, head_sha: null, merge_commit: null, source: "pr-status", checked_at: "2026-12-18T11:55:00Z", ...patch });

describe("reason text", () => {
  const text = (state: WorkState, reason: WorkReason, patch: Partial<Session> = {}) => reasonText(session("s", state, reason, patch), {}, NOW);

  it("says what the user is to do, and why", () => {
    expect(text("needs_you", { kind: "approval", title: "rm -rf dist" })).toBe("Approve: rm -rf dist");
    expect(text("needs_you", { kind: "agent_stopped", stop_reason: "max_tokens" })).toBe("Stopped: hit max tokens");
    expect(text("needs_you", { kind: "worker_needs_you", worker_title: "Tester", count: 3 })).toBe("Tester needs you · 2 more");
    expect(text("needs_you", { kind: "pr_ready_to_merge", pr: pr() })).toBe("Merge #318 · checks passed");
    expect(text("waiting", { kind: "checks_pending", pr: pr() })).toBe("#318 · CI 2/5");
    expect(text("later", { kind: "later", until: null })).toBe("Parked");
    expect(text("done", { kind: "nothing_to_do" })).toBe("Ran · nothing to do");
    expect(text("idle", { kind: "none" })).toBe("");
  });

  it("marks pull request data older than 15 minutes with when it was checked", () => {
    expect(text("waiting", { kind: "reviewers_pending", pr: pr({ checked_at: "2026-12-18T11:00:00Z" }) })).toMatch(/^#318 · waiting for reviewers · checked \d/);
  });

  it("sums up a result: files, tests and outcome, or an answer", () => {
    const result = { turn_id: "t", iteration: 1, ended_at: "", outcome_line: "Added rate limiting", files: 3, added: 120, deleted: 8, files_truncated: false, tests_run: 2, tests_failed: 0, pr: null };
    expect(text("review", { kind: "result_ready" }, { result })).toBe("3 files +120 −8 · tests ✓ · Added rate limiting");
    expect(text("review", { kind: "result_ready" }, { result: { ...result, files: 0, added: 0, deleted: 0 } })).toBe("Answer ready · Added rate limiting");
    expect(text("review", { kind: "result_ready" }, { result: { ...result, files: 40, files_truncated: true, tests_run: 0 } })).toBe("40+ files +120 −8 · tests — none ran · Added rate limiting");
    expect(reasonText(session("o", "review", { kind: "delivered" }), { workers: 3 })).toBe("Feature delivered · 3 workers");
  });

  it("states tests in three ways", () => {
    expect(testsText({ tests_run: 0, tests_failed: 0 })).toBe("tests — none ran");
    expect(testsText({ tests_run: 3, tests_failed: 1 })).toBe("tests ✗ 1");
  });

  it("keeps the verb and the end of a long text", () => {
    const t = middleTruncate(`Answer: ${"x".repeat(100)} the end?`, 40);
    expect(t).toHaveLength(40);
    expect(t.startsWith("Answer: ")).toBe(true);
    expect(t.endsWith("the end?")).toBe(true);
  });
});

describe("section order and queues", () => {
  const failed = session("failed", "needs_you", { kind: "failed", message: "x" }, { work_since: "2026-12-18T08:00:00Z" });
  const asks = session("asks", "needs_you", { kind: "question", text: "Which?" }, { work_since: "2026-12-18T10:00:00Z" });
  const approve = session("approve", "needs_you", { kind: "approval", title: "push" }, { work_since: "2026-12-18T09:00:00Z" });
  const r1 = session("r1", "review", { kind: "result_ready" }, { review: { turn_id: "a", since: "2026-12-18T09:00:00Z" } });
  const r2 = session("r2", "review", { kind: "result_ready" }, { review: { turn_id: "b", since: "2026-12-18T07:00:00Z" } });

  it("puts approvals and questions first, then the oldest; Ready oldest first; Later soonest, parked last", () => {
    expect(sortSection("needs_you", [failed, asks, approve]).map((s) => s.id)).toEqual(["approve", "asks", "failed"]);
    expect(sortSection("review", [r1, r2]).map((s) => s.id)).toEqual(["r2", "r1"]);
    const parked = session("parked", "later", { kind: "later", until: null }, { later: { until: null, set_at: "" } });
    const soon = session("soon", "later", { kind: "later", until: "x" }, { later: { until: "2026-12-18T13:00:00Z", set_at: "" } });
    expect(sortSection("later", [parked, soon]).map((s) => s.id)).toEqual(["soon", "parked"]);
  });

  it("groups Done into today, the last 7 days and earlier", () => {
    const now = new Date(NOW);
    expect(doneGroupOf({ done_at: "2026-12-18T09:00:00Z" }, now)).toBe("today");
    expect(doneGroupOf({ done_at: "2026-12-15T09:00:00Z" }, now)).toBe("week");
    expect(doneGroupOf({ done_at: "2026-11-01T09:00:00Z" }, now)).toBe("older");
  });

  it("visits Needs you, then Review, each in its section order", () => {
    const queues = workQueues([failed, asks, approve, r1, r2].map((s) => ({ session: s, state: s.work_state! })));
    expect(queuePosition(queues, "asks")).toEqual({ queue: "needs_you", index: 1, total: 3 });
    expect(queuePosition(queues, "r1")).toEqual({ queue: "review", index: 1, total: 2 });
  });

  it("counts Needs you for the Dock badge, and nothing against an old daemon", () => {
    expect(selectNeedsYouCount({ sessions: { failed, asks, r1 } })).toBe(2);
    const old = { ...failed, work_state: undefined, work_reason: undefined };
    expect(selectNeedsYouCount({ sessions: { old } })).toBeNull();
  });
});
