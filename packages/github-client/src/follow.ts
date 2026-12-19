// Which pull request events wake a session's agent and which are only noted in its chat.
// Shared by the `github` mod, which keeps a session's own choices with its links, and the
// `pull-requests` mod, which follows the PRs and decides per event.

/** A group of PR events the user can have wake the agent or only noted. */
export interface WakeEvent {
  key: WakeKey;
  label: string;
  /** Aura's default: true wakes the agent, false notes it quietly. */
  wake: boolean;
}

export type WakeKey =
  | "reviews"
  | "changes_requested"
  | "checks_failed"
  | "checks_passed"
  | "conflicts"
  | "closed"
  | "commits"
  | "review_requests"
  | "draft";

export const WAKE_EVENTS: readonly WakeEvent[] = [
  { key: "reviews", label: "New reviews and comments", wake: true },
  { key: "changes_requested", label: "Changes requested", wake: true },
  { key: "checks_failed", label: "Checks failed", wake: true },
  { key: "conflicts", label: "Merge conflicts", wake: true },
  { key: "commits", label: "Commits pushed by someone else", wake: true },
  // A merge asks nothing of the agent: Aura marks the work done instead.
  { key: "closed", label: "Merged, closed or reopened", wake: false },
  { key: "checks_passed", label: "Checks passed", wake: false },
  { key: "review_requests", label: "Review requested or removed", wake: false },
  { key: "draft", label: "Draft or ready for review", wake: false },
];

/** Per event group: true wakes, false notes. A missing group takes the next level's choice. */
export type WakeRules = Partial<Record<WakeKey, boolean>>;

export const isWakeKey = (v: unknown): v is WakeKey => typeof v === "string" && WAKE_EVENTS.some((e) => e.key === v);

/** Rules as stored, validated: unknown groups and non-boolean choices are dropped. */
export function wakeRules(v: unknown): WakeRules {
  const out: WakeRules = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, choice] of Object.entries(v)) if (isWakeKey(k) && typeof choice === "boolean") out[k] = choice;
  return out;
}

/**
 * The global default as the `pull-requests` mod's `followRules` setting keeps it: entries
 * `group=wake` or `group=quiet`; groups not listed take Aura's default.
 */
export function parseRuleList(v: unknown): WakeRules {
  const out: WakeRules = {};
  for (const entry of Array.isArray(v) ? v : []) {
    if (typeof entry !== "string") continue;
    const [k, choice] = entry.split("=");
    if (isWakeKey(k) && (choice === "wake" || choice === "quiet")) out[k] = choice === "wake";
  }
  return out;
}

export const ruleList = (rules: WakeRules): string[] =>
  WAKE_EVENTS.flatMap((e) => (rules[e.key] === undefined ? [] : [`${e.key}=${rules[e.key] ? "wake" : "quiet"}`]));

/** Whether `key` wakes the agent: the session's choice, else the global one, else Aura's default. */
export function wakes(key: WakeKey, session: WakeRules, global: WakeRules): boolean {
  return session[key] ?? global[key] ?? WAKE_EVENTS.find((e) => e.key === key)?.wake ?? true;
}
