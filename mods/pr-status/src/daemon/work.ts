// Aura's work states read pull request state from this mod: every fresh read of a PR is
// reported (`aura.sessions.reportPr`) for each session it came from (the worker, when a worker
// opened it; Aura rolls it up to the leader). A merge counts as accepting the work there.
import type { DaemonApi, PrFact, Session } from "@aura/mod-sdk";
import { messageOf } from "@aura/github-client";
import type { PrRef, PrStatus } from "../shared/types";
import { prKey, sessionTree } from "./collect";

/** A report that only says "still the same" is sent again after this long, so Aura can tell stale data. */
export const RESEND_MS = 5 * 60_000;

/** The PR state Aura keeps, from a status read at `readAt`. */
export function toPrFact(status: PrStatus, readAt: number): PrFact {
  const decision = status.merge.reviewDecision;
  const review: PrFact["review"] =
    decision === "APPROVED"
      ? "approved"
      : decision === "CHANGES_REQUESTED"
        ? "changes_requested"
        : decision === "REVIEW_REQUIRED" || status.reviewers.pending.length > 0
          ? "required"
          : "none";
  // Positively ready only: blocked, behind or still being worked out by GitHub is not.
  const conflicts = status.merge.mergeable === "CONFLICTING" || status.merge.mergeStateStatus === "DIRTY";
  const mergeable = conflicts ? false : status.readiness?.ready === true ? true : null;
  return {
    url: status.url,
    repo: status.repo,
    number: status.number,
    title: status.title,
    state: status.state,
    checks: status.checks.state,
    checks_passed: status.checks.passing,
    checks_total: status.checks.total,
    review,
    mergeable,
    merge_queued: status.mergeQueued === true,
    head_sha: status.merge.headSha || null,
    head_ref: status.merge.headRef || null,
    base_ref: status.baseRef || null,
    merge_commit: status.mergeCommit ?? null,
    // Set by Aura to this mod's id.
    source: "",
    checked_at: new Date(readAt).toISOString(),
  };
}

/** Sends PR state to Aura, once per change (and again after RESEND_MS). */
export class WorkReporter {
  private sent = new Map<string, { fact: string; at: number }>();

  constructor(
    private readonly aura: DaemonApi,
    private readonly now: () => number = Date.now,
  ) {}

  /** Report a PR read at `readAt` for each session it came from. */
  async report(ref: PrRef, status: PrStatus, readAt: number): Promise<void> {
    const fact = toPrFact(status, readAt);
    const { checked_at: _, ...same } = fact;
    const text = JSON.stringify(same);
    for (const { sessionId } of ref.sources) {
      const key = `${sessionId}\n${prKey(ref.url)}`;
      const before = this.sent.get(key);
      // A merged or closed PR does not change: told once.
      const final = fact.state === "merged" || fact.state === "closed";
      if (before && before.fact === text && (final || this.now() - before.at < RESEND_MS)) continue;
      try {
        await this.aura.sessions.reportPr(sessionId, fact);
        this.sent.set(key, { fact: text, at: this.now() });
      } catch (e) {
        console.warn(`PR status: could not report ${ref.url} for its session: ${messageOf(e)}`);
      }
    }
  }

  /** The user unlinked `url` from the session: Aura forgets it there. */
  async clear(sessionId: string, url: string): Promise<void> {
    this.sent.delete(`${sessionId}\n${prKey(url)}`);
    try {
      await this.aura.sessions.clearPr(sessionId, url);
    } catch (e) {
      console.warn(`PR status: could not unlink ${url} for its session: ${messageOf(e)}`);
    }
  }
}

/**
 * Leaders whose work waits on a PR, so their PRs are read even when no one looks at them:
 * a PR Aura knows open (or as a draft) somewhere in the tree, or one an agent in the tree
 * opened that Aura has not heard of yet. (A PR the user links is linked on screen, so read.)
 */
export function workTrees(sessions: Session[], openedOf: (id: string) => string[]): string[] {
  const out: string[] = [];
  for (const leader of sessions) {
    if (leader.orchestrator_id || leader.archived) continue;
    const tree = sessionTree(sessions, leader.id).map((t) => t.session).filter((s) => !s.archived);
    const known = new Set(tree.flatMap((s) => (s.prs ?? []).map((p) => prKey(p.url))));
    const open = tree.some((s) => (s.prs ?? []).some((p) => p.state === "open" || p.state === "draft"));
    const unheard = tree.some((s) => openedOf(s.id).some((url) => !known.has(prKey(url))));
    if (open || unheard) out.push(leader.id);
  }
  return out;
}
