# Pull requests

Aura's pull request inbox and pages, pre-reviews, reviewer watches and the agents that
follow up on review activity, checks and other changes on their pull requests, as a bundled
mod. It depends on the `github` mod, and reads the `pr-status` mod's list of the PRs each
session works on when that mod is there.

## UI half (`src/ui.tsx`, `src/ui/**`, `src/ui.css`)

`src/ui.tsx` default-exports `activate(ctx)`. It talks to its daemon half with the former
core RPC method and notification names (`ctx.rpc("pulls.list")`, `ctx.on("reviews.changed")`,
and so on), and to the `github` mod for repositories and session links
(`pulls.sessions`, `session.prs`).

| What | Slot |
| --- | --- |
| PR list in the sidebar (needs your review, you reviewed, your PRs by group). While the list has focus it owns the plain keys: `j`/`k` or arrows open the next or previous PR, `g`/`G` the first or last, `Enter` moves to its page, `x` hides or restores it, `r` refreshes | `ctx.ui.sidebarSection` `pulls` |
| PR page (conversation, files, merge, edit, projects, sessions on the PR) and the pre-review editor | `ctx.ui.view` `pull`, opened with `{ pull }` |
| Review history | `ctx.ui.view` `history` |
| Pre-review settings, posting a review, watching a PR for reviews | `ctx.ui.dialog` `review-settings`, `review-submit`, `pr-watch` |
| Review watches of the selected session's PRs | `ctx.ui.inspectorSection` `watches` |
| PR events of the selected session's PRs: per PR, newest first, what the follow-ups detected and what became of it (woke the session, noted quietly, skipped and why) and when; hidden without events, 8 shown until "Show all" | `ctx.ui.inspectorSection` `pr-events` (order 11) |
| PR changes in Aura's inbox (the daemon half sets the items; `data` is the PullChange) | `ctx.ui.inboxRenderer` |
| Pull filters, PR change kinds, which PR events wake a session's agent by default (the `followRules` setting), merge method, delete branch after merge | `ctx.ui.settingsTab` `pull-requests` |

Commands (prefixed `pull-requests.`): `reviews.refresh`, `reviews.toggle`, `reviews.hidden`,
`reviews.history`, `reviews.start`, `reviews.hide`, `pr.watch`, `pr.watch-stop`,
`pr.watch-check`. `reviews.start` and `reviews.hide` act on the open PR and are available
when `mod.pull-requests.prSelected` is set; `mod.pull-requests.prId` names that PR.

The main window announces PR changes, watched reviews and follow-ups as toasts (and OS
notifications while it is in the background), and keeps Aura's own "turn finished"
notification quiet for a session handling review activity (`ctx.suppressTurnToast`).

`ctx.storage` keys: `pullFilters`, `pullChangesMuted`, `mergeMethod`,
`deleteBranchAfterMerge` (formerly Aura's UiSettings), `reviews.collapsed`,
`reviews.mineCollapsed`, `reviews.hidden`, `reviews.showHidden`, `reviews.group.<group>`
(formerly localStorage `aura.reviews.*`) and `review-draft.<id>` (formerly
`aura.review-draft.<id>`).

## Daemon half (`src/daemon.ts`, `src/daemon/**`)

The port of `crates/aura-review` (inbox, pre-reviews, PR change inbox, watches, follow-ups,
orchestrator reviews) and `aura-git/src/review.rs`. Every method and notification keeps the
name, parameters and JSON shape the Rust daemon used; on the wire they are
`mod.pull-requests.<name>`.

### RPC methods

| Method | Params | Result |
| --- | --- | --- |
| `github.status`, `pulls.list`, `reviews.list` | – | `ReviewInbox` (the current account's drafts, diffs left out) |
| `pulls.refresh` | – | `ReviewInbox`, after reading every PR again |
| `pulls.hide` / `pulls.restore` | `{account, id}` | `ReviewInbox` |
| `pulls.get` | `{repo, number, account?}` | `{pull, timeline, comments, reviews, threads, projects, project_error}` (also cached) |
| `pulls.cached` | `{account, id}` | the last `pulls.get` result |
| `pulls.diff` | `{repo, number, account?}` | `{sha, diff}` |
| `pulls.options` | `{repo, number, account?}` | `{labels, assignees, milestones}` |
| `pulls.update` | `{repo, number, account?, patch: {title?, body?, labels?, assignees?, milestone?}}` | GitHub's answer |
| `pulls.addComment` | `{repo, number, account?, body}` | GitHub's answer |
| `pulls.merge` | `{repo, number, account?, method, sha, delete_branch?}` | `{branch_deleted, branch_error}` |
| `pulls.setField` | `{repo, number, account?, project_id, item_id, field_id, value}` (`value` null clears) | GitHub's answer |
| `pulls.changes` | – | `PullChange[]`, latest first |
| `pulls.changes.read` | `{ids?}` (none: all) | `true` |
| `reviews.defaults` | – | `{instructions, config}` |
| `reviews.start` | `{repo, number, account?, config: ReviewConfig}` | `PreReview` (queued, or the one already running) |
| `reviews.get`, `reviews.diff` | `{id}` | `PreReview` with its diff |
| `reviews.cancel`, `reviews.discard`, `reviews.ready` | `{id}` | `PreReview` |
| `reviews.save` | `{id, revision, result: ReviewResult}` | `PreReview` |
| `reviews.preview` | `{id}` | `SubmissionPreview` |
| `reviews.submit` | `{id, token}` | `PreReview` |
| `reviews.reconcile` | `{id}` | `PreReview` |
| `orchestrator.reviews.list` / `get` / `create` / `update` / `add_comment` / `edit_comment` / `delete_comment` / `discard` / `start` / `hide` | the tool's arguments plus `orchestrator` (session id) | as before; the tools below call these |
| `watches.list` | – | `PrWatch[]`, newest first |
| `watches.candidates` | `{repo, number}` | `{title, url, author, state, requested, teams, reviewed, candidates, candidate_error, watch}` |
| `watches.start` | `{repo, number, reviewers?, request?}` | `PrWatch` |
| `watches.remove` | `{id}` | `true` |
| `watches.check` | – | `PrWatch[]`, after reading every active watch |
| `follows.feed` | `{sessionId}` | `Array<FeedPr & {id}>`, latest updated first: the event feed of each PR the session followed at the last look or that names it (see "Follow-ups") |

Errors are thrown with the Rust messages and a `code` (`failed`, `invalid`, `not_found`,
`permission_denied`, `unavailable`, `timeout`).

### Notifications (`aura.emit`)

| Name | Params |
| --- | --- |
| `reviews.changed` | `{}`: the inbox or a draft changed; ask `pulls.list` again |
| `pulls.activity` | `{changes: PullChange[]}`: what one refresh found (only the new events, with the inbox entry's id) |
| `pulls.changes.changed` | `{}`: `pulls.changes` changed |
| `watches.changed` | `{}` |
| `watches.review` | `{watch: PrWatch, review: WatchedReview}` |
| `follows.activity` | `{pr: {repo, number, title, url}, items: Array<Activity & {summary}>, session: {id, title} \| null, quiet: {id, title} \| null}`: `session` when the activity wakes that session, `quiet` when it was only noted in its chat |
| `follows.feed.changed` | `{prs: string[]}`: those PRs' event feeds changed; ask `follows.feed` again |
| `follows.started` | `{session: {id, title}, prs: [{repo, number, title, url}]}` |
| `follows.handled` | `{session: {id, title}, prs, status: completed \| interrupted \| failed \| stopped, reply}` |

Aura's inbox (`aura.inbox.set`) gets one item per unread `PullChange` of the signed-in
account: `{id, title: "owner/repo#n title", detail: shown events, at: created_at, unread: true,
data: PullChange}`. Kinds listed in the `pullChangesMuted` setting are left out (an entry with
nothing else is not shown) but stay in `pulls.changes`.

### Orchestrator tools

`list_pull_requests`, `read_pull_review`, `create_review`, `update_review`,
`add_review_comment`, `edit_review_comment`, `delete_review_comment`, `discard_review`,
`start_pre_review`, `hide_pull_request` (offered as `pull-requests_<name>`), with the former
descriptions and input schemas. Each calls its `orchestrator.reviews.*` method for the
calling session and answers in text.

### Follow-ups (`src/daemon/follow.ts`, `feed.ts`, `checklogs.ts`)

Agents hear about every change to the pull requests their session works on, at no AI cost:
a poller in the daemon detects it, and only the message it delivers wakes an agent.

* **Which PRs.** Per session (unarchived, structured): the `github` mod's links (the PRs it is
  linked to or that its conversation mentions), followed when the signed-in user authored them;
  and, whoever authored them, the PRs it works on: the ones the `pr-status` mod lists for it
  (opened with `gh pr create`, added with `pr_status_add_pull_request`, linked in the PR panel)
  and its branch's PR. Branch PRs come from one resolver, here, without the UI: the branch the
  session's folder (worktree or not) is on now, looked up per folder, repository, head
  repository and branch, one lookup for every session there (again after 10 minutes while there
  is none, after 30 once found, at once when the branch or a remote changes; at most 3 lookups
  a poll, and none while the shared GitHub pacing is slowed). A worktree's is also recorded with
  the github mod (session data `branchPull`). The PRs the user unlinked from the session in the
  PR panel are left out after all sources are combined. A session whose follow-ups the user turned off (`links.reviews === false`)
  follows nothing. A PR goes to one session (`target`): the latest active, an orchestrator over
  its worker; someone else's PR only to a session that works on it.
* **How often.** One loop, every 60 s (paced by `gh.pace`, paused while GitHub is blocked).
  Every due PR is read in one GraphQL query (`activity.read`, batches of 20): reviews, inline
  comments, conversation, the head commit's checks rollup (first 100 contexts, with each check
  run's suite app, repository and commit), mergeability and the latest 50 timeline events of
  the types listed in `TIMELINE_TYPES`, older pages read back (up to 10) until an event seen
  before shows; only the events after the newest one seen before count. A PR is due when a notification says it changed, else every 5 minutes; a closed
  one every 30, a merged one never. The first look that collects a PR's activity (`baselined`;
  a PR read before only for its author, nobody working on it, is not) and the first look at a
  part a record from an older version did not keep only record where things stand.
* **Nothing lost.** What a look finds is stored in the PR's record (`unsent`) in the same write
  as the watermarks that pass it. Then the failing checks' logs are read and it is queued or
  noted (written to storage), or found to go to no session; only after that is it cleared, the
  record written before memory changes. While a folder could not settle its branch PR in the
  PR's repository (a lookup put off by the pacing, or one that failed) nothing is decided for
  the PR: it waits for a later poll. A failed queue write rejects, is undone in memory and leaves
  the event stored; a restart in between hands it over at the next poll.
* **Routing checked again.** Before a hand-over goes out, each PR in it is checked against the
  routing of the last poll: a PR the session no longer takes (its branch moved on, the PR was
  unlinked, follow-ups were turned off) goes to the session that takes it now, or is dropped
  with the reason in the feed; one whose routing is not settled waits. Nothing goes before a
  first poll worked the routing out. A newer checks outcome, a merge or a close drops what it
  makes stale from every session's queues, whichever session it went to.
* **What is told.** New reviews (not a comment-only one without words), inline comments and
  conversation comments; checks passing or failing (GitHub's rollup turning SUCCESS, or
  FAILURE/ERROR: every change on a head commit, not while they run; the last outcome of the
  latest 20 head commits is kept, so returning to one repeats nothing; failing checks by name and
  link, with the last 60 lines / 4 KB of the log of up to 3 failing GitHub Actions jobs that
  GitHub's check suite says belong to the PR's repository and head commit, colour codes and
  prefixes stripped, read only while the shared GitHub pacing has room; every other check and
  commit status gets its link);
  merge conflicts appearing (MERGEABLE to CONFLICTING; UNKNOWN keeps the last known); commits and
  force-pushes; review requested, removed or dismissed; merged (the close the merge makes, at
  the same moment by the same account, is not told again), closed, reopened, converted to
  draft, ready for review. Reviews and comments by the user's own account are skipped (agents
  post as the user), and so are bots' conversation comments. The commits the session's folder
  pushed (each `update by push` entry since the previous read in the reflog of the PR head's
  remote-tracking ref, `refs/remotes/<remote>/<head branch>`, is one push; the commits between
  the ref before and after it are its own, whoever authored them, and any other commit is
  someone else's), force-pushes GitHub says the user's account made, and pushes and state
  changes by the user's own account are only ever noted quietly, whatever the rules; checks
  follow the rules whoever triggered them.
* **Wake or note.** Each item falls in a group of `WAKE_EVENTS` (`@aura/github-client`). The
  session's own rule (the github mod's links dialog, `links.wake`), else the `followRules`
  setting (`group=wake|quiet` entries, Settings › Pull requests), else Aura's default decides
  whether it wakes the agent. Default: reviews and comments, changes requested, failing checks,
  merge conflicts and commits by others wake; passing checks, review requests, draft/ready
  changes and merged/closed/reopened are noted (a merge marks the work done in Aura, through
  pr-status, and asks nothing of the agent). An approval without words is always only noted.
  When anything in one look at a PR wakes, all of that look goes in the message; otherwise it is
  noted in the session's chat (`sessions.note`: a `system` item, no turn, titled with this mod's
  name by the host) and kept, as one line each (the latest 30 events), to be told in the next
  message that wakes it ("Noted earlier without waking you").
* **Batching.** Everything found in one look goes into one message per session, sent when the
  session is free (`send` with `whenFree` says false while it is not: the queue stays and is
  tried again when its turn ends or at the next poll); what comes meanwhile joins it, per PR. A
  newer checks outcome replaces a queued older one, and a merge or close drops queued checks and
  conflicts, also when the newer outcome or the merge is itself only noted.
* **Event feed.** Every item and what became of it (`woken` with `delivered_at` once sent,
  `quiet`, or `skipped` with the reason: own account, a bot's comment, no session takes it, the
  session is gone, the send failed, superseded) goes into the PR's feed (`follows.feed`).

### Storage (same names and JSON as the Rust daemon, for the data migration)

| Kind | Name | Holds |
| --- | --- | --- |
| collection | `reviews` | `PreReview` by id |
| collection | `hidden:<account>` | `true`/`false` by PR id |
| collection | `details:<account>` | the `pulls.get` result by PR id |
| collection | `pull-changes:<account>` | `PullChange` by id |
| collection | `pr-watches` | `PrWatch` by id (`owner/repo#n`, lowercase) |
| collection | `pr-follows` | where follow-ups stand on a PR, by id |
| collection | `pr-follow-pending` | activity waiting for a session, by session id |
| collection | `pr-follow-noted` | `{pr, key, kind, summary}[]` by session id: events noted quietly in its chat, told the agent with its next wake-up (the latest 30) |
| collection | `pr-follow-feed` | `FeedPr` by PR id: `{repo, number, title, url, updated, entries: FeedEntry[]}`, the latest 100 entries of the latest 200 PRs |
| kv | `reviews.inbox` | the `ReviewInbox` without drafts |
| kv | `pulls.snapshots.v1.<account>` | what the last refresh saw of each PR |
| session data | `branchPull` | the PR found for a worktree session's branch (looked up once, then followed from here) |
| files | `<dataDir>/mirrors/<account>/<owner>/<repo>.git`, `<dataDir>/workspaces/review-<id>` | partial mirrors and pre-review worktrees |

### What it uses

* GitHub through `@aura/github-client` over the `github` mod's transport (`remoteGithub`).
* From the `github` mod: `sessions.prs`, `session.followsReviews`, `session.wakeRules`, `pulls.record`.
* From the `pr-status` mod (optional; `permissions.mods`): `sessions.prs`, the PRs each session
  works on.
* `aura.agents.runOnce` (read-only, with the review schema) for pre-reviews; `gh repo clone`
  and git for mirrors and worktrees; `aura.sessions.send(..., {whenFree: true})` for
  follow-ups that wake an agent and `aura.sessions.note` for quiet ones; `gh run view --job <id>
  --log-failed` for the log tails of failing GitHub Actions jobs; core events `turn_started`, `turn_completed`, `process_exited`,
  `approval_resolved`, `user_input_resolved`.
* Loops: the inbox refresh every 60 s (doubling to 15 min while it fails), watches and
  follow-ups every 60 s, all paced by `gh.pace`; at most two pre-reviews at once. The
  deactivate function stops them.

Daemon tests (`src/daemon/*.test.ts`, ported from the Rust tests) run on `createTestHost`
with stand-ins for the client's functions (`src/daemon/testing.ts`).

Tests: `pnpm --filter @aura-mods/pull-requests test`. UI tests run under jsdom and render
with Aura's own components (`src/ui/test/host.ts` stands in for `@aura/host`) and a fake
`ctx` (`src/ui/test/ctx.ts`).
