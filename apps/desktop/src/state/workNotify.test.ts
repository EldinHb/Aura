import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event, Recap, Session } from "../gen";
import { recapCounts } from "../views/work/RecapStrip";
import { comebackKind, mergeRecaps, recapEmpty, STRIP_AFTER_MS } from "./recap";
import { activeText, spendText } from "../views/work/Handover";
import { useStore } from "./store";
import { handleWorkChanged, resetWorkNotifyForTests, workNotification } from "./workNotify";
import { parseWorkSetting, useWorkSettings, workSettingsDefaults } from "./workSettings";

const notify = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../lib/notify", () => ({ desktopNotify: notify, onNotificationClick: () => () => {} }));
vi.mock("../lib/sound", () => ({ playSound: vi.fn() }));

type WorkChanged = Extract<Event, { type: "work_changed" }>;
const change = (patch: Partial<WorkChanged>): WorkChanged => ({ type: "work_changed", session_id: "s", leader_id: "s", from: "working", to: "review", reason: { kind: "result_ready" }, at: "", notify: true, ...patch });
const session = { id: "s", title: "Rate limiting", pending_count: 0, result: null } as unknown as Session;
const on = { "notify.needs_you": true, "notify.review": true, "notify.failed": true, "notify.merged": false };

describe("work notifications", () => {
  it("say what the user is to do, each kind behind its own setting", () => {
    expect(workNotification(change({ to: "needs_you", reason: { kind: "question", text: "Which key?" } }), session, on)).toEqual({ title: "Rate limiting", body: "Which key?", sound: "attention" });
    // A failure notifies by notify.failed, not notify.needs_you (bug 3).
    const failed = change({ to: "needs_you", reason: { kind: "failed", message: "tests broke" } });
    expect(workNotification(failed, session, { ...on, "notify.needs_you": false })?.body).toBe("Failed: tests broke");
    expect(workNotification(failed, session, { ...on, "notify.failed": false })).toBeNull();
    expect(workNotification(change({}), session, { ...on, "notify.review": false })).toBeNull();
    const merged = change({ to: "done", reason: { kind: "merged", pr: { number: 318 } as never } });
    expect(workNotification(merged, session, on)).toBeNull();
    expect(workNotification(merged, session, { ...on, "notify.merged": true })?.body).toBe("Merged #318");
  });

  describe("in the app", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      notify.mockClear();
      resetWorkNotifyForTests();
      useWorkSettings.setState(workSettingsDefaults);
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      useStore.setState({ sessions: { s: session, t: { ...session, id: "t", title: "Docs" }, u: { ...session, id: "u", title: "Shell" } }, selectedId: null, modView: null, dialog: { kind: "none" }, toasts: [] });
      useStore.getState().setSettings({ notifications: true });
    });
    afterEach(() => vi.useRealTimers());

    it("opens the session at its card, stays quiet for the session on screen, and groups a burst of results", () => {
      handleWorkChanged(change({ to: "needs_you", reason: { kind: "approval", title: "git push" } }), 0);
      expect(notify).toHaveBeenLastCalledWith("Rate limiting", "Approve: git push", { kind: "session", session_id: "s", card: "pending" });
      vi.mocked(document.hasFocus).mockReturnValue(true);
      useStore.setState({ selectedId: "s" });
      handleWorkChanged(change({}), 1000);
      expect(notify).toHaveBeenCalledTimes(1);
      vi.mocked(document.hasFocus).mockReturnValue(false);
      notify.mockClear();
      handleWorkChanged(change({}), 2000);
      handleWorkChanged(change({ session_id: "t", leader_id: "t" }), 3000);
      handleWorkChanged(change({ session_id: "u", leader_id: "u" }), 4000);
      handleWorkChanged(change({ session_id: "s" }), 5000);
      expect(notify).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(3000);
      expect(notify).toHaveBeenLastCalledWith("Aura", "2 sessions ready for review");
    });

    it("always offers to clean up after a merge", () => {
      handleWorkChanged(change({ to: "done", notify: true, reason: { kind: "merged", pr: { number: 318 } as never } }), 0);
      expect(notify).not.toHaveBeenCalled();
      const toast = useStore.getState().toasts.at(-1)!;
      expect(toast.message).toBe("PR #318 merged. Clean up the worktree and branch?");
      expect(toast.actions?.map((a) => a.label)).toEqual(["Clean up", "Keep"]);
    });
  });
});

describe("coming back", () => {
  it("shows the strip after 30 minutes and the Handover screen past its hours", () => {
    expect(comebackKind(STRIP_AFTER_MS - 1, 3)).toBeNull();
    expect(comebackKind(2 * 3_600_000, 3)).toBe("strip");
    expect(comebackKind(4 * 3_600_000, 3)).toBe("handover");
    expect(comebackKind(40 * 3_600_000, 0)).toBe("strip");
  });

  it("adds up every computer's recap, and knows which computer each entry is on", () => {
    const one = (n: number, spend: number | null): Recap => ({ since: "", needs_you: n, review: 0, done: 0, merged: 0, failed: 0, spend_usd: spend, active_minutes: 10, running: [], airlock_staged: 1, envelopes_warned: [],
      entries: [{ session_id: `s${n}`, title: "", to: "needs_you", reason: { kind: "none" }, at: `2026-12-18T0${n}:00:00Z` }] });
    const { recap, computerOf } = mergeRecaps([{ computer: "local", recap: one(1, 2) }, { computer: "mini", recap: one(2, 3) }], "since");
    expect([recap.needs_you, recap.spend_usd, recap.active_minutes, recap.airlock_staged]).toEqual([3, 5, 20, 2]);
    expect(recap.entries.map((e) => e.session_id)).toEqual(["s2", "s1"]);
    expect(computerOf).toEqual({ s1: "local", s2: "mini" });
    expect(mergeRecaps([{ computer: "local", recap: one(1, 2) }, { computer: "mini", recap: one(2, null) }], "").recap.spend_usd).toBeNull();
  });

  it("shows the strip only with a count, and the Handover screen with anything to say; spend at least what is known", () => {
    const idleOnly: Recap = { since: "", needs_you: 0, review: 0, done: 0, merged: 0, failed: 0, entries: [{ session_id: "a", title: "A", to: "idle", reason: { kind: "none" }, at: "" }],
      spend_usd: null, active_minutes: 0, running: [], airlock_staged: 0, envelopes_warned: [], spend_by_session: [{ session_id: "a", title: "A", cost_usd: 0.05, estimated: false }, { session_id: "b", title: "B", cost_usd: 0.02, estimated: false }] };
    expect(recapEmpty(idleOnly, "strip")).toBe(true);
    expect(recapEmpty(idleOnly, "handover")).toBe(false);
    expect(recapEmpty({ ...idleOnly, review: 1 }, "strip")).toBe(false);
    expect(spendText(idleOnly)).toBe("at least $0.070");
    expect(spendText({ ...idleOnly, spend_by_session: [] })).toBe("Cost unknown");
    expect(spendText({ ...idleOnly, spend_usd: 7.42 })).toBe("$7.42");
    expect([activeText(0), activeText(0.4), activeText(1.2), activeText(184)]).toEqual(["no active time", "under a minute active", "1 active minute", "184 active minutes"]);
  });

  it("counts by state, merged PRs by number", () => {
    const r: Recap = { since: "", needs_you: 1, review: 2, done: 2, merged: 1, failed: 1, entries: [
      { session_id: "a", title: "A", to: "needs_you", reason: { kind: "failed", message: "x" }, at: "" },
      { session_id: "b", title: "B", to: "review", reason: { kind: "result_ready" }, at: "" },
      { session_id: "c", title: "C", to: "review", reason: { kind: "result_ready" }, at: "" },
      { session_id: "d", title: "D", to: "done", reason: { kind: "merged", pr: { number: 12 } as never }, at: "" },
      { session_id: "e", title: "E", to: "done", reason: { kind: "accepted" }, at: "" },
    ] };
    expect(recapCounts(r).map((c) => [c.word, c.n, c.ids])).toEqual([["need you", 1, ["a"]], ["ready", 2, ["b", "c"]], ["merged", 1, ["d"]], ["done", 1, ["e"]], ["failed", 1, ["a"]]]);
    expect(recapCounts(r).find((c) => c.key === "merged")?.title).toBe("#12");
  });
});

it("reads work settings as their types, falling back on what the daemon could not have stored", () => {
  expect(parseWorkSetting("notify.merged", "true")).toBe(true);
  expect(parseWorkSetting("work.done_archive_days", "0")).toBe(0);
  expect(parseWorkSetting("work.done_archive_days", "soon")).toBe(7);
  expect(parseWorkSetting("work.test_patterns", '["make check"]')).toEqual(["make check"]);
  expect(parseWorkSetting("work.test_patterns", null)).toContain("cargo test");
});
