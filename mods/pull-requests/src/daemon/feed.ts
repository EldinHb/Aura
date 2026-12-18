// The follow-ups' event feed: per pull request, what the poller detected and what became of
// it: which session it woke or noted it quietly to, or why it went to nobody, and when. Kept
// in the mod's storage, capped, for the Inspector's "PR events" section.
import type { Collection, DaemonApi } from "@aura/mod-sdk";
import { message } from "./util";

export const FEED_NAMESPACE = "pr-follow-feed";
/** Entries kept per PR (the latest). */
export const FEED_ENTRIES = 100;
/** PRs kept (the latest updated). */
export const FEED_PRS = 200;

/**
 * woken: handed to the session in a message that starts a turn (`delivered_at` once sent, null
 * while it waits for the session to be free); quiet: noted in the session's chat without a
 * turn; skipped: given to no session, `reason` says why.
 */
export type Delivery = "woken" | "quiet" | "skipped";

export interface FeedEntry {
  /** `kind:id` of the activity; unique within the PR. */
  key: string;
  /** When it was detected. */
  at: string;
  kind: string;
  summary: string;
  author: string;
  url: string;
  delivery: Delivery;
  reason: string | null;
  session: { id: string; title: string } | null;
  delivered_at: string | null;
}

export interface FeedPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  updated: string;
  entries: FeedEntry[];
}

export class Feed {
  private docs = new Map<string, FeedPr>();
  private store: Collection<FeedPr>;
  /** Writes per PR, in order. */
  private saving = new Map<string, Promise<unknown>>();

  constructor(private aura: DaemonApi) {
    this.store = aura.storage.collection<FeedPr>(FEED_NAMESPACE);
  }

  async load(): Promise<void> {
    for (const [id, doc] of await this.store.all()) {
      if (doc && typeof doc === "object" && Array.isArray(doc.entries)) this.docs.set(id, doc);
    }
  }

  get(id: string): FeedPr | null {
    return this.docs.get(id) ?? null;
  }

  /** PR ids whose feed names the session. */
  ofSession(sessionId: string): string[] {
    return [...this.docs.entries()].filter(([, d]) => d.entries.some((e) => e.session?.id === sessionId)).map(([id]) => id);
  }

  /** Add entries to a PR's feed (an entry with a key already there replaces it). */
  add(id: string, pr: { repo: string; number: number; title: string; url: string }, entries: FeedEntry[]): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    const doc = this.docs.get(id) ?? { ...pr, updated: "", entries: [] };
    const keys = new Set(entries.map((e) => e.key));
    const next: FeedPr = {
      repo: pr.repo,
      number: pr.number,
      title: pr.title || doc.title,
      url: pr.url || doc.url,
      updated: entries.reduce((a, e) => (e.at > a ? e.at : a), doc.updated),
      entries: [...doc.entries.filter((e) => !keys.has(e.key)), ...entries].slice(-FEED_ENTRIES),
    };
    return this.save(id, next);
  }

  /** Change entries `keys` of a PR's feed. */
  update(id: string, keys: string[], patch: Partial<FeedEntry>): Promise<void> {
    const doc = this.docs.get(id);
    if (!doc || keys.length === 0) return Promise.resolve();
    const set = new Set(keys);
    if (!doc.entries.some((e) => set.has(e.key))) return Promise.resolve();
    return this.save(id, { ...doc, entries: doc.entries.map((e) => (set.has(e.key) ? { ...e, ...patch } : e)) });
  }

  private save(id: string, doc: FeedPr): Promise<void> {
    this.docs.set(id, doc);
    const drop: string[] = [];
    if (this.docs.size > FEED_PRS) {
      const oldest = [...this.docs.entries()].sort((a, b) => (a[1].updated < b[1].updated ? -1 : 1));
      for (const [old] of oldest.slice(0, this.docs.size - FEED_PRS)) {
        this.docs.delete(old);
        drop.push(old);
      }
    }
    const write = async () => {
      if (this.docs.get(id) === doc) await this.store.put(id, doc);
      for (const old of drop) await this.store.delete(old);
    };
    const before = this.saving.get(id) ?? Promise.resolve();
    const saved = before
      .catch(() => {})
      .then(write)
      .catch((e) => console.warn(`saving the PR event feed of ${id} failed: ${message(e)}`));
    this.saving.set(id, saved);
    this.aura.emit("follows.feed.changed", { prs: [id] });
    return saved;
  }
}
