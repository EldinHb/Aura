/**
 * What the Desk, the rows and the Inspector show beside work states
 * (addendum §3–§5): staged external actions (the Airlock), envelopes and
 * collisions, for the computer shown. Loaded once connected and kept current
 * by `airlock_changed`, `envelope_changed` and `collisions_changed`.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { AirlockAction, Collision, Envelope, EnvelopeScope } from "../gen";
import { onWorkEvent, useStore } from "./store";

type Views = {
  airlock: Record<string, AirlockAction>;
  envelopes: Record<string, Envelope>;
  /** By repository root: the daemon replaces a repository's whole set. */
  collisions: Record<string, Collision[]>;
};

export const useWorkViews = create<Views>(() => ({ airlock: {}, envelopes: {}, collisions: {} }));

export function putAirlock(a: AirlockAction) {
  useWorkViews.setState((s) => ({ airlock: { ...s.airlock, [a.id]: a } }));
}

export function putEnvelope(e: Envelope) {
  useWorkViews.setState((s) => ({ envelopes: { ...s.envelopes, [e.id]: e } }));
}

onWorkEvent((ev) => {
  if (ev.type === "airlock_changed") putAirlock(ev.action);
  else if (ev.type === "envelope_changed") putEnvelope(ev.envelope);
  else if (ev.type === "collisions_changed") useWorkViews.setState((s) => ({ collisions: { ...s.collisions, [ev.repo_root]: ev.collisions } }));
});

/** Load the staged actions, envelopes and collisions whenever the client changes. An old daemon has none. */
export function useWorkViewsSync() {
  const client = useStore((s) => s.client);
  useEffect(() => {
    useWorkViews.setState({ airlock: {}, envelopes: {}, collisions: {} });
    if (!client) return;
    let live = true;
    client.airlockList({ status: "staged" }).then((list) => live && useWorkViews.setState((s) => ({ airlock: { ...Object.fromEntries(list.map((a) => [a.id, a])), ...s.airlock } })), () => {});
    client.envelopeList().then((list) => live && useWorkViews.setState((s) => ({ envelopes: { ...Object.fromEntries(list.map((e) => [e.id, e])), ...s.envelopes } })), () => {});
    client.collisionList().then((list) => {
      if (!live) return;
      const byRepo: Record<string, Collision[]> = {};
      for (const c of list) (byRepo[c.repo_root] ??= []).push(c);
      useWorkViews.setState((s) => ({ collisions: { ...byRepo, ...s.collisions } }));
    }, () => {});
    return () => {
      live = false;
    };
  }, [client]);
}

/** Staged actions, oldest first. */
export function stagedActions(airlock: Views["airlock"]): AirlockAction[] {
  return Object.values(airlock).filter((a) => a.status === "staged").sort((a, b) => a.staged_at.localeCompare(b.staged_at));
}

/** The envelope of `scope`, if one is set. */
export function envelopeOf(envelopes: Views["envelopes"], scope: EnvelopeScope): Envelope | null {
  return Object.values(envelopes).find((e) => (e.scope.kind === "session" && scope.kind === "session" ? e.scope.session_id === scope.session_id : e.scope.kind === "feature" && scope.kind === "feature" && e.scope.owner_id === scope.owner_id)) ?? null;
}

/** The collisions `sessionId` is in. */
export function collisionsOf(collisions: Views["collisions"], sessionId: string): Collision[] {
  return Object.values(collisions).flat().filter((c) => c.a === sessionId || c.b === sessionId);
}
