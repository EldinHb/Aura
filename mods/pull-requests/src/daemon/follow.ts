// PR follow-ups (former aura-review follow.rs, extended): what changes on a session's pull
// requests goes to that session's agent, and the user hears about it twice: when it arrives,
// and when the agent's turn on it ends. Detecting it costs no AI tokens: a poller reads GitHub,
// only the message it delivers wakes an agent.
//
// Once a minute the daemon looks at the PRs each session follows: the `github` mod's session
// links (the ones it is linked to or mentions), the ones the `pr-status` mod knows it works on
// (opened with `gh pr create`, added with its tool, linked in the PR panel, its folder's branch
// PR), and, for a worktree, its branch's PR, which the daemon looks up itself. A linked PR is
// followed when the user authored it; a PR the session works on, whoever authored it. All PRs
// are read in one GraphQL query (batches of 20): reviews, inline review comments, conversation
// comments, the head commit's checks, mergeability and the latest pushes, review requests and
// state changes. A PR is read when a notification says it changed, and otherwise every few
// minutes (see `activity.due`). The first look only records where things stand.
//
// What is new becomes activity items: reviews and comments; checks passing or failing (once per
// head commit and outcome, with the failing checks' log tails); merge conflicts appearing;
// commits or force-pushes by someone else; review requests, removals and dismissals; merged,
// closed, reopened, draft and ready for review. Reviews and comments by the user's own account
// are skipped (agents post as the user, and would wake themselves), and so are conversation
// comments by bots (CI and coverage reports). State changes and pushes by the user's own account
// are told but only noted quietly, never woken for; checks follow the wake-up rules whoever
// triggered them.
//
// Each item either wakes the session's agent (a message, starting a turn when the session is
// free) or is noted quietly in its chat (no turn; the agent reads it with the next message that
// wakes it), as the session's wake-up rules say (the github mod's links dialog), else the
// `followRules` setting, else Aura's defaults (`WAKE_EVENTS`). What became of every item is kept
// in the PR's event feed (`feed.ts`).
import type { Collection, CoreEvent, DaemonApi, Session } from "@aura/mod-sdk";
import { parseRuleList, wakes, type Github, type LastRead, type Since, type WakeKey } from "@aura/github-client";
import { readCheckLogs, type CheckRef } from "./checklogs";
import { Feed, type FeedEntry } from "./feed";
import { parseGithubRemote, parsePrUrl, type Gh, type Lib } from "./github";
import { Links, prIds, type PrId } from "./links";
import { Lock, Tasks, databaseId, eqi, loginOf, message, nowIso, str } from "./util";

export const NAMESPACE = "pr-follows";
/** Activity found but not yet handed over, per session. Kept across restarts, since the PR's baseline has moved past it. */
export const PENDING_NAMESPACE = "pr-follow-pending";
/** Activity noted quietly in a session's chat, told the agent with the next message that wakes it. */
export const NOTED_NAMESPACE = "pr-follow-noted";
/** Quiet items kept per session for the next wake-up, at most (the latest). */
const NOTED_LIMIT = 30;
/** Timeline event ids remembered per PR, so an event is reported once. */
const SEEN_EVENTS = 200;
/** Failing checks listed per notification, at most. */
const CHECKS_LISTED = 20;
/** The title of a quiet note in a session's chat. */
export const NOTE_TITLE = "Pull request update";
/** A hand-over whose turn has not started by then is given up on. */
const START_TIMEOUT_MS = 120_000;
/** A worktree whose branch has no PR yet is looked up again after this long. */
const BRANCH_LOOKUP_INTERVAL_MS = 10 * 60_000;
/** A folder's branch PR once found is looked up again after this long (merged, and a new one opened). */
const FOLDER_PULL_RECHECK_MS = 30 * 60_000;
/** Longest review or comment body handed to an agent (in UTF-8 bytes, as Rust counted). */
const BODY_LIMIT = 4000;
/** Review states that mean a reviewer responded. */
const RESPONSES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"];
const POLL_INTERVAL_MS = 60_000;
/** This mod's per-session data key: the session's branch PR was looked up and recorded. */
const BRANCH_PULL_KEY = "branchPull";
/**
 * Ends the first line of every message Aura, not the user, sends an agent. The desktop
 * app keeps such messages out of the user's chat by this line, so it must not change
 * (former `prompts::AURA_MARK`).
 */
export const AURA_MARK = "This message comes from Aura, not the user.";
/** The first line of a message from Aura titled `title`, newline included (former `prompts::aura_header`). */
export const auraHeader = (title: string) => `[Aura] ${title}. ${AURA_MARK}\n`;

/** Where the daemon stands on one pull request. */
export interface Followed {
  id: string;
  repo: string;
  number: number;
  author: string;
  /** False once merged or closed. A closed PR is looked at now and then, in case it is reopened; a merged one is not looked at again. */
  open: boolean;
  merged: boolean;
  /** Highest ids already looked at, per kind of activity. */
  seen_review: number;
  seen_comment: number;
  seen_conversation: number;
  // Added later. Absent on a record from before: the next look is that part's first.
  /** The timeline events (pushes, review requests, state changes) already looked at, the latest. */
  seen_events?: string[];
  /** The last known mergeability: MERGEABLE, CONFLICTING, or "" while GitHub has not said. */
  mergeable?: string;
  /** The head commit the checks were last looked at on, and the outcomes told for it. */
  checks_sha?: string;
  checks_told?: string[];
  /** Ids given to items that have none on GitHub (checks, conflicts, events). */
  seq?: number;
}

/**
 * review | comment (inline, on the diff) | conversation | review_dismissed | checks | conflict
 * | commits | force_push | review_requested | review_request_removed | merged | closed |
 * reopened | ready | draft
 */
export type ActivityKind = string;

export interface Activity {
  kind: ActivityKind;
  /** GitHub's database id for reviews and comments; a number of the PR's own otherwise. */
  id: number;
  /** Who did it: the reviewer, commenter or actor; for commits, their authors. */
  author: string;
  /** The review state; for checks SUCCESS or FAILURE; empty otherwise. */
  state: string;
  body: string;
  url: string;
  path: string | null;
  line: number | null;
  /** Whom a review request or dismissal was about; the base branch of a conflict. */
  subject?: string;
  /** The commit checks ran on, or a branch was force-pushed to (abbreviated). */
  sha?: string;
  /** The failing checks. */
  checks?: CheckRef[];
  /** Failing checks were left out of `checks` (GitHub listed more than were read). */
  more_checks?: boolean;
  /** New commits by someone else. */
  commits?: Array<{ sha: string; headline: string; author: string }>;
}

/** An approval without words asks nothing of the agent: it is only ever noted. */
export const actionable = (a: Activity) => !(a.kind === "review" && a.state === "APPROVED" && a.body.trim() === "");

/** The wake-up rule group an item falls under. */
export function groupOf(a: Activity): WakeKey {
  switch (a.kind) {
    case "review":
      return a.state === "CHANGES_REQUESTED" ? "changes_requested" : "reviews";
    case "checks":
      return a.state === "SUCCESS" ? "checks_passed" : "checks_failed";
    case "conflict":
      return "conflicts";
    case "merged":
    case "closed":
    case "reopened":
      return "closed";
    case "commits":
    case "force_push":
      return "commits";
    case "review_requested":
    case "review_request_removed":
      return "review_requests";
    case "ready":
    case "draft":
      return "draft";
    default:
      return "reviews";
  }
}

const short = (sha: string | undefined) => (sha ?? "").slice(0, 7);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line saying what happened, for the agent's message, the user's notifications and the feed. */
export function summary(a: Activity): string {
  const who = a.author || "Someone";
  switch (a.kind) {
    case "review":
      return `${who} ${a.state === "APPROVED" ? "approved" : a.state === "CHANGES_REQUESTED" ? "requested changes" : "reviewed"}`;
    case "comment":
      return a.path !== null && a.line !== null
        ? `${who} commented on \`${a.path}\` line ${a.line}`
        : a.path !== null
          ? `${who} commented on \`${a.path}\``
          : `${who} commented on the diff`;
    case "conversation":
      return `${who} commented`;
    case "review_dismissed":
      return `${who} dismissed ${a.subject ? `${a.subject}'s` : "a"} review`;
    case "checks": {
      if (a.state === "SUCCESS") return `Checks passed on ${short(a.sha)}`;
      const names = (a.checks ?? []).map((c) => c.name).filter(Boolean);
      return `Checks failed on ${short(a.sha)}${names.length ? `: ${names.slice(0, 5).join(", ")}${names.length > 5 || a.more_checks ? ", …" : ""}` : ""}`;
    }
    case "conflict":
      return `Merge conflicts with ${a.subject || "the base branch"}`;
    case "commits":
      return `${who} pushed ${plural(a.commits?.length ?? 0, "new commit")}`;
    case "force_push":
      return `${who} force-pushed the branch${a.sha ? ` (now ${a.sha})` : ""}`;
    case "review_requested":
      return `${who} requested a review from ${a.subject || "someone"}`;
    case "review_request_removed":
      return `${who} removed the review request for ${a.subject || "someone"}`;
    case "merged":
      return `${who} merged the pull request`;
    case "closed":
      return `${who} closed the pull request`;
    case "reopened":
      return `${who} reopened the pull request`;
    case "ready":
      return `${who} marked it ready for review`;
    case "draft":
      return `${who} converted it to a draft`;
    default:
      return `${who} ${a.kind}`;
  }
}

const REVIEW_KINDS = ["review", "comment", "conversation"];
const keyOf = (a: Activity) => `${a.kind}:${a.id}`;

export interface PrActivity {
  repo: string;
  number: number;
  title: string;
  url: string;
  items: Activity[];
}

export const prId = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;
const idOfPr = (p: PrActivity) => prId(p.repo, p.number);

/** A session handed activity, until its turn on it ends. */
interface Handling {
  started: boolean;
  /** Date.now() when the message went out (or was claimed). */
  since: number;
  prs: PrActivity[];
  /** The turn ended before the send resolved: tell the user once it has. */
  done?: { status: string; reply: string | null };
}

/** Take what was handed over out of a session's queue, item by item: more may have been added to the same PR while sending. */
export function removeItems(queue: PrActivity[], sent: PrActivity[]): PrActivity[] {
  return queue
    .map((pr) => {
      const done = sent.find((s) => idOfPr(s) === idOfPr(pr));
      return done ? { ...pr, items: pr.items.filter((i) => !done.items.some((d) => d.kind === i.kind && d.id === i.id)) } : pr;
    })
    .filter((pr) => pr.items.length > 0);
}

/**
 * Add `activity` to a session's queue, merged per PR, dropping what it makes stale: an earlier
 * checks outcome once a newer one comes, and checks and conflicts once the PR is merged or closed.
 */
export function mergeInto(queue: PrActivity[], activity: PrActivity): { queue: PrActivity[]; dropped: Activity[] } {
  const id = idOfPr(activity);
  const ended = activity.items.some((i) => i.kind === "merged" || i.kind === "closed");
  const checks = activity.items.some((i) => i.kind === "checks");
  const stale = (i: Activity) => (checks && i.kind === "checks") || (ended && (i.kind === "checks" || i.kind === "conflict"));
  const at = queue.findIndex((p) => idOfPr(p) === id);
  if (at < 0) return { queue: [...queue, activity], dropped: [] };
  const before = queue[at];
  const fresh = new Set(activity.items.map(keyOf));
  const dropped = before.items.filter((i) => stale(i) && !fresh.has(keyOf(i)));
  const kept = before.items.filter((i) => !stale(i) && !fresh.has(keyOf(i)));
  const next = [...queue];
  next[at] = { ...before, title: activity.title || before.title, url: activity.url || before.url, items: [...kept, ...activity.items] };
  return { queue: next, dropped };
}

const prSummary = (p: PrActivity) => ({ repo: p.repo, number: p.number, title: p.title, url: p.url });

/** A PR a session follows, and whether the session works on it (then its author does not matter). */
interface Following {
  id: PrId;
  owns: boolean;
}

export class FollowService implements Gh {
  follows = new Map<string, Followed>();
  /** Session id -> activity waiting until the session is free. */
  pending = new Map<string, PrActivity[]>();
  /** Session id -> activity noted quietly, for its next wake-up message. */
  noted = new Map<string, PrActivity[]>();
  handling = new Map<string, Handling>();
  /** Sessions a hand-over is being sent to (`send` with `whenFree` resolves once delivered). */
  sending = new Set<string>();
  private pollGate = new Lock();
  /** Session id -> Date.now() when its worktree branch was last looked up without a PR found. */
  branchLookups = new Map<string, number>();
  /** Folder and branch of a plain session (not a worktree) -> its PR (null: none), and when it was looked up. */
  folderPulls = new Map<string, { pr: PrId | null; at: number }>();
  /** PR id -> when it was last read, and last updated then. */
  reads = new Map<string, LastRead>();
  /** Session id -> the PR ids it followed at the last look (for its event feed). */
  followedBy = new Map<string, string[]>();
  feed: Feed;
  private store: Collection<Followed>;
  private pendingStore: Collection<PrActivity[]>;
  private notedStore: Collection<PrActivity[]>;
  private saving = new Map<string, Promise<unknown>>();

  constructor(
    private aura: DaemonApi,
    public gh: Github,
    public lib: Lib,
    private links: Links,
    private tasks: Tasks,
  ) {
    this.store = aura.storage.collection<Followed>(NAMESPACE);
    this.pendingStore = aura.storage.collection<PrActivity[]>(PENDING_NAMESPACE);
    this.notedStore = aura.storage.collection<PrActivity[]>(NOTED_NAMESPACE);
    this.feed = new Feed(aura);
  }

  async load(): Promise<void> {
    for (const [id, f] of await this.store.all()) if (f && typeof f === "object") this.follows.set(id, { ...f, merged: f.merged === true });
    for (const [sid, q] of await this.pendingStore.all()) if (Array.isArray(q)) this.pending.set(sid, q);
    for (const [sid, q] of await this.notedStore.all()) if (Array.isArray(q)) this.noted.set(sid, q);
    await this.feed.load();
  }

  /** Start the 60 s loop and follow session events; returns the event subscriptions' disposers. */
  launch(): Array<() => void> {
    this.tasks.spawn("review follow-ups", async () => {
      while (!this.tasks.stopped) {
        await this.poll().catch((e) => console.warn(`review follow-ups: ${message(e)}`));
        await this.tasks.sleep(await this.gh.pace(POLL_INTERVAL_MS).catch(() => POLL_INTERVAL_MS));
      }
    });
    return this.listen();
  }

  /** Follow session events (see `onEvent`). */
  listen(): Array<() => void> {
    const on = (type: CoreEvent["type"]) => this.aura.events.on(type, (e) => void this.onEvent(e as CoreEvent));
    return [on("turn_started"), on("turn_completed"), on("process_exited"), on("approval_resolved"), on("user_input_resolved")];
  }

  /** Follow the turns of sessions handed activity, and hand over what waits once a session is free. */
  async onEvent(ev: CoreEvent): Promise<void> {
    if (!("session_id" in ev)) return;
    const sid = ev.session_id;
    switch (ev.type) {
      case "turn_started": {
        const h = this.handling.get(sid);
        if (h) h.started = true;
        break;
      }
      case "turn_completed": {
        const h = this.handling.get(sid);
        if (h && h.started) {
          // While the send is still resolving the hand-over stays claimed, and the user
          // hears of the end after hearing of the start.
          const sending = this.sending.has(sid);
          if (!sending) this.handling.delete(sid);
          const status = ev.turn.status === "completed" ? "completed" : ev.turn.status === "interrupted" ? "interrupted" : "failed";
          const reply =
            ev.turn.status === "completed" ? await this.lastReply(sid) : (ev.turn.error ?? (await this.lastReply(sid)));
          if (sending && this.sending.has(sid)) h.done = { status, reply };
          else {
            if (this.handling.get(sid) === h) this.handling.delete(sid);
            await this.handled(sid, h.prs, status, reply);
          }
        }
        // Right after the user interrupted it, the session would only be set going
        // again; the next poll hands the rest over.
        if (ev.turn.status !== "interrupted") await this.flush(sid);
        break;
      }
      case "process_exited": {
        const h = this.handling.get(sid);
        if (h) {
          this.handling.delete(sid);
          await this.handled(sid, h.prs, ev.message != null ? "failed" : "stopped", ev.message);
        }
        break;
      }
      case "approval_resolved":
      case "user_input_resolved":
        await this.flush(sid);
        break;
    }
  }

  private async lastReply(sid: string): Promise<string | null> {
    return this.aura.sessions.lastReply(sid).catch(() => null);
  }

  async handled(sid: string, prs: PrActivity[], status: string, reply: string | null): Promise<void> {
    const title = (await this.aura.sessions.get(sid).catch(() => null))?.title ?? "";
    this.aura.emit("follows.handled", { session: { id: sid, title }, prs: prs.map(prSummary), status, reply });
  }

  /** Change a session's queue (`pending` or `noted`) and save it. */
  editPending(sid: string, edit: (queue: PrActivity[]) => PrActivity[], which: "pending" | "noted" = "pending"): Promise<void> {
    const map = which === "pending" ? this.pending : this.noted;
    const store = which === "pending" ? this.pendingStore : this.notedStore;
    const queue = edit([...(map.get(sid) ?? [])]);
    if (queue.length === 0) map.delete(sid);
    else map.set(sid, queue);
    const key = `${which}:${sid}`;
    const before = this.saving.get(key) ?? Promise.resolve();
    const saved = before
      .catch(() => {})
      .then(() => (queue.length === 0 ? store.delete(sid) : store.put(sid, queue)))
      .catch((e) => console.warn(`saving review follow-ups for ${sid} failed: ${message(e)}`));
    this.saving.set(key, saved);
    return saved;
  }

  /** Hand a session the activity waiting for it, if it is free to take it, with what was noted quietly since. */
  async flush(sid: string): Promise<void> {
    const waiting = this.pending.get(sid);
    if (!waiting || waiting.length === 0) return;
    const session = await this.aura.sessions.get(sid).catch(() => null);
    if (!session) {
      for (const pr of waiting) await this.feed.update(idOfPr(pr), pr.items.map(keyOf), { delivery: "skipped", reason: "The session is gone" });
      await this.editPending(sid, () => []);
      await this.editPending(sid, () => [], "noted");
      return;
    }
    // One hand-over per session at a time; claimed before sending so the turn's start is not missed.
    if (this.handling.has(sid) || this.sending.has(sid)) return;
    const batch = structuredCloneish(this.pending.get(sid) ?? []);
    if (batch.length === 0) return;
    const noted = structuredCloneish(this.noted.get(sid) ?? []);
    const h: Handling = { started: false, since: Date.now(), prs: batch };
    this.handling.set(sid, h);
    this.sending.add(sid);
    const text = handOverMessage(batch, session.orchestrator, noted);
    try {
      // SDK-GAP: `send` with `whenFree` waits for the session to be free instead of
      // answering "not now" (former `send_when_free` returning false); the hand-over
      // stays claimed meanwhile, so nothing is sent twice.
      await this.aura.sessions.send(sid, text, { whenFree: true });
    } catch (e) {
      this.sending.delete(sid);
      this.handling.delete(sid);
      await this.editPending(sid, (q) => removeItems(q, batch));
      const why = `Could not send it: ${message(e)}`;
      for (const pr of batch) await this.feed.update(idOfPr(pr), pr.items.map(keyOf), { delivery: "skipped", reason: why });
      await this.handled(sid, batch, "failed", `Could not send it the review activity: ${message(e)}`);
      return;
    }
    this.sending.delete(sid);
    h.since = Date.now();
    await this.editPending(sid, (q) => removeItems(q, batch));
    await this.editPending(sid, (q) => removeItems(q, noted), "noted");
    const at = nowIso();
    for (const pr of batch) await this.feed.update(idOfPr(pr), pr.items.map(keyOf), { delivered_at: at });
    this.aura.emit("follows.started", { session: { id: sid, title: session.title }, prs: batch.map(prSummary) });
    if (h.done) {
      if (this.handling.get(sid) === h) this.handling.delete(sid);
      await this.handled(sid, h.prs, h.done.status, h.done.reply);
      await this.flush(sid);
    }
  }

  /** One pass: find new activity on every followed PR and hand it over. */
  poll(): Promise<void> {
    return this.pollGate.run(async () => {
      const blocked = await this.gh.blocked();
      if (blocked) return console.debug(`review follow-ups paused: ${blocked}`);
      let me: string;
      try {
        me = loginOf(await this.gh.account());
      } catch (e) {
        return console.debug(`review follow-ups skipped: ${message(e)}`);
      }
      const sessions = (await this.aura.sessions.list()).filter((s) => !s.archived && s.mode === "structured" && s.provider !== "terminal");
      // Drop what waits for sessions that are gone or archived.
      const live = new Set(sessions.map((s) => s.id));
      for (const sid of [...this.pending.keys()]) {
        if (live.has(sid)) continue;
        for (const pr of this.pending.get(sid) ?? []) {
          await this.feed.update(idOfPr(pr), pr.items.map(keyOf), { delivery: "skipped", reason: "The session was archived or removed" });
        }
        await this.editPending(sid, () => []);
      }
      for (const sid of [...this.noted.keys()]) if (!live.has(sid)) await this.editPending(sid, () => [], "noted");
      // A hand-over whose turn never started would block the session for good.
      for (const [sid, h] of [...this.handling]) {
        if (!h.started && !this.sending.has(sid) && Date.now() - h.since >= START_TIMEOUT_MS) this.handling.delete(sid);
      }
      const links = await this.links.all();
      const worked = await this.links.worked();
      const followed = new Map<string, Following[]>();
      for (const s of sessions) {
        const list: Following[] = [];
        const add = (id: PrId, owns: boolean) => {
          const had = list.find((f) => eqi(f.id[0], id[0]) && f.id[1] === id[1]);
          if (had) had.owns ||= owns;
          else list.push({ id, owns });
        };
        // The user can turn follow-ups off per session (`reviews: false`): then nothing goes to it.
        if (await this.links.followsReviews(s.id)) {
          for (const id of prIds(links[s.id])) add(id, false);
          for (const id of prIds(worked[s.id])) add(id, true);
          const branch = (await this.findBranchPull(s)) ?? (await this.findFolderPull(s));
          if (branch) add(branch, true);
        }
        followed.set(s.id, list);
        this.followedBy.set(s.id, list.map((f) => prId(f.id[0], f.id[1])));
      }
      for (const sid of [...this.followedBy.keys()]) if (!live.has(sid)) this.followedBy.delete(sid);
      const folders = new Set(sessions.map((s) => s.cwd));
      for (const key of [...this.folderPulls.keys()]) if (!folders.has(key.split("\u0000")[0])) this.folderPulls.delete(key);
      const linked = new Map<string, { repo: string; number: number; linking: Session[]; owners: Set<string> }>();
      for (const s of sessions) {
        for (const { id: [repo, number], owns } of followed.get(s.id) ?? []) {
          const id = prId(repo, number);
          const entry = linked.get(id) ?? { repo, number, linking: [], owners: new Set<string>() };
          entry.linking.push(s);
          if (owns) entry.owners.add(s.id);
          linked.set(id, entry);
        }
      }
      const notified = await this.gh.notified();
      const now = nowIso();
      const due: Array<{ id: string; repo: string; number: number; known: Followed | null; linking: Session[]; owners: Set<string> }> = [];
      for (const id of [...linked.keys()].sort()) {
        const { repo, number, linking, owners } = linked.get(id)!;
        const known = this.follows.get(id) ?? null;
        // Someone else's PR is followed only by sessions that work on it.
        if (known && (known.merged || (!eqi(known.author, me) && owners.size === 0))) continue;
        const read = this.reads.get(id) ?? null;
        const readNow =
          known && !known.open
            ? this.lib.dueClosed(read ? read[0] : null, notified, repo, number, now)
            : this.lib.due(read, notified, repo, number, now);
        if (readNow) due.push({ id, repo, number, known, linking, owners });
      }
      if (due.length > 0) {
        try {
          const checked = await this.check(
            due.map((d) => [d.repo, d.number, d.known, d.owners.size > 0]),
            me,
          );
          for (const [i, d] of due.entries()) {
            const result = checked[i];
            if (result instanceof Error) {
              console.warn(`review follow-up for ${d.id} failed: ${result.message}`);
              // A PR GitHub cannot return (one deleted, an issue's link) is tried again with the quiet ones.
              this.reads.set(d.id, [now, new Date(0).toISOString()]);
            } else if (result) {
              // Only the sessions that work on someone else's PR take its activity.
              const author = this.follows.get(d.id)?.author ?? "";
              const takers = eqi(author, me) ? d.linking : d.linking.filter((s) => d.owners.has(s.id));
              await this.withLogs(result);
              await this.found(d.id, takers, result, me);
            }
          }
        } catch (e) {
          console.warn(`review follow-ups failed: ${message(e)}`);
        }
      }
      for (const sid of [...this.pending.keys()]) await this.flush(sid);
    });
  }

  /** Read the log tails of the failing checks in `activity` (no agent: gh, in the poller). */
  async withLogs(activity: PrActivity): Promise<void> {
    for (const item of activity.items) {
      if (item.kind === "checks" && item.state !== "SUCCESS" && item.checks?.length) await readCheckLogs(this.aura, item.checks);
    }
  }

  /**
   * The PR of a worktree session's branch, recorded with the github mod when found.
   * Looked up once per session (marked in this mod's session data, and followed from
   * there); a branch without a PR is asked about again after BRANCH_LOOKUP_INTERVAL.
   */
  async findBranchPull(s: Session): Promise<PrId | null> {
    const worktree = s.worktree;
    if (!worktree) return null;
    const data = this.aura.sessions.data(s.id);
    const recorded = await data.get<string>(BRANCH_PULL_KEY).catch(() => undefined);
    // The github mod keeps it with the session's `pulls`, which its `sessions.prs` leaves out.
    if (typeof recorded === "string") return parsePrUrl(recorded);
    const last = this.branchLookups.get(s.id);
    if (last !== undefined && Date.now() - last < BRANCH_LOOKUP_INTERVAL_MS) return null;
    this.branchLookups.set(s.id, Date.now());
    const where = await this.repoOf(s);
    if (!where) return null;
    const [repo, head] = where;
    try {
      const pull = await this.lib.branchPull(this.gh, repo, head, worktree.branch);
      if (!pull) return null;
      await this.links.record(s.id, pull.url);
      await data.set(BRANCH_PULL_KEY, pull.url);
      this.branchLookups.delete(s.id);
      return [pull.repo || repo, pull.number];
    } catch (e) {
      console.debug(`PR of ${worktree.branch} in ${repo}: ${message(e)}`);
      return null;
    }
  }

  /**
   * The PR of a plain session's current branch (a session in a git folder, not a worktree),
   * found without the UI, as for a worktree. The branch can change, so it is not recorded with
   * the session: looked up per folder and branch (one lookup for every session there), again
   * after BRANCH_LOOKUP_INTERVAL while there is none, and after FOLDER_PULL_RECHECK once found.
   */
  async findFolderPull(s: Session): Promise<PrId | null> {
    if (s.worktree || s.folderless || !s.cwd) return null;
    let branch: string | null;
    try {
      branch = await this.aura.git.currentBranch(s.cwd);
    } catch {
      return null; // Not a git folder.
    }
    if (!branch) return null;
    const key = `${s.cwd}\u0000${branch}`;
    const known = this.folderPulls.get(key);
    if (known && Date.now() - known.at < (known.pr ? FOLDER_PULL_RECHECK_MS : BRANCH_LOOKUP_INTERVAL_MS)) return known.pr;
    // Claimed before asking, so the other sessions in the folder wait for this answer.
    this.folderPulls.set(key, { pr: known?.pr ?? null, at: Date.now() });
    const where = await this.repoOf(s);
    if (!where) return known?.pr ?? null;
    try {
      const pull = await this.lib.branchPull(this.gh, where[0], where[1], branch);
      const pr: PrId | null = pull ? [pull.repo || where[0], pull.number] : null;
      this.folderPulls.set(key, { pr, at: Date.now() });
      return pr;
    } catch (e) {
      console.debug(`PR of ${branch} in ${where[0]}: ${message(e)}`);
      return known?.pr ?? null;
    }
  }

  /** As the app: the folder's GitHub repository, and the head's (its upstream's for a fork). */
  private async repoOf(s: Session): Promise<[string, string] | null> {
    try {
      const remotes = await this.aura.git.remotes(s.cwd);
      let repo: string | null = null;
      for (const name of ["upstream", "github", "origin"]) {
        const r = remotes.find((x) => x.name === name);
        const parsed = r ? parseGithubRemote(r.url.trim()) : null;
        if (parsed) {
          repo = parsed;
          break;
        }
      }
      if (!repo) return null;
      const status: any = await this.aura.git.branchStatus(s.cwd).catch(() => null);
      return [repo, typeof status?.upstream_repo === "string" && status.upstream_repo ? status.upstream_repo : repo];
    } catch (e) {
      console.debug(`branch of session ${s.id}: ${message(e)}`);
      return null;
    }
  }

  /** The global wake-up rules (the `followRules` setting). */
  private globalRules() {
    try {
      return parseRuleList(this.aura.settings.get("followRules"));
    } catch {
      return {};
    }
  }

  /**
   * Tell the user about new activity, and give it to the session that takes it: queued to wake
   * it when an item's rule says so (the rest goes along), else noted quietly in its chat.
   */
  async found(id: string, linking: Session[], activity: PrActivity, me = ""): Promise<void> {
    const to = target(linking);
    const at = nowIso();
    const entry = (a: Activity, delivery: FeedEntry["delivery"], reason: string | null): FeedEntry => ({
      key: keyOf(a),
      at,
      kind: a.kind,
      summary: summary(a),
      author: a.author,
      url: a.url,
      delivery,
      reason,
      session: to ? { id: to.id, title: to.title } : null,
      delivered_at: null,
    });
    if (!to) {
      this.aura.emit("follows.activity", { pr: prSummary(activity), items: shown(activity.items), session: null });
      await this.feed.add(id, activity, activity.items.map((a) => entry(a, "skipped", "No session takes it")));
      return;
    }
    const rules = await this.links.wakeRules(to.id);
    const global = this.globalRules();
    // The user's own state changes and pushes (often the agent's, as the user) are only noted.
    const waking = (a: Activity) => actionable(a) && !ownChange(a, me) && wakes(groupOf(a), rules, global);
    const wake = activity.items.some(waking);
    this.aura.emit("follows.activity", {
      pr: prSummary(activity),
      items: shown(activity.items),
      session: wake ? { id: to.id, title: to.title } : null,
      quiet: wake ? null : { id: to.id, title: to.title },
    });
    if (wake) {
      let dropped: Activity[] = [];
      await this.editPending(to.id, (queue) => {
        const merged = mergeInto(queue, activity);
        dropped = merged.dropped;
        return merged.queue;
      });
      if (dropped.length) await this.feed.update(id, dropped.map(keyOf), { delivery: "skipped", reason: "Superseded before it was sent" });
      await this.feed.add(
        id,
        activity,
        activity.items.map((a) => entry(a, "woken", waking(a) ? null : "Went along with the message that woke it")),
      );
      return;
    }
    // Quiet: a note in the chat now, and the agent hears of it with its next wake-up.
    let reason = quietReason(activity.items, rules, me);
    try {
      await this.aura.sessions.note(to.id, noteText(activity), { title: NOTE_TITLE });
    } catch (e) {
      reason = `Kept for the next message; the chat note failed: ${message(e)}`;
    }
    await this.editPending(to.id, (queue) => mergeInto(queue, activity).queue.slice(-NOTED_LIMIT), "noted");
    await this.feed.add(id, activity, activity.items.map((a) => entry(a, "quiet", reason)));
  }

  /** New activity on `prs` (`owner/repo`, number, where the daemon stood, whether a session works on it) since the last look, read in one go, recording the look. */
  async check(prs: Array<[string, number, Followed | null, boolean?]>, me: string): Promise<Array<PrActivity | null | Error>> {
    const since: Array<[string, number, Since]> = prs.map(([repo, number, known]) => [
      repo,
      number,
      known
        ? { reviews: known.seen_review, comments: known.seen_comment, conversation: known.seen_conversation }
        : { reviews: null, comments: null, conversation: null },
    ]);
    const reads = await this.lib.read(this.gh, since);
    const out: Array<PrActivity | null | Error> = [];
    for (const [i, [repo, number, known, owned]] of prs.entries()) {
      const read = reads[i];
      if (read === undefined) out.push(new Error("GitHub returned too few PRs"));
      else if (read instanceof Error) out.push(read);
      else {
        try {
          out.push(await this.record(repo, number, known, me, read, owned === true));
        } catch (e) {
          out.push(e instanceof Error ? e : new Error(message(e)));
        }
      }
    }
    return out;
  }

  /**
   * The activity in `read` newer than the last look at the PR, recording this look. Collected
   * for the user's own PRs and, with `owned`, for any PR a session works on.
   */
  async record(
    repo: string,
    number: number,
    known: Followed | null,
    me: string,
    read: { node: any; at: string },
    owned = false,
  ): Promise<PrActivity | null> {
    const pull = read.node;
    const author = str(pull?.author, "login");
    const state = str(pull, "state");
    const open = state === "OPEN";
    const next: Followed = known
      ? { ...known }
      : { id: prId(repo, number), repo, number, author, open, merged: false, seen_review: 0, seen_comment: 0, seen_conversation: 0 };
    next.author = author;
    next.open = open;
    next.merged = state === "MERGED";
    const items: Activity[] = [];
    const skipped: Array<[Activity, string]> = [];
    const pr = { repo, number, title: str(pull, "title"), url: str(pull, "url") };
    const ownId = () => (next.seq = (next.seq ?? 0) + 1);
    if (eqi(next.author, me) || owned) {
      // The first look only records where things stand.
      const looked = known !== null;
      // Threads list comments by thread, not by id: each is held against where the last
      // look stood, and the new watermarks are taken after.
      const seen = [next.seen_review, next.seen_comment, next.seen_conversation];
      const byMe = (n: any) => eqi(str(n?.author, "login"), me);
      const OWN = "By your own account (agents post as you)";
      for (const n of nodes(pull?.reviews)) {
        const id = databaseId(n) ?? 0;
        const s = str(n, "state");
        // A comment-only review without words holds inline comments, which come separately.
        if (looked && id > seen[0] && RESPONSES.includes(s) && !(s === "COMMENTED" && str(n, "body").trim() === "")) {
          if (byMe(n)) skipped.push([activity("review", n, s), OWN]);
          else items.push(activity("review", n, s));
        }
        next.seen_review = Math.max(next.seen_review, id);
      }
      for (const n of nodes(pull?.reviewThreads).flatMap((t) => nodes(t?.comments))) {
        const id = databaseId(n) ?? 0;
        if (looked && id > seen[1]) {
          const item = activity("comment", n, "");
          item.path = typeof n?.path === "string" ? n.path : null;
          item.line = lineOf(n?.line) ?? lineOf(n?.originalLine);
          if (byMe(n)) skipped.push([item, OWN]);
          else items.push(item);
        }
        next.seen_comment = Math.max(next.seen_comment, id);
      }
      for (const n of nodes(pull?.comments)) {
        const id = databaseId(n) ?? 0;
        const bot = n?.author?.__typename === "Bot" || str(n?.author, "login").endsWith("[bot]");
        if (looked && id > seen[2]) {
          if (byMe(n)) skipped.push([activity("conversation", n, ""), OWN]);
          else if (bot) skipped.push([activity("conversation", n, ""), "A bot's comment (CI and coverage reports)"]);
          else items.push(activity("conversation", n, ""));
        }
        next.seen_conversation = Math.max(next.seen_conversation, id);
      }
      this.events(pull, known, next, me, items, ownId);
      if (open) this.headState(pull, known, next, items, ownId);
    }
    await this.store.put(next.id, next);
    const updated = str(pull, "updatedAt");
    this.reads.set(next.id, [read.at, updated && !Number.isNaN(Date.parse(updated)) ? updated : read.at]);
    this.follows.set(next.id, next);
    if (skipped.length) {
      const at = nowIso();
      await this.feed.add(
        next.id,
        pr,
        skipped.map(([a, reason]) => ({ key: keyOf(a), at, kind: a.kind, summary: summary(a), author: a.author, url: a.url, delivery: "skipped", reason, session: null, delivered_at: null })),
      );
    }
    if (items.length === 0) return null;
    items.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.id - b.id));
    return { ...pr, items };
  }

  /** New timeline events: pushes, review requests and dismissals, state changes. */
  private events(pull: any, known: Followed | null, next: Followed, me: string, items: Activity[], ownId: () => number): void {
    const events = nodes(pull?.timelineItems).filter((n) => n && typeof n.id === "string");
    const before = new Set(known?.seen_events ?? []);
    const looked = known !== null && Array.isArray(known.seen_events);
    next.seen_events = [...new Set([...(known?.seen_events ?? []), ...events.map((n) => n.id as string)])].slice(-SEEN_EVENTS);
    if (!looked) return;
    const fresh = events.filter((n) => !before.has(n.id));
    // A merge closes the PR too; the merge says it all.
    const merged = fresh.some((n) => n.__typename === "MergedEvent");
    const actor = (n: any) => str(n?.actor, "login");
    const url = str(pull, "url");
    const event = (kind: string, n: any, extra: Partial<Activity> = {}): Activity => ({
      kind,
      id: ownId(),
      author: actor(n),
      state: "",
      body: "",
      url,
      path: null,
      line: null,
      ...extra,
    });
    const commits: NonNullable<Activity["commits"]> = [];
    const authors: string[] = [];
    const mine: NonNullable<Activity["commits"]> = [];
    for (const n of fresh) {
      switch (n.__typename) {
        case "PullRequestCommit": {
          const c = n.commit;
          const login = str(c?.author?.user, "login");
          const committer = str(c?.committer?.user, "login");
          const sha = str(c, "abbreviatedOid") || short(str(c, "oid"));
          const who = login || str(c?.author, "name");
          if ((login && eqi(login, me)) || (!login && committer && eqi(committer, me))) {
            mine.push({ sha, headline: str(c, "messageHeadline"), author: me });
          } else {
            commits.push({ sha, headline: str(c, "messageHeadline"), author: who });
            if (who && !authors.includes(who)) authors.push(who);
          }
          break;
        }
        case "HeadRefForcePushedEvent": {
          items.push(event("force_push", n, { sha: str(n?.afterCommit, "abbreviatedOid") }));
          break;
        }
        case "ReviewRequestedEvent":
        case "ReviewRequestRemovedEvent":
          items.push(event(n.__typename === "ReviewRequestedEvent" ? "review_requested" : "review_request_removed", n, { subject: reviewerOf(n?.requestedReviewer) }));
          break;
        case "ReviewDismissedEvent":
          items.push(event("review_dismissed", n, { subject: str(n?.review?.author, "login"), body: str(n, "dismissalMessage") }));
          break;
        case "MergedEvent":
          items.push(event("merged", n));
          break;
        case "ClosedEvent":
          if (!merged) items.push(event("closed", n));
          break;
        case "ReopenedEvent":
          items.push(event("reopened", n));
          break;
        case "ReadyForReviewEvent":
          items.push(event("ready", n));
          break;
        case "ConvertToDraftEvent":
          items.push(event("draft", n));
          break;
      }
    }
    if (commits.length) items.push(event("commits", null, { author: authors.join(", "), commits, url: `${url}/commits` }));
    if (mine.length) items.push(event("commits", null, { author: me, commits: mine, url: `${url}/commits` }));
  }

  /** The open PR's head: its checks' outcome (once per commit and outcome) and merge conflicts appearing. */
  private headState(pull: any, known: Followed | null, next: Followed, items: Activity[], ownId: () => number): void {
    const url = str(pull, "url");
    const base = (kind: string, extra: Partial<Activity>): Activity => ({ kind, id: ownId(), author: "", state: "", body: "", url, path: null, line: null, ...extra });
    const mergeable = str(pull, "mergeable");
    const was = known?.mergeable;
    if (mergeable === "CONFLICTING" && known !== null && was !== undefined && was !== "CONFLICTING") {
      items.push(base("conflict", { subject: str(pull, "baseRefName") }));
    }
    // GitHub computes it lazily: UNKNOWN keeps what was known.
    next.mergeable = mergeable === "MERGEABLE" || mergeable === "CONFLICTING" ? mergeable : (was ?? "");

    const head = nodes(pull?.commits)[0]?.commit;
    const sha = str(head, "oid");
    if (!sha) return;
    const rollup = head?.statusCheckRollup;
    const state = str(rollup, "state");
    const outcome = state === "SUCCESS" ? "SUCCESS" : state === "FAILURE" || state === "ERROR" ? "FAILURE" : null;
    const told = known?.checks_sha === sha ? [...(known.checks_told ?? [])] : [];
    const looked = known !== null && known.checks_sha !== undefined;
    if (outcome && !told.includes(outcome)) {
      told.push(outcome);
      if (looked) {
        const failing = outcome === "FAILURE" ? failingChecks(rollup) : [];
        items.push(
          base("checks", {
            state: outcome,
            sha: str(head, "abbreviatedOid") || short(sha),
            url: `${url}/checks`,
            checks: failing.slice(0, CHECKS_LISTED),
            more_checks: failing.length > CHECKS_LISTED || (outcome === "FAILURE" && rollup?.contexts?.pageInfo?.hasNextPage === true),
          }),
        );
      }
    }
    next.checks_sha = sha;
    next.checks_told = told;
  }
}

const FAILED = ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"];

/** The failing checks of a rollup, by name and link. */
export function failingChecks(rollup: any): CheckRef[] {
  return nodes(rollup?.contexts).flatMap((n): CheckRef[] => {
    if (n?.__typename === "CheckRun") {
      return n.status === "COMPLETED" && FAILED.includes(str(n, "conclusion")) ? [{ name: str(n, "name"), url: str(n, "detailsUrl") }] : [];
    }
    if (n?.__typename === "StatusContext") {
      return FAILED.includes(str(n, "state")) ? [{ name: str(n, "context"), url: str(n, "targetUrl") }] : [];
    }
    return [];
  });
}

function reviewerOf(who: any): string {
  const type = who?.__typename;
  return type === "Team" ? str(who, "combinedSlug") : str(who, "login");
}

/** State changes and pushes: the user's own are noted, never woken for (checks and conflicts have no author). */
const STATE_KINDS = ["commits", "force_push", "review_requested", "review_request_removed", "review_dismissed", "merged", "closed", "reopened", "ready", "draft"];
const ownChange = (a: Activity, me: string) => me !== "" && STATE_KINDS.includes(a.kind) && eqi(a.author, me);

/** Items as the user's notifications get them: each with its one-line summary. */
const shown = (items: Activity[]) => items.map((a) => ({ ...a, summary: summary(a) }));

/** Why nothing in `items` woke the agent. */
function quietReason(items: Activity[], rules: Partial<Record<WakeKey, boolean>>, me: string): string {
  if (items.every((a) => !actionable(a))) return "An approval without a comment asks nothing of the agent";
  if (items.every((a) => !actionable(a) || ownChange(a, me))) return "Done by your own account";
  return Object.keys(rules).length ? "This session's rules note these quietly" : "Set to be noted quietly";
}

/** The quiet note put in a session's chat. */
export function noteText(pr: PrActivity): string {
  return [`${pr.repo}#${pr.number} ${pr.title}`, ...pr.items.map((a) => `• ${summary(a)}`), pr.url].join("\n");
}

function structuredCloneish<T>(v: T): T {
  return JSON.parse(JSON.stringify(v));
}

function nodes(conn: any): any[] {
  return Array.isArray(conn?.nodes) ? conn.nodes : [];
}

function lineOf(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

export function activity(kind: string, n: any, state: string): Activity {
  return {
    kind,
    id: databaseId(n) ?? 0,
    author: str(n?.author, "login"),
    state,
    body: str(n, "body"),
    url: str(n, "url"),
    path: null,
    line: null,
  };
}

/**
 * The session that takes a PR's activity, so it goes to one session only: of the
 * sessions that follow it (linked to it or on its branch alike, all unarchived), skip
 * workers whose orchestrator follows it too (the orchestrator decides), then take the
 * one active last.
 */
export function target(linking: Session[]): Session | null {
  const ids = new Set(linking.map((s) => s.id));
  let best: Session | null = null;
  for (const s of linking) {
    if (s.orchestrator_id && ids.has(s.orchestrator_id)) continue;
    if (!best || Date.parse(s.last_activity) >= Date.parse(best.last_activity)) best = s;
  }
  return best;
}

/** The cut-off end of a long body is marked so the agent knows to look. */
function clip(body: string): string {
  const trimmed = body.trim();
  const bytes = new TextEncoder().encode(trimmed);
  if (bytes.length <= BODY_LIMIT) return trimmed;
  let end = BODY_LIMIT;
  // Back to a character boundary (not a UTF-8 continuation byte).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${new TextDecoder().decode(bytes.slice(0, end))}… (cut; read the rest on GitHub)`;
}

/** The message a session gets about new activity on its PRs, with what was noted quietly since its last one. */
export function handOverMessage(prs: PrActivity[], orchestrator: boolean, noted: PrActivity[] = []): string {
  const all = prs.flatMap((p) => p.items);
  const reviewOnly = all.every((i) => REVIEW_KINDS.includes(i.kind));
  let out = auraHeader(reviewOnly ? "New review activity on your pull request" : "New activity on your pull request");
  for (const pr of prs) {
    out += `\n## ${pr.repo}#${pr.number} ${pr.title}\n${pr.url}\n`;
    for (const item of pr.items) {
      out += `\n### ${summary(item)}\n${item.url}\n`;
      if (item.kind === "checks") out += checksText(item);
      else if (item.kind === "commits") {
        for (const c of item.commits ?? []) out += `- \`${c.sha}\` ${c.headline}${c.author ? ` (${c.author})` : ""}\n`;
      } else {
        const body = clip(item.body);
        if (body !== "") out += `${body}\n`;
      }
    }
  }
  const earlier = noted.filter((p) => p.items.length > 0);
  if (earlier.length) {
    out += "\n## Noted earlier without waking you\n";
    for (const pr of earlier) for (const item of pr.items) out += `- ${pr.repo}#${pr.number}: ${summary(item)}\n`;
  }
  const has = (...kinds: string[]) => all.some((i) => kinds.includes(i.kind));
  const failed = all.some((i) => i.kind === "checks" && i.state !== "SUCCESS");
  const work = has("review", "comment", "conversation", "review_dismissed", "conflict", "commits", "force_push") || failed;
  out += "\n";
  if (work) {
    out += "Go through each point. Where a change is needed, make it, commit it and push it to the PR's branch. ";
    if (has("commits", "force_push")) out += "Someone else pushed to the branch: pull their commits before you change anything. ";
    if (has("conflict")) out += "For merge conflicts, bring the base branch in, resolve them and push. ";
    if (failed) out += "For failing checks, find the cause (the log tails are above where Aura could read them); fix it, or say why this PR did not cause it. ";
    out += "Where you disagree, or a point needs the user's decision, leave the code alone and say why. ";
  } else {
    out += "Nothing here asks for a change by itself: take it into account, and act only if it changes what you were asked to do. ";
  }
  if (has("merged", "closed")) out += "A merged or closed pull request's branch takes no more pushes unless the user asks. ";
  out += "Do not post on GitHub unless the user asked you to. ";
  out += work ? "End with a short summary for the user: what you changed, and what is left for them." : "Answer in a line or two.";
  if (orchestrator) out += " If one of your workers owns this PR, you can hand the work to it.";
  return out;
}

/** The failing checks of a checks item, with their log tails or links. */
function checksText(item: Activity): string {
  if (item.state === "SUCCESS") return "";
  let out = "";
  for (const c of item.checks ?? []) {
    out += `- ${c.name || "A check"}${c.url ? `: ${c.url}` : ""}\n`;
    if (c.log) {
      const fence = c.log.includes("```") ? "````" : "```";
      out += `${fence}\n${c.log}\n${fence}\n`;
    } else if (c.note) out += `  (${c.note})\n`;
  }
  if (item.more_checks) out += "- More checks failed than are listed; see the checks page.\n";
  return out;
}
