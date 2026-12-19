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

- **Confirmed git commands run hardened**: `core.hooksPath=/dev/null`,
  `core.fsmonitor=`, `protocol.ext.allow=never`. The repository is the
  agent's, and the push runs with the user's credentials outside any
  sandbox, so repository hooks (a `pre-push` too) do not run there. The
  repository's other config (`core.sshCommand`, credential helpers) is still
  read by git.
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
- **Collisions** read worktrees with git hardened as above plus
  `--no-ext-diff --no-textconv`, as Aura's local git views do; unlike the
  remote-device views they do not avoid clean filters.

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

## Coverage that stays out

`curl` or other HTTP clients writing to GitHub; MCP servers not named
`*github*`; remotes on hosts not in `airlock.hosts`; an agent that deliberately
clears the redirect (`GIT_CONFIG_COUNT=0 git push`) under Codex or ACP without
approvals (Claude's hook still sees the command text).
