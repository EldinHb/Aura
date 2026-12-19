// mod.json. aurad validates it (crates/aura-mods/src/manifest.rs); keep the two in step.

export interface ModPermissions {
  /** Programs the daemon half may run through aura.process.run. */
  process?: string[];
  /** Hosts aura.http.fetch may reach. "*.example.com" matches subdomains. */
  net?: string[];
  sessions?: "none" | "read" | "write";
  git?: boolean;
  agents?: boolean;
  orchestratorTools?: boolean;
  /** Other mods this one may call and listen to. */
  mods?: string[];
  /** Work-state facts it may report: `"pr"` for aura.sessions.reportPr / clearPr. */
  work?: string[];
}

export interface ModSetting {
  key: string;
  type: "string" | "number" | "boolean" | "select" | "string[]";
  label: string;
  description?: string;
  default?: unknown;
  options?: Array<{ value: string; label: string }>;
}

/**
 * What paired computers may use of this mod (docs/design/remote-mods.md). Absent: never offered
 * to them. Even then the user must also turn on "Allow paired computers to use this mod" on this
 * computer; until then, nothing is. Names are exact (letters, digits, `_`), no wildcards.
 */
export interface ModRemote {
  /** `aura.rpc.handle` names paired computers may call. Leave out anything that signs in, signs out or changes this computer's set-up. */
  rpc?: string[];
  /** `aura.emit` names forwarded to them. */
  events?: string[];
  /** Setting keys whose values they may read (never write). */
  settings?: string[];
  /** Its `aura.inbox` items go to them. */
  inbox?: boolean;
  /** Its `aura.notify` notifications go to them. */
  notify?: boolean;
}

export interface ModManifest {
  id: string;
  name: string;
  version: string;
  apiVersion: 1;
  description?: string;
  author?: string;
  daemon?: string;
  ui?: string;
  styles?: string;
  dependsOn?: Record<string, string>;
  permissions?: ModPermissions;
  settings?: ModSetting[];
  remote?: ModRemote;
}
