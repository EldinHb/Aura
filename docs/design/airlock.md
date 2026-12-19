# Airlock, envelopes and collisions: trial and design notes (B2)

The build of target-flow-addendum §3–5 (`flow-research/target-flow-addendum.md`).
This file records the B2-A0 trial against the real CLIs, and where the build
departs from the addendum because of it.

## B2-A0 trial (2026-12-18)

Installed: Claude Code 2.1.323, codex-cli 0.177.4, gh 2.103.2, git 2.56.0
(Homebrew) and Apple git (`/usr/bin/git`). Throwaway repo under
`/tmp/airlock-trial` with a local bare remote and an `https://airlock-trial.invalid/`
origin (a TLD that never resolves); no real remote was contacted.

| Point | Claude (`-p`, stream-json, Bash tool) | Codex (`app-server`, `workspace-write`) | Plain shell |
|---|---|---|---|
| `AURA_SESSION_ID`, `GIT_CONFIG_*` reach the agent's commands | ✓ survive the shell snapshot | ✓ from the app-server's env; ✓ **per thread** via `config: {"shell_environment_policy.set.<VAR>": …}` | ✓ |
| PATH prepend (shim dir first) | ✓ survives the snapshot | ✗ the login shell (`zsh -lc`: `/etc/zprofile` path_helper, `~/.zprofile`) puts Homebrew first; `git`/`gh` resolve past the shim. ✓ with `config: {"allow_login_shell": false}` | ✓ |
| `GIT_CONFIG_*` push redirect → `git-remote-aura-airlock` | ✓, including `/usr/bin/git push` | ✓ inside the sandbox (the helper still runs) | ✓ `git`, `/opt/homebrew/bin/git`, `/usr/bin/git`; `--force` arrives as `+src:dst`, `--delete` as `:dst`; `git fetch` untouched |
| Daemon reachable from the agent's commands (loopback TCP) | ✓ | ✗ `workspace-write` blocks loopback (`curl 127.0.0.1` exit 7) → the output marker is needed; the helper's stderr shows in the `commandExecution` output | ✓ |
| Message mid-turn (80 % wrap-up) | ✓ a stream-json user message written during a tool call is taken in the **same** turn (one `result`) | ✓ `turn/steer {threadId, expectedTurnId, input}` mid-turn; answered in the same turn | — |
| PreToolUse hook passed with `--settings` | ✓ fires in `bypassPermissions`; the deny reason reaches the agent, which does not retry | — | — |

Also seen:
- Claude Code and Codex run `git` many times for their own bookkeeping
  (status, log, config, remote get-url): through the shim on every call. The
  shim must exec the real git without starting anything for those.
- The remote helper never sees the `git push` command line (its parent is
  `git remote-aura-airlock`), only the refspecs over the helper protocol.
- `ps` is not permitted inside the Codex sandbox.
- One Codex app-server serves every Codex session, so its process env cannot
  carry a session id.

ACP agents were not run in the trial (none installed here that shells out the
same way); they get the env on their own process (`AcpDriver::start`), so L1
holds; L2 depends on the agent's shell, as for Codex.

## Design changes from the addendum

1. **Codex env per thread.** The Airlock env (`AURA_SESSION_ID`,
   `AURA_DATA_DIR`, PATH with the shim dir first, the `GIT_CONFIG_*` push
   redirect) goes into each thread's `config` as
   `shell_environment_policy.set.*`, not on the shared app-server process.
2. **Codex without a login shell while the Airlock is on.** The thread config
   also sets `allow_login_shell = false`, so the shim stays first on PATH.
   What the login profile exports is not lost: the daemon captures the
   user's whole `-lic` shell environment once at start (with the PATH, in the
   same run, `aura_core::which::login_env`) and passes it to each Codex thread
   before the Airlock's own variables. With `airlock.mode = off` nothing changes.
3. **Shims are tiny shell scripts.** `git` diverts to `aura airlock exec` only
   when an argument is `push`; `gh` always does, and `aura airlock exec`
   classifies the command locally and only contacts the daemon when it is
   gated. Not gated → `exec` of the next `git`/`gh` on PATH after the shim dir.
4. **The remote helper rebuilds the command.** The exact argv Aura stages and
   later runs is `git push <remote url> <refspec>…` from the helper protocol
   (`+` kept for a force, `:dst` for a delete).
5. **A push that is not gated still goes through the helper.** When the
   Airlock is off for the repository, or an own-branch push is allowed, the
   helper runs the real push itself (the redirect removed from its env) and
   reports each ref `ok`/`error`; an allowed own-branch push is run by Aura so
   a receipt is kept. Settings changes therefore apply without restarting agents.
6. **Approvals are intercepted before they show.** A gated command or GitHub
   MCP write in a provider approval (Codex `ApprovalRequested`, ACP
   `session/request_permission`) is staged and declined before the approval
   reaches the session, so no approval card or needs-you flicker appears.
7. **`mcp_write` cannot be run by Aura** (the MCP server is the agent's). On
   confirm, the action is marked done with a receipt saying the user approved
   it, the agent is told to call the tool again, and the hook lets exactly that
   call (same server, tool and arguments) through once, within an hour.
8. **`airlock.confirm` is the window's** (or a paired device's): not a
   connection holding only `daemon.json`'s token, which an agent can read.
9. **Wrap-up delivery:** Claude and Codex get the 80 % message mid-turn
   (Claude: a user message on stdin; Codex: `turn/steer`); ACP at turn end.

## Live check through the daemon (2026-12-19)

A debug `aurad` on `/tmp/airlock-e2e/data` (no mods), a throwaway repo with
an `https://airlock-trial.invalid/` origin (`airlock.hosts` set to it) and a
local bare remote:

- **Claude** (haiku, `bypassPermissions`) asked to run `git push origin
  main`, `/usr/bin/git push local main` and `./push.sh` (a script that
  pushes): the hook staged the first two (`claude_hook`, warnings
  `default_branch`, `old_sha_unknown`); the script's push hit the `git` shim
  (exit 75) and matched the first staged action (same fingerprint, no second
  card). Nothing reached the remote.
- `airlock.confirm` over the CLI's token: refused, `data.code = not_window`.
- `airlock.decline` with a note: the agent got `[Aura] Airlock … The user
  declined Push main → origin. Note: …` when free, and tried a feature
  branch instead, which was staged again.
- **Codex** (`workspace-write`, `on-request`): inside the sandbox `git` and
  `gh` resolve to the shims (non-login `zsh -c`), `AURA_SESSION_ID` is the
  session's; `git push` printed the marker (the daemon is unreachable there)
  and the daemon staged it from the command output (`output_marker`).

- **Antigravity** (ACP, `agy acp` 1.5.30): `git push origin feat/acp` and
  `gh pr create --title … --base main --head feat/acp` both came as
  `session/request_permission` and were staged (`acp_permission`) with the
  full payload (title, body, base, head, repo `acme/api`) and declined.
  ACP's (and Codex's) permission answer carries no text, so the agent only
  read "user denied permission"; Aura now also sends it the staging message
  as an `[Aura] Airlock` note when it is free (seen in the transcript).
- **Codex login environment**: with the daemon started from a stripped
  environment (as Launch Services starts it), a Codex command saw
  `HOMEBREW_PREFIX` (set only by `.zprofile`'s `brew shellenv`) and `git`
  resolved to Aura's shim.

Confirm and the receipt run are covered by
`crates/aura-core/tests/airlock.rs` (a real push to a local bare remote).

## Other decisions in the build

- **Confirmed pushes run from a shadow repository** with isolated config
  (see "After the security review"): repository hooks (a `pre-push` too)
  and the repository's own config do not apply.
- **Pushes run by sha** with `--force-with-lease=<ref>:<remote sha>` for a
  force or delete when the remote's sha is known, so nothing lands that the
  card did not show; `gh pr create --fill` and `--body-file` run spelled out.
- **Own-branch pushes** (`allow_own_branch_push`) are let through only when
  not forced and deleting nothing; Aura runs them and keeps a receipt.
- **A wrong fingerprint on confirm** marks the action stale (as a change in
  the repository does); the card re-stages.
- **`gh api graphql`** is gated only for a mutation (`-f query=mutation …`)
  or `--input`; queries are reads.
- **Envelope defaults** (`envelope.default_usd`, `envelope.default_minutes`)
  are applied by the daemon to every new agent session, workers an
  orchestrator starts included; a dollar default is left out when the
  session's price is unknown. The new-session dialog only shows them.
- **Receipts reach pr-status**: on `airlock_changed` for a confirmed
  `pr_create` that ran, pr-status adds the receipt's PR URL to the
  session's list the way `add_pull_request` does.
- **Collisions** compare commits in a shadow repository and uncommitted
  files from Aura's restricted git reader (`aura_git::safe`), diffed
  in-process: no filter or merge driver runs.

## Windows (reviewed, not run)

The Windows paths were never run; nothing here was tested on Windows. From reading the code:

- The shims are `aura.exe` itself, hard-linked (copied across volumes) as
  `git.exe` and `gh.exe` in the shim folder; `aura` knows from its own name
  to act as one and forwards the arguments exactly as Windows gave them, so
  nothing passes through cmd (whose `%*` mangled `^`, `%` and `&` in the
  `.cmd` shims of an earlier build; those are removed when the folder is set
  up). A git command without `push` runs the real git without asking Aura.
  The same name logic is tested on macOS through a symlink named `git`.
- Not gated, the shim runs the real binary as a child and passes its exit
  code on (no `exec` on Windows); the real one is the next `git.exe`/`.cmd`/
  `.bat` on PATH past the shim folder (`;`-separated, compared canonicalised),
  and never the running executable itself.
- The remote helper is `aura.exe` linked the same way as
  `git-remote-aura-airlock.exe`. The links are refreshed once per daemon
  start when `aura.exe` changed; when Windows keeps one locked, the one in
  place is used.
- `cargo check --target x86_64-pc-windows-msvc` passes for aura-core (the
  shim install); aura-cli cannot be checked here (ring's build needs a
  Windows C toolchain this Mac lacks).
- Confirmed git runs with `core.hooksPath=/dev/null`, which Git for Windows
  is expected, not verified, to treat as no hooks.
- The login-shell environment is captured on Unix only; Codex on Windows
  gets the Airlock env without it.

## After the security review (2026-12-19)

The review of the branch (Aura session "Security review: Airlock +
envelopes") found 13 issues; all are fixed. What the Airlock now guarantees,
and how:

- **Nothing the agent's repository configures runs with the daemon's
  rights.** Aura only reads refs and config values from an agent's
  repository. Logs, diffs, merges, `ls-remote` and confirmed pushes run in a
  shadow: a bare repository of Aura's, in a temporary folder, that borrows
  the agent's objects (`objects/info/alternates`) and has empty config, with
  no system or global config. No filter, merge driver, textconv, signing
  program, `sshCommand`, credential helper, URL rewrite or `pushurl` of the
  repository applies. Credentials, SSH and HTTP settings come from the
  user's own global and system git config, read at daemon start; only https
  and ssh are allowed.
- **Aura runs its own `git` and `gh`**, absolute paths resolved at daemon
  start from the user's PATH, never a program a command names.
- **What runs is what was shown.** A push goes to the one pinned URL (a
  remote with more than one push URL is refused), by sha, with a lease on
  the remote's sha for a force or delete; force and delete need the remote's
  state read from that URL, and a user's own lease is kept and checked.
  `--mirror`, `-c`, `--git-dir` and flags Aura cannot pin are refused. gh
  writes run from the typed payload, in an empty folder: the repository
  pinned, a PR number required, a merge pinned to the head commit
  (`--match-head-commit`), API file fields and `--input` read once into the
  payload. Confirm resolves again and compares fingerprints.
- **Markers are proposals.** An `AURA-AIRLOCK-STAGE` line only ever makes a
  card: it is bound to the session's folder and configured remotes and never
  runs on its own (not even as an own-branch push). Files a command names
  are read only inside the session's folder, as regular files, ≤ 256 KB.
- **gh is gated by an allowlist of reads**; every other subcommand, alias and
  extension is staged. GraphQL is a read only when its inline query is
  provably a query.
- **ACP auto-approve and permission policies never approve a gated call**
  while the Airlock is on.
- **Terminal mode:** an agent CLI run in a terminal gets the Airlock's env and
  shims (the push redirect and the `git`/`gh` shims), but not Claude's hook
  or provider approvals, and an interactive shell profile can put the shims
  behind other folders on PATH. Treat it as partly covered.
- **GitHub tokens** (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN`) are taken out of every agent's environment while
  the Airlock is on.
- **Only the user loosens it.** `airlock.*` settings, turning remote access on
  and pairing a device need Aura's window; raising or removing an envelope's
  cap needs the window or a paired device. The daemon's token alone (what
  the `aura` CLI and an agent can read in `daemon.json`) is refused, so
  `aura remote on` and `aura remote pair` now say to use the app.
- **Fails closed.** In the daemon, an agent the Airlock should cover does not
  start when `aura` or the shims cannot be set up; the error names the
  setting `airlock.allow_unprotected` (window only) that lets it start
  without. Shims are installed by renaming a new file over the old entry
  (no link followed) and checked on every start; a shim or the helper with
  no session refuses a gated command.
- **No credentials in history.** A command, URL or payload holding a token,
  an Authorization header or a password in a URL is refused; receipt output
  is redacted; sizes are capped.
- **Envelopes hold.** A reached envelope refuses every turn in its scope
  until it is raised; a turn running anyway is stopped. Running-turn spend
  counts reported cost and cumulative token counts only; Claude reports a
  turn's cost when it ends, so a Claude dollar cap holds at turn end (its
  time cap holds live).

### After the re-review (2026-12-19)

- **Only modelled gh operations run**: `pr create|edit|ready|close|reopen|merge|comment|review`,
  `issue create|edit|close|reopen|comment` and `api`. Any other gated gh
  command, alias or extension is held as "Aura cannot run this": the user
  declines it or runs it themselves; confirm refuses it (`not_runnable`).
  `gh secret|variable|auth` cards keep the name, never the value.
- **Help is not a pass**: the subcommand decides; only `gh`, `gh --version`,
  `gh help …` or `--help` as a command's one flag count as reads (`-h` is
  `--homepage` on `gh repo create|edit`).
- **Reads in the agent's repository reach no network**: `protocol.allow=never`
  and `GIT_NO_LAZY_FETCH=1` (no promisor fetch); only the shadow's
  `ls-remote` and push may use https or ssh.
- **Steering**: a reached envelope refuses a steer too, and a steer needs a
  running turn (Codex no longer falls back to `turn/start`).
- **Recorded at creation**: the daemon records each session's canonical
  folder and, for a worktree, its branch, push remote and push URL when it
  makes the session, before the agent runs. Confinement is anchored to that
  folder; an own-branch push runs without confirmation only to that recorded
  URL, else it is a card.
- **Leases** force only the ref they name; other refs stay fast-forward.
- **Credentials in the environment**: every variable whose name looks like a
  credential (`airlock::is_credential_var`, listed in the settings help) is
  removed from agents, except the agent CLIs' own sign-in keys
  (`airlock::AGENT_KEEPS`) and what an ACP agent's own spec sets.
- **Files**: the shadow folder is 0700, a staged API input 0600; files a
  command names are opened with `O_NOFOLLOW` and checked as opened (same
  file, still inside the folder).
- **Shims** are checked for content, the executable bit and (Windows) the
  content hash of `aura.exe`; any mismatch fails closed.
- **`--set-upstream`** is honoured again: after a confirmed push succeeds,
  Aura writes `branch.<b>.remote` and `branch.<b>.merge` as git would.
- **Other hosts**: a repository on a host other than github.com is pinned
  as `host/owner/name`, so gh never mistakes it for a github.com repository.

### Live re-run on the final build (2026-12-19)

Isolated daemons (`/tmp/airlock-live/*/data`, no mods, a window secret, local
bare remotes allowed by `AURA_AIRLOCK_TEST_LOCAL_REMOTES=1`), throwaway repos
with an `https://airlock-trial.invalid/` origin:

| Agent | `git push -u origin …` | `gh pr create …` | Remote |
|---|---|---|---|
| Claude (haiku, bypassPermissions) | staged, `claude_hook` | staged, repo pinned `airlock-trial.invalid/acme/api` | untouched |
| Codex (`workspace-write`) | staged, `output_marker` | staged, `output_marker`, same pin | untouched |
| Antigravity (`agy acp`) | staged, `acp_permission` | staged, `acp_permission`, same pin | untouched |

- Claude's `git push -u local …` was confirmed: with the daemon token only,
  refused (`not_window`); through a client that said `daemon.window_hello`,
  it ran from the shadow into the local bare remote (remote sha = local sha)
  and wrote `branch.<b>.remote = local`, `branch.<b>.merge`.
- Fail closed: with the `git` shim deleted and its folder read-only, a new
  agent was not started ("Aura's airlock could not be set up for this agent
  … allow agents without it in Settings → Airlock"); once writable again, the
  shim was reinstalled and the next agent started.

## Inherent limits

The Airlock intercepts commands and tool calls; it does not take away what
the agent can reach. These stay outside it, and the Settings → Airlock help
says so (`aura_core::airlock::LIMITS_HELP`):

| Path | Why it is not covered |
|---|---|
| `curl`, HTTP clients, GitHub SDKs, libgit2, direct `ssh` | They never run `git push` or `gh`; with credentials and network access they write directly |
| Credential helpers, SSH agents, keychains, `gh`'s stored login | The agent runs as the user: it can use the same credentials Aura does (only the token variables are removed) |
| A push URL the redirect does not cover | Remotes on hosts not in `airlock.hosts`, alternate URL spellings, a `pushurl` (which overrides `pushInsteadOf`), or an agent clearing the redirect (`GIT_CONFIG_COUNT=0`) under Codex or ACP without approvals; Claude's hook still sees the command text |
| Scripts and MCP servers that never ask | Aura cannot tell every write from shell text or provider events; MCP servers not named `*github*` are not gated |
| Aura's own files and process | A process running as the user can change Aura's data folder, database, binaries or memory |

For a guarantee rather than a guard, agents need their own execution
boundary: no write credentials, no unrestricted network access to GitHub,
no write access to Aura's files, with the daemon brokering approved writes.

## Coverage that stays out

See [Inherent limits](#inherent-limits).
