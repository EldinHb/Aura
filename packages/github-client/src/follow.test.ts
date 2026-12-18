import { expect, it } from "vitest";
import { wakes, WAKE_EVENTS } from "./follow";

it("wakes by the session's choice, else the global one, else Aura's default", () => {
  expect(wakes("checks_failed", {}, {})).toBe(true);
  expect(wakes("checks_passed", {}, {})).toBe(false);
  expect(wakes("checks_passed", {}, { checks_passed: true })).toBe(true);
  expect(wakes("checks_passed", { checks_passed: false }, { checks_passed: true })).toBe(false);
  expect(WAKE_EVENTS.filter((e) => !e.wake).map((e) => e.key)).toEqual(["closed", "checks_passed", "review_requests", "draft"]);
  // A merge is noted, not a reason to wake the agent (Aura marks the work done).
  expect(wakes("closed", {}, {})).toBe(false);
});
