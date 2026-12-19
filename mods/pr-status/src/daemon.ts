// The pr-status mod's daemon half: finds the PRs of a session tree by itself (the PRs its agents
// opened with `gh pr create` or added with the `add_pull_request` tool, the user's links, the PR
// of each session's branch) and keeps the ones on screen
// up to date, through the GitHub CLI (`gh`, run with aura.process). Its one write is "Squash and
// merge" (`merge`), asked for by the user.
//
// RPC (`mod.pr-status.*`), each answering a SessionView:
//   watch   {viewer, sessionId, refresh?, background?}
//                                          the viewer shows the session (a lease of LEASE_MS); with
//                                          `background` (open in a tab) it is kept, not polled → null
//   unwatch {viewer}                       → true
//   view    {sessionId}                    what is known, without reading GitHub
//   refresh {sessionId}                    collect and read every PR of the session now
//   merge.defaults {repo, number}          → MergeDefaults: the squash commit GitHub would suggest
//   merge {repo, number, sha, account, title, message, deleteBranch}
//                                          → MergeResult; as `account`, re-checks the PR, squash-merges
//                                            at head `sha`, then deletes a same-repository head branch when asked
//   page.get   {repo, number}              → PrPage: the PR page's conversation, commits, checks and status
//   page.files {repo, number}              → PageFile[]: changed files with their patches
//   page.notified {repo, number}           → the PR's latest notification time, or null
//   links.add    {sessionId, url}          → the PR's URL: linked to the session
//   links.remove {sessionId, url}          → true: unlinked, and hidden however it is found, until
//                                            the agent adds it again with the tool
//   pulls.sessions {url}                   → ids of the sessions working on the PR
//   sessions.prs {}                        → {sessionId: {prs, hidden}}: each session's opened, added
//                                            and linked PRs (not the unlinked), and the unlinked; the
//                                            pull-requests mod follows the one and excludes the other
// Notification `changed {sessionIds}`: ask `view` again for those sessions.
//
// Agent tool (`pr_status_add_pull_request`, offered to every session): see ADD_PULL_REQUEST.
import { defineDaemon, type DaemonApi, type ToolDef } from "@aura/mod-sdk/daemon";
import { errorData, messageOf, type Github } from "@aura/github-client";
import { GhCli } from "./daemon/ghcli";
import { Merger, mergeError, mergeRequest, readMergeDefaults } from "./daemon/merge";
import { readFiles, readPage } from "./daemon/page";
import { PrPoller } from "./daemon/poller";
import { prCreatedByAirlock, prsCreatedBy, Sources } from "./daemon/sources";

function number(params: any): number {
  const n = params?.number;
  if (!Number.isSafeInteger(n) || n <= 0) throw Object.assign(new Error("number is required"), { code: "invalid" });
  return n;
}

function text(params: any, key: string): string {
  const v = params?.[key];
  if (typeof v !== "string" || !v) throw Object.assign(new Error(`${key} is required`), { code: "invalid" });
  return v;
}

/** The tool agents call to put a PR they own on their session's list. */
export const ADD_PULL_REQUEST: ToolDef = {
  name: "add_pull_request",
  description:
    "Add a GitHub pull request to your session's PR list in Aura's PR status panel, where the user follows its state, checks, reviews and merge readiness next to your session (and your orchestrator's). Aura then also tells you about new reviews, comments, failing checks, merge conflicts and other changes on it. Call it right after you open a pull request, and when you start working on an existing pull request that you own (you push to its branch or address its review). Do not call it for pull requests you only read, review or mention. A pull request you opened with `gh pr create` in this session is added by itself; calling this for it too is harmless. A pull request the user removed from the panel is shown again.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "The pull request's URL, like https://github.com/owner/repo/pull/123." },
    },
    required: ["url"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Workers and plain sessions open most PRs: every session's agent gets it.
  audience: "all",
};

export function activate(aura: DaemonApi, opts: { gh?: Github; now?: () => number; loop?: boolean } = {}) {
  const gh = opts.gh ?? new GhCli(aura, { now: opts.now });
  const sources = new Sources(aura);
  const poller = new PrPoller({ aura, gh, sources, now: opts.now });
  const changed = (found: boolean) => {
    if (found) poller.invalidate();
  };
  const merger = new Merger(gh);

  const off = [
    aura.rpc.handle("watch", (p) => poller.watch(text(p, "viewer"), text(p, "sessionId"), p?.refresh === true, p?.background === true)),
    aura.rpc.handle("unwatch", (p) => {
      poller.unwatch(text(p, "viewer"));
      return true;
    }),
    aura.rpc.handle("view", (p) => poller.view(text(p, "sessionId"))),
    aura.rpc.handle("refresh", (p) => poller.refresh(text(p, "sessionId"))),
    // The PR page (`pr` view).
    aura.rpc.handle("page.get", async (p) => {
      // Blocked or rate-limited is said as such, so the page waits instead of retrying.
      const blocked = await gh.blocked().catch(() => null);
      if (blocked) throw Object.assign(new Error(blocked), { code: "blocked" });
      return readPage(gh, text(p, "repo"), number(p)).catch((e) => {
        const data = errorData(e);
        throw Object.assign(new Error(messageOf(e)), data ? { code: data.kind, data } : { code: "failed" });
      });
    }),
    aura.rpc.handle("page.files", (p) => readFiles(gh, text(p, "repo"), number(p))),
    aura.rpc.handle("page.notified", async (p) => {
      const repo = text(p, "repo");
      const notified = await gh.notified().catch(() => null);
      return notified?.pulls[`${repo.toLowerCase()}#${number(p)}`] ?? null;
    }),
    aura.rpc.handle("merge.defaults", (p) => {
      if (!Number.isSafeInteger(p?.number)) throw mergeError("invalid", "number is required");
      return readMergeDefaults(gh, text(p, "repo"), p.number);
    }),
    aura.rpc.handle("merge", (p) => {
      return merger.merge(mergeRequest(p));
    }),
    // PRs of a session and its links.
    aura.rpc.handle("links.add", async (p) => {
      const url = await sources.link(text(p, "sessionId"), text(p, "url"));
      poller.invalidate();
      return url;
    }),
    aura.rpc.handle("links.remove", async (p) => {
      await sources.unlink(text(p, "sessionId"), text(p, "url"));
      poller.invalidate();
      await poller.work.clear(text(p, "sessionId"), text(p, "url"));
      return true;
    }),
    aura.rpc.handle("pulls.sessions", (p) => poller.sessionsOf(text(p, "url"))),
    aura.rpc.handle("sessions.prs", () => poller.sessionPrs()),
    // An agent's own PR, at its request: the calling session's.
    aura.orchestrator.tool(ADD_PULL_REQUEST, async (args, ctx) => {
      const { url, result } = await sources.add(ctx.sessionId, args?.url);
      poller.invalidate();
      if (result === "already") return `${url} is already on this session's pull request list.`;
      if (result === "shown") return `${url} is on this session's pull request list again (the user had removed it).`;
      return `Added ${url} to this session's pull request list.`;
    }),
    // A PR the session opened itself: the URL its `gh pr create` printed. URLs that are only
    // mentioned (in a message, in `gh pr view`'s output) are not the session's.
    aura.events.on("item_completed", (e) => void sources.opened(e.session_id, prsCreatedBy(e.item)).then(changed, () => {})),
    // A PR Aura's Airlock opened for a session when the user confirmed its `gh pr create`: the
    // session's, as if its agent had called add_pull_request for it.
    aura.events.on("airlock_changed", (e) => {
      const url = prCreatedByAirlock(e.action);
      if (url) void sources.add(e.action.session_id, url).then(() => poller.invalidate(), () => {});
    }),
    // A new worker, or a finished turn (it may have pushed or opened a PR), can change a tree's PRs.
    aura.events.on("session_created", () => poller.invalidate()),
    aura.events.on("turn_completed", () => poller.invalidate()),
    aura.events.on("session_removed", (e) => {
      poller.forgetSession(e.session_id);
      void sources.forget(e.session_id);
    }),
  ];
  if (opts.loop !== false) off.push(poller.launch());
  return { poller, dispose: () => off.forEach((d) => d()) };
}

export default defineDaemon((aura) => activate(aura).dispose);
