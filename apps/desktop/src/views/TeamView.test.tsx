import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Feature, Meeting, MeetingTurn, Session } from "../gen";
import type { RpcClient } from "../lib/rpc";
import { useStore } from "../state/store";
import { setFeature, useFeatures } from "../state/features";
import { closeWorkerThreads, openTeam, reloadWorkerThreads, useWorkerThreads } from "../state/workerThreads";
import { OrchestratorTabs } from "./WorkerThreads";
import { TeamView } from "./TeamView";

const session = (id: string, patch: Partial<Session> = {}): Session =>
  ({ id, title: id, cwd: "/work", provider: "claude", status: "idle", mode: "structured", archived: false, created_at: "2026-10-29T00:00:00Z", model: "opus", effort: "high", orchestrator: false, orchestrator_id: "owner", feature_owner: false, ...patch }) as Session;

const meeting = (patch: Partial<Meeting> = {}): Meeting => ({
  id: "m1",
  topic: "Default theme",
  agenda: "System or dark first?",
  context: "",
  attendees: [
    { worker_id: "ux", name: "UX designer", role: "Designs flows", guest: false, status: "answered", answer: "Follow the system.", missing: null, answered_at: "" },
    { worker_id: "qa", name: "Tester", role: "", guest: true, status: "missing", answer: null, missing: "its agent stopped: crashed", answered_at: null },
  ],
  status: "incomplete",
  decision_ids: ["d1"],
  started_at: "",
  deadline: "",
  ended_at: "",
  delivered: true,
  mode: "written",
  round: 0,
  max_rounds: 0,
  turn_words: 0,
  turns: [],
  outcome: null,
  timeout_minutes: 0,
  left: [],
  ...patch,
});

const feature = (patch: Partial<Feature> = {}): Feature => ({
  owner_id: "owner",
  goal: "Dark mode for the settings",
  status: "in_progress",
  autonomy: { level: "autonomous", checkpoints: [] },
  meeting_mode: null,
  team: [
    { worker_id: "ux", specialist_id: "ux-designer", name: "UX designer", role: "Designs flows", instructions: "", hired_at: "", meeting: null },
    { worker_id: "qa", specialist_id: "tester", name: "Tester", role: "", instructions: "", hired_at: "", meeting: "m1" },
    { worker_id: "gone", specialist_id: null, name: "Scout", role: "", instructions: "", hired_at: "", meeting: null },
  ],
  decisions: [{ id: "d1", decision: "Follow the system theme", rationale: "Design wants it", decided_by: "owner", question_id: null, meeting_id: "m1", at: "" }],
  questions: [],
  checkpoints: [],
  suggestions: [],
  meetings: [meeting()],
  one_on_ones: [
    { id: "a1", from_id: "qa", from_name: "Tester", to_id: "owner", to_name: "Owner", to_owner: true, question: "Is high contrast in scope?", answer: null, error: null, status: "open", asked_at: "", answered_at: null, sent: true, delivered: false },
    { id: "a2", from_id: "ux", from_name: "UX designer", to_id: "qa", to_name: "Tester", to_owner: false, question: "Which browsers?", answer: "Chrome and Safari.", error: null, status: "answered", asked_at: "", answered_at: "", sent: true, delivered: true },
  ],
  report: null,
  created_at: "",
  updated_at: "",
  counters: {},
  ...patch,
});

const saved = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k), clear: () => saved.clear() } });

beforeEach(() => {
  localStorage.clear();
  reloadWorkerThreads();
  useFeatures.setState({ features: {} });
  const sessions = [session("owner", { title: "Owner", orchestrator: true, feature_owner: true, orchestrator_id: null }), session("ux", { title: "UX designer" }), session("qa", { title: "Tester", status: "running" }), session("lead", { orchestrator: true, orchestrator_id: null })];
  useStore.setState({ sessions: Object.fromEntries(sessions.map((s) => [s.id, s])), sessionOrder: sessions.map((s) => s.id), selectedId: "owner", providers: [], client: null });
});
afterEach(cleanup);

it("is a tab of feature owners only, opened by the user and remembered", () => {
  const { unmount } = render(<OrchestratorTabs orchestratorId="lead" />);
  expect(screen.queryByRole("tab", { name: "Team" })).toBeNull();
  unmount();
  render(<OrchestratorTabs orchestratorId="owner" />);
  const tab = screen.getByRole("tab", { name: "Team" });
  expect(tab.getAttribute("aria-selected")).toBe("false");
  expect(tab.getAttribute("data-command")).toBe("orchestrator.team");
  fireEvent.click(tab);
  expect(useWorkerThreads.getState().views.owner).toEqual({ tab: "team" });
  expect(screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected")).toBe("true");
  // Saved across restarts, like the Workers tab.
  reloadWorkerThreads();
  expect(useWorkerThreads.getState().views.owner.tab).toBe("team");
  closeWorkerThreads("owner");
  expect(useWorkerThreads.getState().views.owner.tab).toBe("chat");
});

it("opens on the meeting it was opened from", () => {
  openTeam("owner", "m1");
  expect(useWorkerThreads.getState().views.owner).toEqual({ tab: "team", meeting: "m1" });
  localStorage.setItem("aura.worker-threads.v1", JSON.stringify({ a: { tab: "team", meeting: 3 }, b: { tab: "nope" }, c: { tab: "team", meeting: "m2" } }));
  reloadWorkerThreads();
  expect(useWorkerThreads.getState().views).toEqual({ c: { tab: "team", meeting: "m2" } });
});

it("shows the feature, its members, meetings, one-on-ones and decisions", () => {
  setFeature(feature());
  const { container } = render(<TeamView ownerId="owner" />);
  expect(screen.getByText("Dark mode for the settings")).toBeTruthy();
  expect(screen.getByText(/autonomy: autonomous/)).toBeTruthy();

  // Members with their role, agent and status; the deleted one cannot be opened.
  const members = [...container.querySelectorAll<HTMLElement>(".team-member")];
  expect(members).toHaveLength(3);
  expect(within(members[0]).getByText(/Designs flows · Claude Code · opus · high|Designs flows · claude · opus · high/)).toBeTruthy();
  expect(within(members[1]).getByText("guest of m1")).toBeTruthy();
  expect(within(members[1]).getByText("working")).toBeTruthy();
  expect(within(members[2]).getByText("deleted")).toBeTruthy();
  expect(within(members[2]).queryByRole("button")).toBeNull();
  fireEvent.click(within(members[0]).getByRole("button", { name: /Open/ }));
  expect(useStore.getState().selectedId).toBe("ux");

  // The latest meeting is open: the question, every contribution and the outcome.
  expect(screen.getByText("held · 1 missing · UX designer, Tester")).toBeTruthy();
  expect(screen.getByText("System or dark first?")).toBeTruthy();
  expect(screen.getByText("Follow the system.")).toBeTruthy();
  expect(screen.getByText("its agent stopped: crashed")).toBeTruthy();
  expect(screen.getAllByText("Follow the system theme")).toHaveLength(2);

  // An open one-on-one shows its question; an answered one folds until opened.
  expect(screen.getByText("Tester → Owner (owner)")).toBeTruthy();
  expect(screen.queryByText("Chrome and Safari.")).toBeNull();
  fireEvent.click(screen.getByText("UX designer → Tester"));
  expect(screen.getByText("Chrome and Safari.")).toBeTruthy();

  // Decisions say who made them and what meeting they came out of.
  expect(screen.getByText("from m1")).toBeTruthy();
  expect(screen.getByText("owner")).toBeTruthy();
});

it("waits for the feature and leaves out what a feature has not had", () => {
  const { unmount } = render(<TeamView ownerId="owner" />);
  expect(screen.getByText("Loading the feature…")).toBeTruthy();
  unmount();
  // From a daemon that predates meetings.
  const old = feature({ team: [], decisions: [] }) as Partial<Feature>;
  delete old.meetings;
  delete old.one_on_ones;
  setFeature(old as Feature);
  render(<TeamView ownerId="owner" />);
  expect(screen.getByText(/Nobody yet/)).toBeTruthy();
  expect(screen.getByText("None recorded yet.")).toBeTruthy();
  expect(screen.queryByText(/Meetings/)).toBeNull();
  expect(screen.queryByText(/One-on-ones/)).toBeNull();
});

const turn = (round: number, worker: string, name: string, patch: Partial<MeetingTurn> = {}): MeetingTurn => ({ round, worker_id: worker, name, role: "", chair: false, status: "answered", text: `${name} says ${round}`, missing: null, at: "", ...patch });

it("threads a live meeting round by round, with the chair's steer", () => {
  const live = meeting({
    id: "m2",
    topic: "Contrast",
    decision_ids: [],
    mode: "live",
    round: 2,
    max_rounds: 3,
    turn_words: 120,
    status: "collecting",
    turns: [
      turn(1, "ux", "UX designer"),
      turn(1, "qa", "Tester"),
      turn(2, "owner", "Owner", { chair: true, text: "Settle the code blocks" }),
      turn(2, "ux", "UX designer"),
      turn(2, "qa", "Tester", { status: "asked", text: null }),
    ],
  });
  setFeature(feature({ meetings: [meeting(), live] }));
  const { container } = render(<TeamView ownerId="owner" />);
  expect(container.querySelector(".team-entry.meeting .chip.accent")?.textContent).toBe("live");
  expect(screen.getByText("round 2 of 3 · Tester speaking · UX designer, Tester")).toBeTruthy();
  const thread = screen.getByLabelText("Thread of Contrast");
  expect([...thread.querySelectorAll(".team-label")].map((l) => l.textContent)).toEqual(["Round 1 of 3", "Round 2 of 3"]);
  const entries = [...thread.querySelectorAll<HTMLElement>(".team-contribution")];
  expect(entries.map((e) => e.className.replace("team-contribution ", ""))).toEqual(["answered", "answered", "chair", "answered", "asked"]);
  expect(within(entries[2]).getByText("Settle the code blocks")).toBeTruthy();
  expect(within(entries[2]).getByText("chair")).toBeTruthy();
  expect(within(entries[4]).getByText("speaking")).toBeTruthy();
  expect(screen.getByText("The round is under way.")).toBeTruthy();
  // The written meeting still lists its answers as before.
  expect(container.querySelectorAll(".team-entry.meeting")).toHaveLength(2);
});

it("shows a live meeting's outcome and how the feature's meetings are held", async () => {
  const setFeatureMeetingMode = vi.fn(async () => ({}) as Feature);
  const meetingSettings = vi.fn(async () => ({ mode: "written", max_rounds: 2, turn_words: 150 }));
  useStore.setState({ client: { autonomy: async () => ({ level: "autonomous", checkpoints: [] }), meetingSettings, setFeatureMeetingMode } as unknown as RpcClient });
  setFeature(feature({ decisions: [], meetings: [meeting({ mode: "live", round: 1, max_rounds: 2, status: "complete", outcome: "Moon icon, top right", turns: [turn(1, "ux", "UX designer")] })] }));
  render(<TeamView ownerId="owner" />);
  expect(screen.getByText("Moon icon, top right")).toBeTruthy();
  expect(screen.getByText("held · 1 round · UX designer, Tester")).toBeTruthy();
  const picker = screen.getByLabelText("Meetings") as HTMLSelectElement;
  await waitFor(() => expect(within(picker).getByText("written (setting)")).toBeTruthy());
  fireEvent.change(picker, { target: { value: "live" } });
  await waitFor(() => expect(setFeatureMeetingMode).toHaveBeenCalledWith("owner", "live"));
  fireEvent.change(picker, { target: { value: "setting" } });
  await waitFor(() => expect(setFeatureMeetingMode).toHaveBeenCalledWith("owner", null));
});

it("shows what the feature cost: the total and each session, deleted and unpriced ones marked", async () => {
  const totals = (cost: number, unpriced = 0) => ({ turns: 2, inputTokens: 1200, outputTokens: 300, cachedInputTokens: 5000, cacheWriteTokens: 0, costUsd: cost, estimatedCostUsd: 0, unpricedTurns: unpriced });
  const call = vi.fn().mockResolvedValue({
    featureId: "owner", title: "Owner", totals: totals(4.5, 1),
    sessions: [
      { sessionId: "owner", title: "Owner", owner: true, deleted: false, agent: "claude", model: "claude-opus-5-5", effort: "high", totals: totals(3), unknownPrice: false },
      { sessionId: "ux", title: "UX designer", owner: false, deleted: false, agent: "claude", model: "mystery-1", effort: null, totals: totals(0, 1), unknownPrice: true },
      { sessionId: "old", title: "Scout", owner: false, deleted: true, agent: null, model: null, effort: null, totals: totals(1.5), unknownPrice: false },
    ],
  });
  useStore.setState({ client: { call, autonomy: async () => ({ level: "autonomous", checkpoints: [] }), meetingSettings: async () => ({ mode: "written" }) } as unknown as RpcClient });
  setFeature(feature());
  const { container } = render(<TeamView ownerId="owner" />);
  await waitFor(() => expect(call).toHaveBeenCalledWith("feature.cost", { id: "owner" }));
  expect((await screen.findByLabelText("Total cost")).textContent).toBe("$4.50 + unknown price");
  const rows = [...container.querySelectorAll<HTMLElement>(".team-cost-table tbody tr")];
  expect(rows).toHaveLength(3);
  expect(within(rows[0]).getByText("claude · claude-opus-5-5 · high")).toBeTruthy();
  expect(within(rows[0]).getByText("$3.00")).toBeTruthy();
  expect(within(rows[1]).getByText("unknown price")).toBeTruthy();
  expect(within(rows[2]).getByText(/deleted/)).toBeTruthy();
  expect(within(rows[2]).queryByRole("button")).toBeNull();
});

it("refreshes the cost when a turn of the owner or a worker ends, once per burst", async () => {
  {
    const totals = (cost: number) => ({ turns: 1, inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, costUsd: cost, estimatedCostUsd: 0, unpricedTurns: 0 });
    const call = vi.fn()
      .mockResolvedValueOnce({ featureId: "owner", title: "Owner", totals: totals(1), sessions: [] })
      .mockResolvedValue({ featureId: "owner", title: "Owner", totals: totals(3), sessions: [] });
    let emit: (ev: unknown) => void = () => {};
    const onEvent = vi.fn((fn: (ev: unknown) => void) => { emit = fn; return () => {}; });
    useStore.setState({ client: { call, onEvent, autonomy: async () => ({ level: "autonomous", checkpoints: [] }), meetingSettings: async () => ({ mode: "written" }) } as unknown as RpcClient });
    setFeature(feature());
    render(<TeamView ownerId="owner" />);
    await waitFor(() => expect(screen.getByLabelText("Total cost").textContent).toBe("$1.00"));
    expect(call).toHaveBeenCalledTimes(1);
    // Not a member of this feature: ignored.
    emit({ type: "turn_completed", session_id: "lead" });
    await new Promise((r) => setTimeout(r, 450));
    expect(call).toHaveBeenCalledTimes(1);
    // A worker's turns, in a burst: one more fetch.
    emit({ type: "turn_completed", session_id: "ux" });
    emit({ type: "turn_completed", session_id: "owner" });
    await new Promise((r) => setTimeout(r, 450));
    expect(call).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByLabelText("Total cost").textContent).toBe("$3.00"));
  }
});

it("also refreshes for a nested worker that appeared after the last fetch", async () => {
  const totals = (cost: number) => ({ turns: 1, inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, costUsd: cost, estimatedCostUsd: 0, unpricedTurns: 0 });
  const call = vi.fn().mockResolvedValue({ featureId: "owner", title: "Owner", totals: totals(1), sessions: [] });
  let emit: (ev: unknown) => void = () => {};
  useStore.setState({ client: { call, onEvent: (fn: (ev: unknown) => void) => { emit = fn; return () => {}; }, autonomy: async () => ({ level: "autonomous", checkpoints: [] }), meetingSettings: async () => ({ mode: "written" }) } as unknown as RpcClient });
  setFeature(feature());
  render(<TeamView ownerId="owner" />);
  await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
  // A worker of a worker, started with the Team tab open.
  const grandchild = session("deep", { orchestrator_id: "ux" });
  await act(async () => { useStore.setState((st) => ({ sessions: { ...st.sessions, deep: grandchild } })); });
  emit({ type: "turn_completed", session_id: "deep" });
  await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
});
