// The PRs sessions follow, from the `github` mod, which owns session links
// (former `Session.pulls`, `Manager::record_pull` and the `session.links.v1.*`
// settings that follow.rs read):
//   session.prs           {sessionId}       → string[]   PR URLs the session is linked to or opened from its branch
//   sessions.prs          {}                → Record<sessionId, string[]>
//   session.followsReviews {sessionId}      → boolean    false when the user turned follow-ups off for it
//   pulls.record          {sessionId, url}  → records the PR opened from the session's branch
//   session.wakeRules     {sessionId}       → WakeRules  which PR events wake the session's agent (its own choices)
// and from the `pr-status` mod, which knows the PRs a session works on:
//   sessions.prs          {}                → Record<sessionId, {prs, hidden}>  PRs its agent opened or added
//                                              or the user linked in the PR panel, and the ones the user unlinked
import type { DaemonApi, Session } from "@aura/mod-sdk";
import { wakeRules, type WakeRules } from "@aura/github-client";
import { parsePrUrl } from "./github";
import { eqi, message } from "./util";

export type PrId = [string, number];

/** Parsed, deduplicated (case-insensitively) PR ids of `urls`. */
export function prIds(urls: unknown): PrId[] {
  const out: PrId[] = [];
  for (const url of Array.isArray(urls) ? urls : []) {
    if (typeof url !== "string") continue;
    const id = parsePrUrl(url);
    if (id && !out.some(([r, n]) => eqi(r, id[0]) && n === id[1])) out.push(id);
  }
  return out;
}

export class Links {
  constructor(private aura: DaemonApi) {}

  private call<T>(name: string, params: unknown): Promise<T> {
    return this.aura.mods.call<T>("github", name, params);
  }

  /** Session id -> PR URLs, for every session the github mod has links for. */
  async all(): Promise<Record<string, string[]>> {
    try {
      const v = await this.call<Record<string, string[]>>("sessions.prs", {});
      return v && typeof v === "object" ? v : {};
    } catch (e) {
      console.debug(`session links unavailable: ${message(e)}`);
      return {};
    }
  }

  /** The PRs of sessions the user still has (not archived), in session order. */
  async unarchivedPrs(sessions?: Session[]): Promise<PrId[]> {
    const list = sessions ?? (await this.aura.sessions.list());
    const links = await this.all();
    const out: PrId[] = [];
    for (const s of list.filter((s) => !s.archived)) {
      for (const id of prIds(links[s.id])) if (!out.some((x) => x[0] === id[0] && x[1] === id[1])) out.push(id);
    }
    return out;
  }

  /** Whether review activity may go to the session (the links dialog can turn it off). */
  async followsReviews(sessionId: string): Promise<boolean> {
    try {
      return (await this.call<boolean>("session.followsReviews", { sessionId })) !== false;
    } catch (e) {
      console.debug(`follow-up preference of ${sessionId} unavailable: ${message(e)}`);
      return true;
    }
  }

  /**
   * Session id -> the PR URLs the session works on and the ones the user unlinked from it, as
   * the `pr-status` mod knows them; empty when that mod is off or not there (the follow-ups then
   * see only the github mod's links and the branch PRs they resolve).
   */
  async worked(): Promise<Record<string, { prs: string[]; hidden: string[] }>> {
    try {
      const v = await this.aura.mods.call<Record<string, unknown>>("pr-status", "sessions.prs", {});
      if (!v || typeof v !== "object" || Array.isArray(v)) return {};
      const urls = (x: unknown) => (Array.isArray(x) ? x.filter((u): u is string => typeof u === "string") : []);
      const out: Record<string, { prs: string[]; hidden: string[] }> = {};
      for (const [sid, e] of Object.entries(v)) {
        const entry = e as { prs?: unknown; hidden?: unknown } | null;
        if (entry && typeof entry === "object") out[sid] = { prs: urls(entry.prs), hidden: urls(entry.hidden) };
      }
      return out;
    } catch (e) {
      console.debug(`PRs sessions work on unavailable: ${message(e)}`);
      return {};
    }
  }

  /** The session's own choices of which PR events wake its agent; none when unavailable. */
  async wakeRules(sessionId: string): Promise<WakeRules> {
    try {
      return wakeRules(await this.call<unknown>("session.wakeRules", { sessionId }));
    } catch (e) {
      console.debug(`wake-up rules of ${sessionId} unavailable: ${message(e)}`);
      return {};
    }
  }

  /** Record the PR opened from the session's branch. */
  record(sessionId: string, url: string): Promise<unknown> {
    return this.call("pulls.record", { sessionId, url });
  }
}
