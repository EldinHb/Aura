/**
 * Work states: whose move it is for a session (docs: target-flow-spec §1, §4).
 * The daemon derives `work_state` and `work_reason`; this module turns them
 * into what the sidebar, the Result card, the review queue and the Desk show:
 * section order and labels, row text, icons, ages and the queues themselves.
 * Pure functions over sessions, so every view shares one model.
 *
 * Against a daemon from before work states (no `work_state` on any session)
 * the state falls back to the old roll-up: waiting → needs_you, working,
 * idle; such a session has no reason beyond `none`.
 */
import type { PrFact, ResultSummary, Session, WorkReason, WorkState } from "../gen";
import type { SessionCategory } from "./forest";

/** The sidebar's work sections, top to bottom. */
export const WORK_STATES: WorkState[] = ["needs_you", "review", "working", "waiting", "later", "done", "idle"];

export const WORK_LABEL: Record<WorkState, string> = {
  needs_you: "Needs you",
  review: "Ready for review",
  working: "Working",
  waiting: "Waiting",
  later: "Later",
  done: "Done",
  idle: "Idle",
};

/** The state in a sentence ("{title}, {state word}, …"), for screen readers. */
export const WORK_WORD: Record<WorkState, string> = {
  needs_you: "needs you",
  review: "ready for review",
  working: "working",
  waiting: "waiting",
  later: "later",
  done: "done",
  idle: "idle",
};

/** What an empty section says; sections without one are hidden when empty. */
export const WORK_EMPTY: Partial<Record<WorkState, string>> = {
  needs_you: "Nothing needs you.",
  review: "Nothing to review. Finished work stays here until you accept it.",
};

/** Idle folds by default past this many rows; Done always does. */
export const IDLE_FOLD_AT = 5;

/** Whether a section starts folded when the user has not folded or unfolded it. */
export function foldedByDefault(state: WorkState, rows: number): boolean {
  return state === "done" || (state === "idle" && rows > IDLE_FOLD_AT);
}

/** Whether the daemon derives work states (it sends `work_state` on its sessions). */
export function hasWorkState(s: Pick<Session, "work_state">): boolean {
  return s.work_state !== undefined;
}

/** The work state of an old daemon's session, from its roll-up category. */
export function fallbackWorkState(category: SessionCategory): WorkState {
  return category === "waiting" ? "needs_you" : category;
}

const NONE: WorkReason = { kind: "none" };

/** The session's reason; `none` from an old daemon. */
export function reasonOf(s: Pick<Session, "work_reason">): WorkReason {
  return s.work_reason ?? NONE;
}

/** Within Needs you: approvals and questions first, then decisions, failures, pull requests, workers. */
export function reasonUrgency(r: WorkReason): number {
  switch (r.kind) {
    case "approval":
    case "question":
      return 0;
    case "decision":
    case "checkpoint":
      return 1;
    case "failed":
    case "crashed":
    case "usage_limit":
    case "agent_stopped":
    case "stopped_on_restart":
    case "envelope_reached":
      return 2;
    case "pr_changes_requested":
    case "pr_checks_failing":
    case "pr_conflict":
    case "pr_closed":
    case "pr_ready_to_merge":
      return 3;
    default:
      return 4;
  }
}

/** Whether the reason is a failure the `notify.failed` setting covers. */
export function isFailure(r: WorkReason): boolean {
  return r.kind === "failed" || r.kind === "crashed" || r.kind === "usage_limit" || r.kind === "agent_stopped" || r.kind === "stopped_on_restart" || r.kind === "envelope_reached";
}

const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** "10:41" today, "tomorrow 09:00", "Mon 09:00" within a week, else "12 Jan 09:00". */
export function whenText(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(d) - day(now)) / 86_400_000);
  const hm = time(iso);
  if (days === 0) return hm;
  if (days === 1) return `tomorrow ${hm}`;
  if (days === -1) return `yesterday ${hm}`;
  if (Math.abs(days) < 7) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${hm}`;
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${hm}`;
}

/** "12m", "3h", "2d" since `iso`. */
export function sinceText(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (Number.isNaN(m)) return "";
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** "tests — none ran", "tests ✓", "tests ✗ 2", "tests ? 1" (outcome unknown: not a pass). */
export function testsText(r: Pick<ResultSummary, "tests_run" | "tests_failed" | "tests_unknown">): string {
  if (r.tests_run === 0) return "tests — none ran";
  if (r.tests_failed > 0) return `tests ✗ ${r.tests_failed}`;
  return r.tests_unknown ? `tests ? ${r.tests_unknown}` : "tests ✓";
}

/** "3 files +120 −8", "40+ files +900 −12" when the count was cut short. */
export function filesText(r: Pick<ResultSummary, "files" | "added" | "deleted" | "files_truncated">): string {
  return `${r.files}${r.files_truncated ? "+" : ""} ${r.files === 1 && !r.files_truncated ? "file" : "files"} +${r.added} −${r.deleted}`;
}

/** Pull request data older than this is marked with when it was checked. */
export const PR_STALE_MS = 15 * 60_000;

/** " · checked 10:41" when the PR was last checked over 15 minutes ago. */
export function prStaleText(pr: PrFact, now = Date.now()): string {
  return now - Date.parse(pr.checked_at) > PR_STALE_MS ? ` · checked ${time(pr.checked_at)}` : "";
}

/** Minutes, never rounded up: one decimal below 10 (2.78 → "2.7"), whole above. Same as the daemon's. */
export function minutesText(m: number): string {
  if (m < 10) {
    const t = Math.floor(Math.max(0, m) * 10) / 10;
    return Number.isInteger(t) ? String(t) : t.toFixed(1);
  }
  return String(Math.floor(m));
}

/** "$5.02 of $5.00", "61 of 60 min", "2.7 of 3 min". */
export function envelopeAmount(measure: "usd" | "minutes", used: number, cap: number): string {
  return measure === "usd" ? `$${used.toFixed(2)} of $${cap.toFixed(2)}` : `${minutesText(used)} of ${minutesText(cap)} min`;
}

const STOPPED: Record<string, string> = { max_tokens: "hit max tokens", refusal: "refused", max_turn_requests: "turn limit" };

/** What the reason text needs beyond the session: the running step's label, a feature owner's worker count. */
export type ReasonContext = { step?: string; workers?: number };

/** The row's reason text (spec §4.2); `none` gives "" (the row's second line says the rest). */
export function reasonText(s: Session, ctx: ReasonContext = {}, now = Date.now()): string {
  const r = reasonOf(s);
  switch (r.kind) {
    case "approval":
      return `Approve: ${r.title}`;
    case "question":
      return `Answer: ${r.text}`;
    case "decision":
      return `Decide: ${r.title}`;
    case "checkpoint":
      return `Review checkpoint: ${r.title}`;
    case "failed":
      return `Failed: ${r.message}`;
    case "crashed":
      return `Agent crashed: ${r.message}`;
    case "usage_limit":
      return r.resets_at ? `Usage limit · resets ${whenText(r.resets_at)}` : "Usage limit";
    case "agent_stopped":
      return `Stopped: ${STOPPED[r.stop_reason] ?? r.stop_reason}`;
    case "stopped_on_restart":
      return "Agent stopped while waiting · send a message to continue";
    case "envelope_reached":
      return `Envelope reached: ${envelopeAmount(r.measure, r.used, r.cap)}`;
    case "worker_needs_you":
      return `${r.worker_title} needs you${r.count > 1 ? ` · ${r.count - 1} more` : ""}`;
    case "pr_changes_requested":
      return `#${r.pr.number} changes requested${prStaleText(r.pr, now)}`;
    case "pr_checks_failing":
      return `#${r.pr.number} checks failing${prStaleText(r.pr, now)}`;
    case "pr_conflict":
      return `#${r.pr.number} has conflicts${prStaleText(r.pr, now)}`;
    case "pr_closed":
      return `#${r.pr.number} closed without merge${prStaleText(r.pr, now)}`;
    case "pr_ready_to_merge":
      return `Merge #${r.pr.number} · checks passed${prStaleText(r.pr, now)}`;
    case "running":
      return ctx.step || "Working";
    case "workers_running":
      return `Waiting on ${r.count} ${r.count === 1 ? "worker" : "workers"}`;
    case "result_ready": {
      const res = s.result;
      if (!res) return "Result ready";
      const outcome = res.outcome_line ? ` · ${res.outcome_line}` : "";
      return res.files === 0 ? `Answer ready${outcome}` : `${filesText(res)} · ${testsText(res)}${outcome}`;
    }
    case "delivered":
      return ctx.workers ? `Feature delivered · ${ctx.workers} ${ctx.workers === 1 ? "worker" : "workers"}` : "Feature delivered";
    case "checks_pending":
      return `#${r.pr.number} · CI ${r.pr.checks_passed}/${r.pr.checks_total}${prStaleText(r.pr, now)}`;
    case "reviewers_pending":
      return `#${r.pr.number} · waiting for reviewers${prStaleText(r.pr, now)}`;
    case "merge_queued":
      return `#${r.pr.number} · in merge queue${prStaleText(r.pr, now)}`;
    case "later":
      return r.until ? `Back ${whenText(r.until)}` : "Parked";
    case "accepted":
      return "Accepted";
    case "nothing_to_do":
      return "Ran · nothing to do";
    case "merged":
      return `Merged #${r.pr.number}`;
    case "none":
      return "";
  }
}

/** The row's age (spec §4.2): by state, a time since or a time when. */
export function ageText(s: Session, state: WorkState, now = Date.now()): string {
  const since = s.work_since ?? s.last_activity;
  switch (state) {
    case "needs_you":
    case "review":
    case "working":
      return sinceText(since, now);
    case "waiting": {
      const r = reasonOf(s);
      return "pr" in r ? `checked ${time(r.pr.checked_at)}` : sinceText(since, now);
    }
    case "later":
      return s.later?.until ? whenText(s.later.until, new Date(now)) : "";
    case "done":
      return s.done_at ? whenText(s.done_at, new Date(now)) : "";
    case "idle":
      return sinceText(s.last_activity, now);
  }
}

/** The state's icon and its name; the colour follows it, never alone. */
export function stateIcon(state: WorkState, reason: WorkReason): { glyph: string; label: string; tone: string } {
  switch (state) {
    case "needs_you":
      if (reason.kind === "approval") return { glyph: "✋", label: "Needs your approval", tone: "warn" };
      if (reason.kind === "question" || reason.kind === "decision" || reason.kind === "checkpoint") return { glyph: "?", label: "Needs your answer", tone: "warn" };
      if (isFailure(reason)) return { glyph: "!", label: "Failed, needs you", tone: "err" };
      return { glyph: "!", label: "Needs you", tone: "warn" };
    case "review":
      return { glyph: "◆", label: "Ready for review", tone: "info" };
    case "working":
      return { glyph: "", label: "Working", tone: "ok" };
    case "waiting":
      return { glyph: "◷", label: "Waiting", tone: "dim" };
    case "later":
      return { glyph: "⏾", label: "Later", tone: "dim" };
    case "done":
      return { glyph: "✓", label: "Done", tone: "ok" };
    case "idle":
      return { glyph: "·", label: "Idle", tone: "dim" };
  }
}

/**
 * Cut the middle out of a long text, keeping its start (the action verb) and
 * its end: "Answer: Should we keep… the old API?".
 */
export function middleTruncate(text: string, max = 72): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.6);
  const tail = max - 1 - head;
  return `${text.slice(0, head).trimEnd()}…${text.slice(text.length - tail).trimStart()}`;
}

/** Oldest first; ties by id. */
const byTime = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").localeCompare(b ?? "");

/**
 * The order of a work section (spec §4.1). `manual` is the saved sidebar
 * order with pinned leaders first, which Working and Idle keep.
 */
export function sortSection(state: WorkState, list: Session[]): Session[] {
  const out = [...list];
  switch (state) {
    case "needs_you":
      return out.sort((a, b) => reasonUrgency(reasonOf(a)) - reasonUrgency(reasonOf(b)) || byTime(a.work_since, b.work_since) || a.id.localeCompare(b.id));
    case "review":
      return out.sort((a, b) => byTime(a.review?.since ?? a.work_since, b.review?.since ?? b.work_since) || a.id.localeCompare(b.id));
    case "waiting":
      return out.sort((a, b) => byTime(a.work_since, b.work_since) || a.id.localeCompare(b.id));
    case "later":
      // Soonest back first; "until you bring it back" last.
      return out.sort((a, b) => (a.later?.until ? 0 : 1) - (b.later?.until ? 0 : 1) || byTime(a.later?.until, b.later?.until) || a.id.localeCompare(b.id));
    case "done":
      return out.sort((a, b) => byTime(b.done_at, a.done_at) || a.id.localeCompare(b.id));
    case "working":
    case "idle":
      return [...out.filter((s) => s.pinned), ...out.filter((s) => !s.pinned)];
  }
}

/** Done's subgroups: today, the last 7 days, and older (kept when auto-archiving is off). */
export type DoneGroup = "today" | "week" | "older";
export const DONE_GROUP_LABEL: Record<DoneGroup, string> = { today: "Today", week: "Last 7 days", older: "Earlier" };

export function doneGroupOf(s: Pick<Session, "done_at">, now = new Date()): DoneGroup {
  if (!s.done_at) return "older";
  const d = new Date(s.done_at);
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= midnight) return "today";
  return now.getTime() - d.getTime() <= 7 * 86_400_000 ? "week" : "older";
}

/** The review queues, in the order ⌘J and the Desk visit them. */
export type QueueKind = "needs_you" | "review";
export const QUEUES: QueueKind[] = ["needs_you", "review"];
export const QUEUE_LABEL: Record<QueueKind, string> = { needs_you: "Needs you", review: "Review" };

/**
 * The queues over `leaders` (with their work states): Needs you, then
 * Review, each in its section order. What ⌘J, Next after acting and the
 * Desk step through.
 */
export function workQueues(leaders: { session: Session; state: WorkState }[]): Record<QueueKind, Session[]> {
  const pick = (k: QueueKind) => sortSection(k, leaders.filter((l) => l.state === k).map((l) => l.session));
  return { needs_you: pick("needs_you"), review: pick("review") };
}

/** Where `id` stands: its queue and place, or null when it is in neither. */
export function queuePosition(queues: Record<QueueKind, Session[]>, id: string): { queue: QueueKind; index: number; total: number } | null {
  for (const queue of QUEUES) {
    const index = queues[queue].findIndex((s) => s.id === id);
    if (index >= 0) return { queue, index, total: queues[queue].length };
  }
  return null;
}

/** The earliest upcoming event among `leaders`: a Later row coming back. For "Queue clear". */
export function nextUpcoming(leaders: Session[]): { session: Session; at: string } | null {
  let best: { session: Session; at: string } | null = null;
  for (const s of leaders) {
    const at = s.later?.until;
    if (at && (!best || at < best.at)) best = { session: s, at };
  }
  return best;
}
