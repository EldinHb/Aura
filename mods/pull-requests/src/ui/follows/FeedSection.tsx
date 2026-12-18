/**
 * Inspector section "PR events": per pull request the selected session follows, what the
 * follow-ups detected and what became of it (woke the session, noted quietly, or skipped and
 * why), newest first. The daemon keeps the feed (`follows.feed`); `follows.feed.changed` asks
 * for it again. Hidden while there is nothing to show.
 */
import { useEffect, useState } from "react";
import clsx from "clsx";
import type { InspectorSectionProps } from "@aura/mod-sdk/ui";
import { ctx, rpc } from "../ctx";
import { ExternalLink, relTime } from "../host";

export type FeedEntry = {
  key: string; at: string; kind: string; summary: string; author: string; url: string;
  delivery: "woken" | "quiet" | "skipped"; reason: string | null;
  session: { id: string; title: string } | null; delivered_at: string | null;
};
export type FeedPr = { id: string; repo: string; number: number; title: string; url: string; updated: string; entries: FeedEntry[] };

/** Entries shown per PR until "Show all". */
export const SHOWN = 8;

/** What became of an entry, in a few words. */
export function outcome(e: FeedEntry): string {
  const to = e.session ? `“${e.session.title}”` : "the session";
  if (e.delivery === "woken") return e.delivered_at ? `Woke ${to}` : `Waiting to wake ${to}`;
  if (e.delivery === "quiet") return `Noted quietly in ${to}`;
  return `Skipped: ${e.reason ?? "no reason recorded"}`;
}

const dot = (e: FeedEntry) => (e.delivery === "woken" ? (e.delivered_at ? "ok" : "warn pulse") : e.delivery === "quiet" ? "info" : "");

function PrFeed({ pr, open }: { pr: FeedPr; open: boolean }) {
  const [all, setAll] = useState(false);
  const entries = pr.entries.slice().reverse();
  const shown = all ? entries : entries.slice(0, SHOWN);
  return (
    <details className="pr-events-pr" open={open}>
      <summary>
        <span className="grow pr-events-title" title={pr.title}>{pr.repo} #{pr.number} {pr.title}</span>
        <span className="dim">{entries.length}</span>
      </summary>
      <ol className="pr-events-list" aria-label={`Events of ${pr.repo} #${pr.number}`}>
        {shown.map((e) => (
          <li key={e.key} className={clsx("pr-events-row", e.delivery)}>
            <span className={clsx("dot", dot(e))} aria-hidden />
            <span className="grow">
              {e.url ? <ExternalLink href={e.url} title={e.url}>{e.summary}</ExternalLink> : e.summary}
              <span className="pr-events-outcome" title={e.reason ?? undefined}>
                {outcome(e)}{e.delivery !== "skipped" && e.reason ? ` · ${e.reason}` : ""}
              </span>
            </span>
            <time className="dim" dateTime={e.at} title={new Date(e.at).toLocaleString()}>{relTime(e.at)}</time>
          </li>
        ))}
      </ol>
      {entries.length > SHOWN && (
        <button type="button" className="btn small" data-hint onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${entries.length}`}</button>
      )}
    </details>
  );
}

export function SessionPrEvents({ session }: InspectorSectionProps) {
  const [feeds, setFeeds] = useState<FeedPr[]>([]);
  useEffect(() => {
    let active = true;
    const load = () => rpc<FeedPr[]>("follows.feed", { sessionId: session.id })
      .then((list) => { if (active) setFeeds(Array.isArray(list) ? list : []); })
      .catch(() => { if (active) setFeeds([]); });
    void load();
    let off = () => {};
    try { off = ctx().on("follows.feed.changed", () => void load()); } catch { /* not active */ }
    return () => { active = false; off(); };
  }, [session.id]);
  const withEntries = feeds.filter((f) => f.entries.length > 0);
  if (withEntries.length === 0) return null;
  return (
    <div className="inspector-section pr-events">
      <h4>PR events</h4>
      {withEntries.map((pr, i) => <PrFeed key={pr.id} pr={pr} open={i === 0} />)}
    </div>
  );
}
