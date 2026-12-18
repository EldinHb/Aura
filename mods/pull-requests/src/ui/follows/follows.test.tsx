// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "../test/rtl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFakeCtx, type FakeCtx } from "../test/ctx";
import { resetStores } from "../test/reset";
import { WakeDefaults } from "../SettingsTab";
import { SessionPrEvents, type FeedEntry, type FeedPr } from "./FeedSection";

vi.mock("../host", () => import("../test/host"));

const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const entry = (key: string, over: Partial<FeedEntry> = {}): FeedEntry => ({
  key, at: at(5), kind: "conversation", summary: `bob commented ${key}`, author: "bob", url: `https://github.com/o/r/pull/1#${key}`,
  delivery: "woken", reason: null, session: { id: "s", title: "Feature" }, delivered_at: at(4), ...over,
});
const feed = (entries: FeedEntry[], over: Partial<FeedPr> = {}): FeedPr => ({ id: "o/r#1", repo: "o/r", number: 1, title: "Add it", url: "https://github.com/o/r/pull/1", updated: at(1), entries, ...over });
const session = { id: "s", title: "Feature" } as any;

let fake: FakeCtx;
beforeEach(() => { resetStores(); fake = installFakeCtx(); });
afterEach(cleanup);

it("shows the session's PR events newest first, and loads them again when the feed changes", async () => {
  const list = [feed([
    entry("old", { delivery: "skipped", reason: "A bot's comment (CI and coverage reports)", session: null }),
    entry("new", { kind: "checks", summary: "Checks passed on abc1234", delivery: "quiet", reason: "Set to be noted quietly" }),
  ])];
  fake.rpc.mockImplementation(async (method: string, params: any) => (method === "follows.feed" && params.sessionId === "s" ? structuredClone(list) : []));
  render(<SessionPrEvents session={session} />);
  await screen.findByText("PR events");
  const rows = screen.getAllByRole("listitem").map((li) => li.textContent);
  expect(rows[0]).toContain("Checks passed on abc1234");
  expect(rows[0]).toContain("Noted quietly in “Feature” · Set to be noted quietly");
  expect(rows[1]).toContain("Skipped: A bot's comment");
  list[0] = feed([...list[0].entries, entry("newest", { summary: "alice requested changes" })]);
  act(() => fake.emit("follows.feed.changed", { prs: ["o/r#1"] }));
  await waitFor(() => expect(screen.getAllByRole("listitem")[0].textContent).toContain("alice requested changes"));
});

it("keeps the global wake-up rules in the followRules setting, storing only what differs from Aura's default", async () => {
  render(<WakeDefaults />);
  const passed = screen.getByLabelText("Checks passed") as HTMLSelectElement;
  expect(passed.value).toBe("quiet");
  expect((screen.getByLabelText("Checks failed") as HTMLSelectElement).value).toBe("wake");
  fireEvent.change(passed, { target: { value: "wake" } });
  expect(fake.settings).toHaveBeenLastCalledWith("followRules", ["checks_passed=wake"]);
  fireEvent.change(screen.getByLabelText("Merge conflicts"), { target: { value: "quiet" } });
  expect(fake.settings).toHaveBeenLastCalledWith("followRules", ["conflicts=quiet", "checks_passed=wake"]);
  fireEvent.change(passed, { target: { value: "quiet" } });
  expect(fake.settings).toHaveBeenLastCalledWith("followRules", ["conflicts=quiet"]);
});
