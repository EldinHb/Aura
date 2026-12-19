// Which PRs each session works on, as far as this mod knows by itself: the ones its agent opened
// (the URL a `gh pr create` it ran printed) or added (the `add_pull_request` tool), the ones the
// user linked, and the ones the user unlinked (hidden). Kept per session in the mod's own
// storage, so they survive a daemon restart. PR URLs that are only mentioned in a conversation
// (read, reviewed, pasted) are not the session's.
import type { DaemonApi } from "@aura/mod-sdk";
import { parsePr, prKey } from "./collect";
import { commandsOf, ends, ghCommand, ShellSyntax, type Commands } from "./shell";

/** PRs the agent opened or added, kept per session (the latest). */
export const MAX_OPENED = 50;
/** Linked, and unlinked (hidden), PRs per session, at most. */
export const MAX_LIST = 100;
/** A PR URL longer than this is not taken, typed or seen. */
export const MAX_URL = 300;
/** A session's stored document, at most (JSON characters). */
export const MAX_DOC = 16_000;
/** Characters at the end of a command's output that are read for the URL `gh pr create` printed. */
const SCAN_LIMIT = 200_000;

export interface SessionDoc {
  /** Opened by the session's agent (`gh pr create`) or added with the tool, oldest first. */
  opened: string[];
  /** Linked by the user. */
  linked: string[];
  /** Unlinked by the user: not shown, unless the agent adds it again. */
  hidden: string[];
}

/**
 * The PR a finished transcript item opened: only a command (`command_exec`, as every provider
 * maps a shell call) whose command line ends with `gh pr create` (also as `gh -R owner/repo pr
 * create`, by a path, inside `bash -c '…'`; see createsOnePr). Of its output, the last line
 * that is a PR URL and nothing else, which is how gh prints the PR it created. Anything else
 * opens nothing: an agent's or the user's message, `gh pr view`, a `gh pr create` in a comment
 * or a quoted string, one followed by other commands or piped on, a command line that also
 * runs other gh commands or anything in the background, or one this cannot read for certain.
 * The agent's `add_pull_request` tool covers what this leaves out.
 */
export function prsCreatedBy(item: { kind?: string; data?: unknown } | null | undefined): string[] {
  if (item?.kind !== "command_exec" || !item.data || typeof item.data !== "object") return [];
  const data = item.data as { command?: unknown; output?: unknown };
  if (typeof data.command !== "string" || typeof data.output !== "string") return [];
  if (!createsOnePr(data.command)) return [];
  const lines = data.output.slice(-SCAN_LIMIT).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].trim();
    if (!text.startsWith("https://") || text.length > MAX_URL || /\s/.test(text)) continue;
    const pr = parsePr(text);
    if (pr) return [pr.url];
  }
  return [];
}

/**
 * The PR of a pull request Aura's Airlock created for a session: an `airlock_changed` action of
 * kind `pr_create` that ran (`done`) on the user's confirm, with the URL gh printed in its
 * receipt. The agent never ran `gh pr create` itself, so no command output shows it.
 */
export function prCreatedByAirlock(action: unknown): string | null {
  const a = action as { kind?: unknown; status?: unknown; receipt?: { url?: unknown } | null } | null;
  if (a?.kind !== "pr_create" || a.status !== "done") return null;
  const url = a.receipt?.url;
  if (typeof url !== "string" || url.length > MAX_URL) return null;
  return parsePr(url)?.url ?? null;
}

/**
 * Whether the output of `command` ends with what one `gh pr create` printed: it runs exactly
 * one, as its last command, not piped into anything, with nothing in the background and no
 * other gh command anywhere. Then the last PR URL of the output is the created PR's, since
 * the earlier commands' output comes before it.
 */
export function createsOnePr(command: string): boolean {
  let cmds: Commands;
  try {
    cmds = commandsOf(command);
  } catch (e) {
    if (e instanceof ShellSyntax) return false;
    throw e;
  }
  const run = cmds.run.map(ghCommand);
  const last = run.length - 1;
  return (
    last >= 0 &&
    run[last] === "create" &&
    ends(cmds.after[last]) &&
    !cmds.background &&
    run.slice(0, last).every((g) => g === null) &&
    cmds.nested.every((w) => ghCommand(w) === null)
  );
}

/** A stored list of URLs, or none when it is not one. */
const urls = (v: unknown): string[] => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string") : []);

const has = (list: string[], url: string) => list.some((u) => prKey(u) === prKey(url));
const without = (list: string[], url: string) => list.filter((u) => prKey(u) !== prKey(url));

const refuse = (message: string) => Object.assign(new Error(message), { code: "invalid" });

/** A PR URL a user typed, canonical; refused when it is not one, or too long. */
function userPr(url: string): string {
  const pr = url.length <= MAX_URL ? parsePr(url) : null;
  if (!pr) throw refuse(url.length > MAX_URL ? `A URL of at most ${MAX_URL} characters, please` : "Not a GitHub pull request URL");
  return pr.url;
}

export class Sources {
  private docs = new Map<string, SessionDoc>();
  private readonly store;
  private readonly aura: DaemonApi;
  /** What was kept, read once: every operation waits for it, so none is lost to a later read. */
  readonly ready: Promise<void>;
  /** Each session's changes, one after another. */
  private chains = new Map<string, Promise<unknown>>();

  constructor(aura: DaemonApi) {
    this.aura = aura;
    this.store = aura.storage.collection<SessionDoc>("sessions");
    this.ready = this.load().catch((e) => console.warn(`PR status: could not read the sessions' PRs: ${e instanceof Error ? e.message : String(e)}`));
  }

  /**
   * Read what was kept; forget sessions that no longer exist. Documents from before 1.1 hold
   * `detected`: every PR URL the conversation mentioned, which made PRs that were only read,
   * reviewed or pasted the session's. They are dropped, and the document is stored without them;
   * the user's links and unlinks stay.
   */
  private async load(): Promise<void> {
    const existing = new Set((await this.aura.sessions.list()).map((s) => s.id));
    for (const [id, kept] of await this.store.all()) {
      if (!existing.has(id)) {
        await this.store.delete(id);
        continue;
      }
      const doc: SessionDoc = { opened: urls(kept.opened), linked: urls(kept.linked), hidden: urls(kept.hidden) };
      const empty = !doc.opened.length && !doc.linked.length && !doc.hidden.length;
      if (empty) await this.store.delete(id);
      else this.docs.set(id, doc);
      if (!empty && "detected" in kept) await this.store.put(id, doc);
    }
  }

  /** Run `fn` after what was kept is read, and after the session's earlier changes. */
  private change<T>(id: string, fn: () => Promise<T>): Promise<T> {
    // The session's change before this one, taken now: the chain is about to hold this one.
    const before = this.chains.get(id);
    const next = Promise.all([this.ready, before]).catch(() => {}).then(fn);
    const settled = next.catch(() => {});
    this.chains.set(id, settled);
    void settled.then(() => {
      if (this.chains.get(id) === settled) this.chains.delete(id);
    });
    return next;
  }

  private doc(id: string): SessionDoc {
    return this.docs.get(id) ?? { opened: [], linked: [], hidden: [] };
  }

  /** Store the session's document; null when it would be larger than MAX_DOC. */
  private async save(id: string, doc: SessionDoc): Promise<SessionDoc | null> {
    if (JSON.stringify(doc).length > MAX_DOC) return null;
    this.docs.set(id, doc);
    await this.store.put(id, doc);
    return doc;
  }

  /** The PRs linked to the session: the user's and the ones its agent opened or added, without the hidden. */
  linkedOf(id: string): string[] {
    const doc = this.doc(id);
    return [...doc.linked, ...doc.opened].filter((u, i, all) => !has(doc.hidden, u) && all.findIndex((x) => prKey(x) === prKey(u)) === i);
  }

  /** The PRs the session's agent opened or added, minus the unlinked. */
  openedOf(id: string): string[] {
    const doc = this.doc(id);
    return doc.opened.filter((u) => !has(doc.hidden, u));
  }

  /** The PRs the user unlinked from the session. */
  hiddenOf(id: string): string[] {
    return [...this.doc(id).hidden];
  }

  isHidden(id: string, url: string): boolean {
    return has(this.doc(id).hidden, url);
  }

  /** Store `opened` as the session's, the oldest giving way until the document fits; false when nothing fits. */
  private async saveOpened(id: string, doc: SessionDoc, opened: string[]): Promise<boolean> {
    let kept = opened.slice(-MAX_OPENED);
    while (kept.length && !(await this.save(id, { ...doc, opened: kept }))) kept = kept.slice(1);
    return kept.length > 0;
  }

  /**
   * Remember the PRs a `gh pr create` of the session printed; true when one is new. One the
   * user unlinked stays hidden: this is seen, not asked for.
   */
  opened(id: string, urls: string[]): Promise<boolean> {
    if (urls.length === 0) return Promise.resolve(false);
    return this.change(id, async () => {
      const doc = this.doc(id);
      const fresh = urls.filter((u) => !has(doc.opened, u));
      if (fresh.length === 0) return false;
      return this.saveOpened(id, doc, [...doc.opened, ...fresh]);
    });
  }

  /**
   * Add `url` to the session's PRs at its agent's request (the `add_pull_request` tool). Unlike
   * a `gh pr create` seen in the transcript, this is an explicit claim, so a PR the user
   * unlinked is shown again, as a user's link would be. Validated as a URL the user links.
   */
  async add(id: string, url: unknown): Promise<{ url: string; result: "added" | "shown" | "already" }> {
    if (typeof url !== "string" || !url.trim()) throw refuse("url is required: the pull request's GitHub URL, like https://github.com/owner/repo/pull/123");
    const pr = userPr(url);
    return this.change(id, async () => {
      const doc = this.doc(id);
      const hidden = has(doc.hidden, pr);
      if (!hidden && (has(doc.opened, pr) || has(doc.linked, pr))) return { url: pr, result: "already" as const };
      // Newest last, so the cap drops older ones first; it is the last to go when nothing else fits.
      const saved = await this.saveOpened(id, { ...doc, hidden: without(doc.hidden, pr) }, [...without(doc.opened, pr), pr]);
      if (!saved) throw refuse("This session keeps too many pull requests to add another");
      return { url: pr, result: hidden ? ("shown" as const) : ("added" as const) };
    });
  }

  /** Link `url` to the session (shown again if it was unlinked). */
  async link(id: string, url: string): Promise<string> {
    const pr = userPr(url);
    return this.change(id, async () => {
      const doc = this.doc(id);
      if (has(doc.linked, pr) && !has(doc.hidden, pr)) return pr;
      if (!has(doc.linked, pr) && doc.linked.length >= MAX_LIST) throw refuse(`At most ${MAX_LIST} pull requests can be linked to a session`);
      const saved = await this.save(id, { ...doc, linked: has(doc.linked, pr) ? doc.linked : [...doc.linked, pr], hidden: without(doc.hidden, pr) });
      if (!saved) throw refuse("This session keeps too many pull requests to link another");
      return pr;
    });
  }

  /** Unlink `url` from the session: no longer linked, and hidden however it is found. */
  async unlink(id: string, url: string): Promise<void> {
    const pr = userPr(url);
    return this.change(id, async () => {
      const doc = this.doc(id);
      if (!has(doc.hidden, pr) && doc.hidden.length >= MAX_LIST) throw refuse(`At most ${MAX_LIST} pull requests can be unlinked from a session`);
      const saved = await this.save(id, { ...doc, linked: without(doc.linked, pr), hidden: has(doc.hidden, pr) ? doc.hidden : [...doc.hidden, pr] });
      if (!saved) throw refuse("This session keeps too many pull requests to unlink another");
    });
  }

  /** Sessions that link, opened or added `url` (not hiding it). */
  sessionsOf(url: string): string[] {
    return [...this.docs.keys()].filter((id) => this.linkedOf(id).some((u) => prKey(u) === prKey(url)));
  }

  forget(id: string): Promise<void> {
    return this.change(id, async () => {
      this.docs.delete(id);
      await this.store.delete(id);
    });
  }
}
