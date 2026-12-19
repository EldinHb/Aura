# PR status

A card per pull request in the Inspector (the selected session's and all its workers'),
with state, reviewers, checks and merge readiness; its title opens a GitHub-style PR page
in a main-area tab (`pr` view: conversation, commits, checks, files; `page.*` RPCs).
Self-contained: GitHub through the GitHub CLI (`gh api -i`, `gh pr list`) and git, run with
`aura.process` (permissions `process: [gh, git]`, `sessions: read`, `orchestratorTools`,
`work: [pr]`). Its one write: "Squash
and merge" on approved PRs (`PUT …/merge` with the shown head `sha`, after checking gh's login).

**Work states.** pr-status is the one reporter of pull request state to Aura's work states
(`src/daemon/work.ts`): every fresh read of a PR is reported with `aura.sessions.reportPr`
for each session it came from (the worker that opened it; Aura rolls it up), once per change
and again every 5 minutes; Unlink calls `clearPr`. So a session's state moves without anyone
looking, the PRs of a tree are also read in the background while Aura knows one of them open
or a draft, or an agent there opened one Aura has not heard of yet. A merged PR is reported
once more, with its merge commit, and not read again: Aura counts the merge as accepting the
work.

## Layout (Inspector section `status`, order -10: above "Issues & PRs")
```
Pull requests          updated 12s ago  [Link PR…] [↻]
┌ [Open] Add rate limiting to the public API,       ┐  title: 2 lines, then …
│        per plan and per key…                      │
│ acme/api #42                               Unlink │
│ from this session + 3 workers                     │  (unfolds to the sessions)
│ ● Not ready: Checks failing · Required reviews    │
│ ▸ ● Checks failing · 1 failing · 7 passing        │  (unfolds: failing + pending)
│ Reviewed         (A) alice Approved               │  reviewer chips wrap
│ Still to review  (B) bob Pending  (T) acme/core … │
└───────────────────────────────────────────────────┘
▸ Merged & closed (6)                                  folded; a row each: chip, title, #n
```
Hidden without PRs. Open PRs first: not ready, ready, drafts. Chips: Material 3 containers;
status words --md-success/-tertiary/-error; classes `prs-`. Blocked: a reason, cards dated.
## Data
- PRs: the session plus every session whose `orchestrator_id` chain leads to it. Per
  session: the PRs its agent opened or added (`opened`), the user's links (minus unlinked),
  and its branch's PR (`git status`, `git remote -v`, `gh pr list --head`). Kept in the mod's
  storage (sessions, branches, last statuses ≤300): instant cards after a restart.
- Opened: the PR URL a `gh pr create` of the session printed (a `command_exec` item whose
  `data.command` runs `gh pr create`; only output lines that are a PR URL alone), and PRs the
  agent adds with the tool below. PR URLs only mentioned in the conversation (messages,
  `gh pr view`, pasted links) are not the session's. An unlinked PR stays hidden when
  `gh pr create` prints it again, and shows again when the agent adds it with the tool.
  Before 1.1 every PR URL in the transcript was kept (`detected`): dropped on load.
- Tool `pr_status_add_pull_request {url}` (`audience: "all"`: every session's agent gets it,
  plain sessions and workers too): adds the PR to the calling session's list (the session
  comes from the caller's token). Same URL rules as "Link PR…"; agents are told to call it
  right after opening a PR, or when they start on an existing PR they own. A worker's PR
  shows on its orchestrator's cards too.
- `sessions.prs {}` (RPC, for the `pull-requests` mod): `{sessionId: {prs, hidden}}`, each
  session's opened, added and linked PRs (not the unlinked) and the ones the user unlinked. The
  `pull-requests` mod follows the first and leaves out the second, however else it finds them,
  and tells the session's agent about new reviews, comments, checks and state changes (see its
  README, "Follow-ups"), also on PRs another account opened. It resolves branch PRs itself.
- Status: one batched GraphQL query (`batchNodes`, 20 PRs each), then the pages left of the
  checks and reviews (up to 10 each; beyond that GitHub's rollup state is used and the
  reviewer list is marked incomplete). Branch PRs come from a paced queue, 2 a round.
## Polling (daemon half)
The UI half `watch`es the shown session (a 90 s lease, renewed every 30 s). A 5 s tick
reads watched PRs that are due: every 60 s, 20 s while checks run or mergeability is
unknown, 15 min once closed, never once merged; paced by the X-RateLimit headers, doubling
back-off after failures. Notifications (`gh api notifications`, If-Modified-Since, ≤1/min,
only with PRs shown). gh missing, signed out or expired: a reason. Sessions open in tabs keep a background
watch: kept, not polled; their cards show at once on switching back, then refresh.
