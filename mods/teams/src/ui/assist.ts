// The writing assistant's data: the models the daemon half can run (`assistModels`, read once per
// account and on request), the user's last choice of provider and model (kept in the mod's
// storage, falling back to the settings' defaults), and running or cancelling a suggestion.
import { useEffect, useSyncExternalStore } from "react";
import { RPC, type AssistModel, type AssistModels, type AssistParams, type AssistProvider, type AssistResult } from "../shared/types";
import { getCtx } from "./ctx";
import { message, useTeams } from "./store";

export const PROVIDER_LABEL: Record<AssistProvider, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };
/** "Claude", "Codex", "OpenCode"; an unknown provider by its own name. */
export const providerName = (p: string) => (Object.prototype.hasOwnProperty.call(PROVIDER_LABEL, p) ? PROVIDER_LABEL[p as AssistProvider] : p);

export type ModelsState =
  | { kind: "loading" }
  | { kind: "ready"; models: AssistModels }
  | { kind: "error"; message: string };

let state: ModelsState = { kind: "loading" };
/** The account the models were (or are being) read for: set before the answer comes, so views mounting meanwhile do not ask again. */
let loadedFor = -1;
const listeners = new Set<() => void>();
const setState = (s: ModelsState) => {
  state = s;
  listeners.forEach((fn) => fn());
};

/** Reads the models again (after installing a CLI, or a failure). */
export function reloadModels(): Promise<void> {
  const ctx = getCtx();
  const account = useTeams.getState().account;
  loadedFor = account;
  if (!ctx) {
    setState({ kind: "error", message: "not connected" });
    return Promise.resolve();
  }
  setState({ kind: "loading" });
  // An answer for an earlier account (a read still on the way when it changed) is dropped.
  return ctx.rpc<AssistModels>(RPC.assistModels).then(
    (models) => {
      if (loadedFor !== account) return;
      setState(models && Array.isArray(models.providers) ? { kind: "ready", models } : { kind: "error", message: "the assistant answered nothing usable" });
    },
    (e: unknown) => {
      if (loadedFor === account) setState({ kind: "error", message: message(e) });
    },
  );
}

/** The models, read when first needed (and again under another account). */
export function useAssistModels(): ModelsState {
  const s = useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => state, () => state);
  const account = useTeams((t) => t.account);
  useEffect(() => {
    if (loadedFor !== account) void reloadModels();
  }, [account]);
  return s;
}

/** For tests. */
export function resetAssistModels() {
  state = { kind: "loading" };
  loadedFor = -1;
}

export interface Choice {
  provider: AssistProvider;
  /** Null: the provider's default. */
  model: string | null;
}

/** `ctx.storage` key of the last provider and model the user picked. */
export const CHOICE_KEY = "assistChoice";

export function modelsOf(models: AssistModels, provider: AssistProvider): AssistModel[] {
  return models.providers.find((p) => p.provider === provider)?.models ?? [];
}

/** The user's last choice while it is still installed; else the settings' defaults; else the first provider. */
export function resolveChoice(models: AssistModels, saved: unknown): Choice | null {
  const has = (provider: unknown, model: unknown): provider is AssistProvider =>
    typeof provider === "string" && models.providers.some((p) => p.provider === provider && (model === null || p.models.some((m) => m.id === model)));
  if (saved && typeof saved === "object") {
    const { provider, model } = saved as { provider?: unknown; model?: unknown };
    const m = typeof model === "string" ? model : null;
    if (has(provider, m)) return { provider, model: m };
  }
  const d = models.defaults;
  if (d?.provider && has(d.provider, d.model ?? null)) return { provider: d.provider, model: d.model ?? null };
  const first = models.providers[0];
  if (!first) return null;
  return { provider: first.provider, model: first.models.find((m) => m.isDefault)?.id ?? null };
}

export const savedChoice = (): unknown => getCtx()?.storage.get(CHOICE_KEY);
export const saveChoice = (c: Choice) => getCtx()?.storage.set(CHOICE_KEY, c);

/** "Claude · Haiku 4.5", "Codex · default". */
export function choiceLabel(models: AssistModels | null, c: Choice): string {
  const name = c.model === null ? "default" : (models ? modelsOf(models, c.provider).find((m) => m.id === c.model)?.displayName : null) ?? c.model;
  return `${providerName(c.provider)} · ${name}`;
}

/** A request id the daemon half accepts ([A-Za-z0-9_-]{1,64}). */
export const newRequestId = () => `a-${crypto.randomUUID()}`;

/** Asks for a suggestion; rejects with the daemon half's `code` (invalid, unavailable, cancelled, timeout, busy, failed, signed_out). */
export function runAssist(params: AssistParams): Promise<AssistResult> {
  const ctx = getCtx();
  if (!ctx) return Promise.reject(new Error("not connected"));
  return ctx.rpc<AssistResult>(RPC.assist, params);
}

export function cancelAssist(requestId: string) {
  void getCtx()?.rpc(RPC.assistCancel, { requestId }).catch(() => {});
}

/** What to say when a suggestion fails; null when the user cancelled it. */
export function assistError(e: unknown, provider: AssistProvider): string | null {
  const code = (e as { code?: unknown })?.code;
  switch (code) {
    case "cancelled":
      return null;
    case "timeout":
      return "The model took too long to answer. Try again, or pick a faster model.";
    case "busy":
      return "Another suggestion is still running. Wait for it, or cancel it.";
    case "unavailable":
      // The daemon half's reason, the same the picker shows ("needs a newer Aura", "update Codex" …).
      return `${providerName(provider)} can't be used here: ${message(e)}`;
    case "signed_out":
      return "Sign in to Teams to use the writing assistant.";
    default:
      return message(e);
  }
}
