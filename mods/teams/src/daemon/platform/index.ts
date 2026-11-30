// What differs between the systems the mod runs on: where the app registration comes from, where
// the refresh token is kept, and which programs can be the redirect listener. The platform comes
// from `aura.mod.platform` (aurad's own build target).
//
//              | configuration                    | secret store                    | listener
//   macOS      | printenv                         | Keychain via /usr/bin/security  | python3
//   Windows    | PowerShell: process, user, machine | DPAPI (CurrentUser) via PowerShell | python3, else PowerShell
//   Linux      | not supported (status `unconfigured`)
import type { DaemonApi } from "@aura/mod-sdk/daemon";
import { readConfig, type AppConfig, type ConfigResult } from "../env";
import { Keychain, type SecretStore } from "../keychain";
import { PYTHON_LISTENER, type HelperRunner } from "../listener";
import { DpapiStore } from "./dpapi";
import { powershellListener } from "./listener-ps";
import { POWERSHELL } from "./powershell";
import { readConfigWindows } from "./windows-env";

export interface Platform {
  id: "macos" | "windows";
  /** The secret store's name, for messages: "the Keychain". */
  storeName: string;
  readConfig(): Promise<ConfigResult>;
  secretStore(config: AppConfig): SecretStore;
  /** Listener programs to try, in order. */
  listeners(): HelperRunner[];
  /** Separator of paths in `aura.mod.dataDir`. */
  separator: string;
}

export const UNSUPPORTED = "Teams works on macOS and Windows only: it keeps the sign-in in the macOS Keychain or with Windows data protection.";

/** One sign-in per app registration. */
export const account = (c: AppConfig) => `${c.tenantId}/${c.clientId}`;

export function macos(aura: DaemonApi): Platform {
  return {
    id: "macos",
    storeName: "the Keychain",
    readConfig: () => readConfig(aura),
    secretStore: (c) => new Keychain(aura, account(c)),
    listeners: () => [PYTHON_LISTENER],
    separator: "/",
  };
}

export function windows(aura: DaemonApi, o: { powershell?: string } = {}): Platform {
  const bin = o.powershell ?? POWERSHELL;
  return {
    id: "windows",
    storeName: "Windows data protection",
    readConfig: () => readConfigWindows(aura, { bin }),
    secretStore: (c) => new DpapiStore(aura, account(c), { bin }),
    // python3 when it is really there (on Windows `python3` is often the Microsoft Store's
    // placeholder, which exits at once: then PowerShell, which every Windows has).
    listeners: () => [PYTHON_LISTENER, powershellListener(bin)],
    separator: "\\",
  };
}

/** The platform aurad runs on, or why the mod cannot run there. */
export function platformFor(aura: DaemonApi): Platform | { unsupported: string } {
  if (aura.mod.platform === "macos") return macos(aura);
  if (aura.mod.platform === "windows") return windows(aura);
  return { unsupported: UNSUPPORTED };
}
