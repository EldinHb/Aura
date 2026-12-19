/**
 * The work of the computers not shown (addendum §1.2: "Remote computers:
 * included"): their leaders in Needs you and Ready, from the sessions every
 * connected computer keeps current in the background (state/computers.ts),
 * and their staged actions, loaded from each and kept current by its
 * `airlock_changed` events. The Desk lists them with their computer's name;
 * acting on one goes to that computer's daemon.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { AirlockAction, Session, WorkState } from "../gen";
import type { RpcClient } from "../lib/rpc";
import { connectedComputers, onRemoteClientsChange } from "./computers";
import { forestOf } from "./forest";
import { useStore } from "./store";
import { workQueues, type QueueKind } from "./work";

/** Leaders of `sessions` with their work state, archived ones left out. */
function leadersOf(sessions: Record<string, Session>): { session: Session; state: WorkState }[] {
  const forest = forestOf(sessions);
  return Object.values(sessions).filter((s) => !s.archived && forest.leaderOf(s) === s).map((s) => ({ session: s, state: forest.rollupOf(s) }));
}

export type ElsewhereQueues = { computer: string; queues: Record<QueueKind, Session[]> }[];

const cache = new WeakMap<Record<string, Record<string, Session>>, Map<string, ElsewhereQueues>>();

/** The queues of every computer but `shown`, in the switcher's order; cached per sessions snapshot. */
export function elsewhereQueues(all: Record<string, Record<string, Session>>, shown: string): ElsewhereQueues {
  let byShown = cache.get(all);
  if (!byShown) cache.set(all, (byShown = new Map()));
  const hit = byShown.get(shown);
  if (hit) return hit;
  const out = Object.entries(all).filter(([id]) => id !== shown).map(([computer, sessions]) => ({ computer, queues: workQueues(leadersOf(sessions)) }));
  byShown.set(shown, out);
  return out;
}

/** Staged actions on each computer, by computer then id. The shown computer's are in state/workViews.ts. */
export const useElsewhereAirlock = create<{ byComputer: Record<string, Record<string, AirlockAction>> }>(() => ({ byComputer: {} }));

function put(computer: string, a: AirlockAction) {
  useElsewhereAirlock.setState((s) => ({ byComputer: { ...s.byComputer, [computer]: { ...s.byComputer[computer], [a.id]: a } } }));
}

/** Follow the staged actions of every connected computer; the shown one's are followed with the rest of its view. */
export function useElsewhereSync() {
  const shown = useStore((s) => s.computer);
  useEffect(() => {
    let offs: (() => void)[] = [];
    const follow = () => {
      offs.forEach((f) => f());
      offs = [];
      useElsewhereAirlock.setState({ byComputer: {} });
      for (const { id, client } of connectedComputers()) {
        if (id === shown) continue;
        offs.push(followOne(id, client));
      }
    };
    follow();
    const offClients = onRemoteClientsChange(follow);
    return () => {
      offClients();
      offs.forEach((f) => f());
    };
  }, [shown]);
}

function followOne(id: string, client: RpcClient): () => void {
  const load = () => client.airlockList({ status: "staged" }).then((list) => list.forEach((a) => put(id, a)), () => {});
  const offEvent = client.onEvent((ev) => {
    if (ev.type === "airlock_changed") put(id, ev.action);
  });
  const offState = client.onState((s) => {
    if (s === "open") void load();
  });
  if (client.state === "open") void load();
  return () => {
    offEvent();
    offState();
  };
}
