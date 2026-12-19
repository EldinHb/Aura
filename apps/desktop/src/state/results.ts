/**
 * Full Result cards (`work.result`), fetched on demand and kept per session
 * and turn. The row's `session.result` shows at once; this fills in the rest
 * (files, tests, git, PRs, workers, the Proof). `result_updated` (the critic
 * finished, a criterion changed) fetches the card again.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { Gap, TurnResult } from "../gen";
import { onWorkEvent, useStore } from "./store";

export type ResultEntry = { status: "loading" } | { status: "ok"; result: TurnResult } | { status: "error"; error: string };

export const useResults = create<{ entries: Record<string, ResultEntry> }>(() => ({ entries: {} }));

const keyOf = (sessionId: string, turnId: string) => `${sessionId}:${turnId}`;

/** Fetch the result of `turnId` in `sessionId`, again if it is there already. */
export async function fetchResult(sessionId: string, turnId: string): Promise<void> {
  const client = useStore.getState().client;
  if (!client) return;
  const key = keyOf(sessionId, turnId);
  const had = useResults.getState().entries[key];
  // A refetch keeps the card it has while the new one loads.
  if (had?.status !== "ok") set(key, { status: "loading" });
  try {
    set(key, { status: "ok", result: await client.workResult(sessionId, turnId) });
  } catch (e) {
    set(key, { status: "error", error: e instanceof Error ? e.message : String(e) });
  }
}

function set(key: string, entry: ResultEntry) {
  useResults.setState((st) => ({ entries: { ...st.entries, [key]: entry } }));
}

/** Put a result the daemon returned (`work.set_criterion`) in place. */
export function storeResult(sessionId: string, result: TurnResult) {
  set(keyOf(sessionId, result.summary.turn_id), { status: "ok", result });
}

/** The full result of `turnId`, fetched when first asked for; null without a turn. */
export function useTurnResult(sessionId: string, turnId: string | null | undefined): ResultEntry | null {
  const entry = useResults((st) => (turnId ? st.entries[keyOf(sessionId, turnId)] : undefined));
  const client = useStore((s) => s.client);
  useEffect(() => {
    if (turnId && client && !useResults.getState().entries[keyOf(sessionId, turnId)]) void fetchResult(sessionId, turnId);
  }, [sessionId, turnId, client]);
  return turnId ? entry ?? { status: "loading" } : null;
}

/** The cached full result of `turnId`, if any. */
export function cachedResult(sessionId: string, turnId: string): TurnResult | null {
  const e = useResults.getState().entries[keyOf(sessionId, turnId)];
  return e?.status === "ok" ? e.result : null;
}

onWorkEvent((ev) => {
  if (ev.type === "result_updated" && useResults.getState().entries[keyOf(ev.session_id, ev.turn_id)]) void fetchResult(ev.session_id, ev.turn_id);
});

/** The gaps Accept asks about first (addendum §2.3): failing or weakened tests, a sensitive path. */
export const SERIOUS_GAPS = new Set(["tests_failing", "tests_weakened", "sensitive_path"]);

const list = (items: string[], max = 3) => (items.length > max ? `${items.slice(0, max).join(", ")} +${items.length - max}` : items.join(", "));

/** A gap in words (addendum §2.3). `titleOf` names the session a collision is with. */
export function gapText(g: Gap, titleOf: (id: string) => string = (id) => id): string {
  switch (g.kind) {
    case "no_tests_ran":
      return "No tests ran";
    case "tests_failing":
      return `${g.count} test ${g.count === 1 ? "command" : "commands"} failing`;
    case "tests_weakened":
      return `Tests skipped or removed: ${list(g.files)}`;
    case "sensitive_path":
      return `Sensitive path touched: ${list(g.paths)}`;
    case "dependency_changed":
      return `Dependencies changed: ${list(g.files)}`;
    case "large_change":
      return `Large change: +${g.added} −${g.deleted}`;
    case "uncommitted":
      return "Uncommitted changes";
    case "not_pushed":
      return `${g.commits} ${g.commits === 1 ? "commit" : "commits"} not pushed`;
    case "base_behind":
      return `${g.commits} ${g.commits === 1 ? "commit" : "commits"} behind ${g.base}`;
    case "criteria_unchecked":
      return `${g.count} ${g.count === 1 ? "criterion" : "criteria"} not checked`;
    case "collision":
      return `Overlaps with ${titleOf(g.with_session)}: ${g.files} ${g.files === 1 ? "file" : "files"}`;
    case "airlock_pending":
      return `${g.count} staged ${g.count === 1 ? "action" : "actions"} waiting`;
  }
}

/** A gap kind in words, for when only the kind is known (the row's `result.gaps`). */
export function gapKindText(kind: string): string {
  const words: Record<string, string> = {
    no_tests_ran: "No tests ran",
    tests_failing: "Tests failing",
    tests_weakened: "Tests skipped or removed",
    sensitive_path: "Sensitive path touched",
    dependency_changed: "Dependencies changed",
    large_change: "Large change",
    uncommitted: "Uncommitted changes",
    not_pushed: "Commits not pushed",
    base_behind: "Behind its base",
    criteria_unchecked: "Criteria not checked",
    collision: "Overlaps another session",
    airlock_pending: "Staged actions waiting",
  };
  return words[kind] ?? kind.replace(/_/g, " ");
}
