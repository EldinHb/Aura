/**
 * The daemon's work settings (docs: target-flow-spec §3.2): when the desktop
 * notifies, the sound for work that is ready, whether j/k open sessions, when
 * done work is archived and which commands count as tests. Kept on this
 * computer's daemon (`settings.get` / `settings.set`), read once it is
 * connected and written through `saveWorkSetting`.
 */
import { useEffect } from "react";
import { create } from "zustand";
import type { RpcClient } from "../lib/rpc";
import { selectLocalClient, useStore, type WaitingSound } from "./store";

export type WorkSettings = {
  "notify.needs_you": boolean;
  "notify.review": boolean;
  "notify.failed": boolean;
  "notify.merged": boolean;
  "sound.ready": WaitingSound;
  "sidebar.jk_opens": boolean;
  /** 0: never. */
  "work.done_archive_days": number;
  "work.test_patterns": string[];
  /** Hours away after which the Handover screen shows instead of the recap strip; 0: never. */
  "handover.after_hours": number;
  /** Warn about worktrees that change the same files. */
  "collision.enabled": boolean;
  /** Notify when an agent's push, PR or comment is staged for the user. */
  "notify.airlock": boolean;
  /** How long a staged action's confirm is held. */
  "airlock.hold_ms": number;
  /** `hold`, or `dialog` for a confirmation dialog instead (accessibility). */
  "airlock.confirm_style": "hold" | "dialog";
};

/** The daemon's default `work.test_patterns` (aura-core work.rs), mirrored. */
export const TEST_PATTERNS_DEFAULT = ["test", "pytest", "jest", "vitest", "cargo test", "cargo nextest", "go test", "dotnet test", "mvn test", "gradle test", "npm test", "npm run test", "pnpm test", "yarn test", "bun test", "deno test"];

export const workSettingsDefaults: WorkSettings = {
  "notify.needs_you": true,
  "notify.review": true,
  "notify.failed": true,
  "notify.merged": false,
  "sound.ready": "soft",
  "sidebar.jk_opens": false,
  "work.done_archive_days": 7,
  "work.test_patterns": TEST_PATTERNS_DEFAULT,
  "handover.after_hours": 3,
  "collision.enabled": true,
  "notify.airlock": true,
  "airlock.hold_ms": 800,
  "airlock.confirm_style": "hold",
};

type Key = keyof WorkSettings;
const KEYS = Object.keys(workSettingsDefaults) as Key[];

/** A stored value as its setting's type; a value the daemon cannot have stored falls back to the default. */
export function parseWorkSetting<K extends Key>(key: K, raw: string | null): WorkSettings[K] {
  const fallback = workSettingsDefaults[key];
  if (raw === null) return fallback;
  if (typeof fallback === "boolean") return (raw === "true" ? true : raw === "false" ? false : fallback) as WorkSettings[K];
  if (typeof fallback === "number") {
    const n = Number(raw.trim());
    return (raw.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : fallback) as WorkSettings[K];
  }
  if (Array.isArray(fallback)) {
    try {
      const list: unknown = JSON.parse(raw);
      return (Array.isArray(list) && list.every((p) => typeof p === "string") ? list : fallback) as WorkSettings[K];
    } catch {
      return fallback;
    }
  }
  if (key === "airlock.confirm_style") return (raw === "dialog" || raw === "hold" ? raw : fallback) as WorkSettings[K];
  return raw as WorkSettings[K];
}

/** How a value is stored: booleans and numbers as text, the test patterns as a JSON array. */
function serialize(value: WorkSettings[Key]): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value);
}

export const useWorkSettings = create<WorkSettings & { loaded: boolean }>(() => ({ ...workSettingsDefaults, loaded: false }));

/** Read every work setting from `client`; one the daemon does not know keeps its default. */
export async function loadWorkSettings(client: Pick<RpcClient, "getSetting">): Promise<void> {
  const values = await Promise.all(KEYS.map((k) => client.getSetting(k).then((raw) => parseWorkSetting(k, raw), () => workSettingsDefaults[k])));
  useWorkSettings.setState({ ...(Object.fromEntries(KEYS.map((k, i) => [k, values[i]])) as WorkSettings), loaded: true });
}

/** Save one work setting on this computer's daemon; shown at once, put back if the daemon refuses it. */
export async function saveWorkSetting<K extends Key>(key: K, value: WorkSettings[K]): Promise<void> {
  const client = selectLocalClient(useStore.getState());
  if (!client) throw new Error("not connected to the daemon");
  const before = useWorkSettings.getState()[key];
  useWorkSettings.setState({ [key]: value } as Partial<WorkSettings>);
  try {
    await client.setSetting(key, serialize(value));
  } catch (e) {
    useWorkSettings.setState({ [key]: before } as Partial<WorkSettings>);
    throw e;
  }
}

/** Load the work settings whenever this computer's daemon (re)connects. */
export function useWorkSettingsSync() {
  const client = useStore(selectLocalClient);
  useEffect(() => {
    if (client) void loadWorkSettings(client);
  }, [client]);
}
