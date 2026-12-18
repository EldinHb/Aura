<p align="center">
  <img src="apps/desktop/src-tauri/icons/128x128@2x.png" width="128" height="128" alt="Aura">
</p>

<h1 align="center">Aura</h1>

<p align="center">
  A keyboard-first desktop app for running, supervising and keeping your AI coding agents.<br>
  Claude Code, Codex and any other CLI, in one window. Sessions keep running after you close it.
</p>

<p align="center">
  <a href="https://github.com/EldinHb/Aura/releases/latest"><strong>Download</strong></a> ·
  <a href="#install">Install</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#keyboard-basics">Keyboard</a> ·
  <a href="#building-from-source">Build from source</a>
</p>

<p align="center"><strong>🚧 Work in progress: very early stage 🚧</strong></p>

<p align="center">
  <img src="docs/screenshots/overview.png" width="900" alt="Aura with several agent sessions in the sidebar, a Claude Code transcript in the middle and session details on the right">
</p>

---

## What is Aura?

If you run several AI coding agents at once, you probably have a pile of terminal
tabs, some waiting on an approval you have not seen yet. Aura puts them in one place.

In short: you start sessions in Aura instead of in terminal tabs. The left side lists
every session, grouped by project, with a badge on each one that is waiting for you
and a dot on each one that finished, failed or asked you something since you last
opened it. Click a group's heading to fold it; sessions scheduled tasks started have
a Scheduled tab of their own.
The middle shows what the selected agent is doing and lets you message it. The right
side shows its model, permissions, token usage and actions. You switch between
sessions, answer their questions and approve their commands without leaving the
keyboard, while the agents keep working in the background.

- **Sessions outlive the window.** Agents run in a background daemon (`aurad`), the
  way tmux keeps shells alive. Close Aura, reopen it, and every session is where you
  left it: output, history and pending approvals included. An agent idle for 6 hours
  (Settings → General) has its process stopped; the session stays, and your next
  message starts it again.
- **One transcript for every agent.** Claude Code and Codex sessions are shown in the
  same structured view: messages, reasoning, tool calls, command output, file changes,
  approvals, questions and token usage. The work behind each reply (reasoning, tool
  calls, commands, edits) folds into one row under your message, so the chat stays
  your messages and the agent's answers; open the row to see every step.
- **Other agents through ACP.** Gemini CLI, Google Antigravity, GitHub Copilot, OpenCode, goose, Cursor,
  Qwen Code and any other agent that speaks the
  [Agent Client Protocol](https://agentclientprotocol.com) get the same structured view.
  See [ACP agents](#acp-agents).
- **Any CLI works.** Anything else runs in a real terminal with saved scrollback. A
  Claude Code or Codex session can also switch to the agent's own TUI and back.
- **Orchestrators.** Start an orchestrator and talk to it like in a chat: it needs no
  folder, starts worker sessions with any agent (Claude Code, Codex, ACP agents, mixed
  as it likes) in any of your repositories, hands them tasks and hears back when they
  finish. Every worker is a normal session you can open and message yourself. See
  [Orchestrators](#orchestrators).
- **Feature owners with specialist teams.** Hand a feature to a feature owner: it
  staffs designers, engineers, a tester and reviewers from reusable specialists,
  decides what it can, asks you only what is yours to decide, and ends with a delivery
  report. See [Feature owners & specialists](#feature-owners--specialists).
- **Agents follow up on reviews.** Link a session to several issues and PRs; new
  reviews and comments on your PRs go to its agent, which fixes and pushes, and
  you are told when they arrive and when the agent is done.
  See [Agents follow up on reviews](#agents-follow-up-on-reviews).
- **Scheduled tasks.** Give Aura a prompt and a schedule (every N minutes, hours, days,
  weeks on chosen days, or months on a day) and it starts a new session with that
  prompt each time, also when the window is closed. See
  [Scheduled tasks](#scheduled-tasks).
- **An inbox for approvals and PR changes.** See every session waiting on you, and approve
  or decline with a single key. Changes on the pull requests you follow land there too;
  click one to open the PR. The top bar shows how many items it holds.
  See [Pull request changes in the inbox](#pull-request-changes-in-the-inbox).
- **Git worktrees built in.** Start a session in its own worktree so parallel agents do
  not step on each other. Review the diff, commit and push from Aura. Each session
  shows its branch (unpushed, unpulled and uncommitted counts) and the status of
  the branch's pull request in the sidebar and status bar.
- **Pull request reviews.** See PRs that request your review and your own open PRs
  with their check and review status, run an agent pre-review,
  edit its findings, and post the review to GitHub yourself.
  See [Pull requests and pre-reviews](#pull-requests-and-pre-reviews).
- **Markdown both ways.** Replies render as GitHub-flavoured markdown, with code
  highlighting, tables, task lists, images (web or local files) and file paths you can
  click to show in Finder or Explorer. The message box is a rich text editor
  ([Tiptap](https://tiptap.dev)): markdown formats as you type (`**`, `#`, `-`, `1.`,
  ```` ``` ````, `>`, `[text](url)`), pasted markdown and tables arrive formatted, and
  what is sent is markdown, with text as typed. Switch it to a plain markdown textbox
  with the chip under it or `⌘K` → Composer.
- **Usage and cost.** Every reply shows what its turn spent (tokens, cache, context and
  cost); per-session and global dashboards break it down by day, session, feature,
  project, model and agent, and Aura can write a summary of any period, or one every
  day. `⌘K` → Usage and cost. Models without a known price (Codex and Gemini ones, say)
  count in tokens only until you give them a price per million tokens in Settings → Usage.
- **Session templates.** Save the new-session dialog's options as a template and start
  the next session from it, on the desktop or the phone.
- **Other computers, one window.** Pair the desktop with Aura on another machine (a home
  server, another Mac) and switch between them in the sidebar. See
  [Remote access](#remote-access).
- **Keyboard only.** Command palette, a leader key with a which-key menu, vim-style
  navigation and hint mode for everything else. Every binding can be changed.

### A quick tour

The sidebar sorts your sessions by where they stand: **Waiting for you** (an agent
asks something, wants an approval, or finished and you have not looked yet),
**Working**, and **Idle**. When a session goes from working to waiting for you, Aura
plays a sound — pick one, use your own file, or turn it off in Settings → General.

**Workspaces** keep separate lines of work apart. The name at the top of the sidebar
switches between them (`⌘⇧K`, or `⌃1…9` for the first nine; `Alt+Shift+1…9` on Windows and Linux); `⋯` next to it renames,
deletes (what it holds moves to another workspace, nothing is deleted) or adds one.
The sidebar shows one workspace at a time; `⌘K` still finds every session and switches
to its workspace. Under the list, **Elsewhere** shows what needs you and what is idle
in the other workspaces, and **Scheduled runs** the runs of scheduled tasks that work or
wait on you, from every workspace. Scheduled runs never appear in Waiting for you,
Working or Idle. `Ctrl+Space k` has the workspace commands; `Ctrl+Space s v` moves the
selected session, with its workers, to another workspace.

Every session and page you open gets a **tab** in the main area, like a browser, so
you can keep several things open without losing your place: `Ctrl+Tab` / `Ctrl+⇧Tab`
switch, `Alt+1…9` jump, `⌘W` closes, `⌘⇧T` reopens. Moving through the sidebar with
the keyboard opens a preview tab (in italics) that the next one replaces; it stays
once you write in it, press `Enter` on its row, or double-click its tab.

When an agent needs a decision, its question appears in the transcript and the
session is marked as waiting. Pick options with `1`–`9`, move between questions with
`←` `→` or `Tab`, and press `Enter` to send.

<p align="center">
  <img src="docs/screenshots/question.png" width="900" alt="A Codex session asking two questions, with options picked by keyboard">
</p>

Pull requests that request your review show up under the sessions. An agent can
pre-review one: you get its findings next to the diff, edit or delete them, and
decide yourself what gets posted to GitHub.

<p align="center">
  <img src="docs/screenshots/pull-request.png" width="900" alt="An agent pre-review of a pull request: the diff with two findings, and the editable summary and verdict">
</p>

Aura is not an agent and never calls a model API. Logins, billing and model access
stay with each CLI. Everything runs on your machine; there is no cloud service.

> [!WARNING]
> **Aura is a work in progress at a very early stage.** Expect missing features,
> rough edges and bugs. Behaviour, keybindings and stored data may change between
> releases without a migration path. Bug reports are welcome in
> [Issues](https://github.com/EldinHb/Aura/issues).

## Install

Download the file for your system from the
[latest release](https://github.com/EldinHb/Aura/releases/latest).

| System | File |
|---|---|
| macOS, Apple Silicon (M1 and later) | `Aura_<version>_aarch64.dmg` |
| macOS, Intel | `Aura_<version>_x64.dmg` |
| Windows 10/11 | `Aura_<version>_x64-setup.exe` (or the `.msi`) |
| Debian, Ubuntu | `Aura_<version>_amd64.deb` |
| Fedora, RHEL, openSUSE | `Aura-<version>-1.x86_64.rpm` |
| Any other Linux | `Aura_<version>_amd64.AppImage` |

The daemon and the `aura` command-line tool are included in every installer.

### First launch

The builds are not yet signed with an Apple or Microsoft developer certificate, so
your system will warn you the first time.

- **macOS:** open the `.dmg` and drag Aura to Applications. The first time you open
  it, macOS says it cannot verify the app. Open **System Settings → Privacy &
  Security**, scroll down and click **Open Anyway**. Or run this once in a terminal:
  ```bash
  xattr -dr com.apple.quarantine /Applications/Aura.app
  ```
- **Windows:** if SmartScreen shows "Windows protected your PC", click **More info →
  Run anyway**. Aura needs the WebView2 runtime; Windows 11 already has it, and the
  installer downloads it on Windows 10 when missing.
- **Linux:** install the `.deb` or `.rpm` with your package manager
  (`sudo apt install ./Aura_*.deb`, `sudo dnf install ./Aura-*.rpm`). For the
  AppImage, make it executable first: `chmod +x Aura_*.AppImage`.

### Updates

Aura updates itself. Shortly after it starts, and every 6 hours after that, it looks
for a newer stable release on GitHub (drafts and pre-releases are never offered),
downloads it in the background and checks its signature. A banner then says
**Aura X.Y.Z is ready — Restart to update**, with **Release notes** and **Later**
(which hides it until the next launch or a newer version).

Restarting stops the daemon, installs the new version and opens it, and the new
version starts its own daemon. Your sessions are paused for the moment that takes and
resume afterwards; if any session is working, Aura asks before it restarts.

- **Check by hand:** `⌘K` → Check for updates, `Ctrl+Space u`, or **Check for
  Updates…** in the tray menu. It says "You're up to date" or what went wrong.
- **Settings → General:** turn off **Automatically check for updates**, and see the
  version you run and when Aura last checked.
- **When something fails** (no network, a bad signature, no permission), Aura says so
  with a **Download manually** link to the latest release. Checks Aura starts by itself
  fail quietly and try again 6 hours later; they are in the app's log (see
  [How it works](#how-it-works)).

How each system updates:

| Installed from | Update |
|---|---|
| macOS `.dmg` | Replaces `Aura.app` where it is. If that folder needs an administrator, macOS asks for the password. |
| Windows installer (`-setup.exe`) | Installs for your user only (no administrator rights). Runs the new installer with only a progress bar, then starts Aura again. If the installer is cancelled or fails, Aura starts again and says which version is installed, or that the install is incomplete and should be run again. |
| Windows `.msi`, or an install for all users | Not updated in place, since that needs administrator rights: the banner offers the download, and you run the new installer yourself. |
| Linux AppImage | Replaces the AppImage file, if you can write to it and its folder. |
| Linux `.deb` / `.rpm` | Installs the new package, asking for your password through `pkexec` (or `zenity` / `kdialog`). |

Where Aura cannot replace itself (opened straight from the disk image, from a
location macOS moved it to or through a symbolic link, an AppImage in a read-only folder, a `.deb` without a way
to ask for your password, a Windows install for all users or from the `.msi`), the banner says why and links to the release to install it
by hand.

While an update installs, the `aura` command and the daemon refuse to start ("Aura is
installing version X.Y.Z…"), so nothing holds on to the files being replaced; they
work again once Aura has restarted. On Windows the installer runs in a job that ends
with Aura's update helper, and one still running after 30 minutes is stopped with
everything it started. If Windows cannot confirm that everything stopped (a process can
hang on pending I/O), the lock stays and Aura is not started again until it has; the
next start says what happened. After a failed or cancelled install, Aura checks what is installed and says
which version you have, or that the install is incomplete and should be run again.

The Windows installer itself closes any program that has `aurad.exe` or `aura.exe`
open before it replaces them (through Windows' Restart Manager), not only Aura's own
processes. Updates Aura starts itself stop exactly the processes running those two
files first, so this only matters for an installer you start by hand.

**Known limits**, accepted for now:

- A new window that opens while the daemon is being restarted, and is closed again
  before it has found the daemon, can still connect afterwards in the background.
- Windows: the clean-up of earlier updates' temporary folders and a helper starting up are not
  fully coordinated: in a narrow window right after an update is prepared, a clean-up
  could remove that update's folder, and the install then fails and says so.

**Upgrading from 0.4.0 or earlier:** those versions cannot update themselves. Install
the new version once by hand from the
[latest release](https://github.com/EldinHb/Aura/releases/latest), as above; from
then on Aura updates itself.

## Getting started

1. **Install at least one agent CLI** and sign in to it:
   [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) and/or
   [Codex](https://github.com/openai/codex) (`codex`). Aura looks for them on your
   `PATH` and in the usual install locations (Homebrew, `~/.local/bin`, npm, volta and
   bun globals). If yours is elsewhere, set `AURA_CLAUDE_BIN` or `AURA_CODEX_BIN` to
   the full path. Any [ACP agent](#acp-agents) you have installed works too.
2. **Open Aura.** It starts the daemon for you.
3. **Press `⌘N`** (`Ctrl+N` on Windows and Linux) to start a session, pick a provider
   and a folder, and type a prompt. `⌘⇧N` does the same in a new git worktree.
4. **Press `⌘K`** at any time for the command palette. Every action is in there, with
   its shortcut. `?` shows the keyboard help.

Closing the window hides Aura; your sessions keep running. Quit from the tray icon.
The daemon keeps running after you quit too, so agents can finish their work. Stop it
with `aura daemon stop`.

For PR reviews, also install the [GitHub CLI](https://cli.github.com) and run
`gh auth login`.

## System prompts

Aura adds a system prompt to every agent it starts, built from three parts in this
order:

- **Global**, for every agent. Edit it in Settings → Prompts. Until you change it,
  Aura's default applies: whenever an agent posts on GitHub or another issue tracker
  on your behalf (PR descriptions, reviews, issue comments, new issues), it must end
  the post with a line saying an AI agent wrote it, with the agent, model, model
  version and effort. **Reset to default** brings it back.
- **Per agent**: Claude Code, Codex and each ACP agent, also in Settings → Prompts.
- **Per session**: in the new-session dialog, or later with **Prompt** in the
  inspector (`⌘K` → Session system prompt…).

Aura adds its own parts after the global prompt and after yours: a note asking for
markdown replies, and the instructions for the session's role (orchestrator, feature
owner with its autonomy and meetings, load balancer, worker, team, specialist).
**Full system prompt** in the same dialog (`⌘K` → Show full system prompt…) shows the
complete prompt read-only, part by part with where each comes from, with **Copy full
prompt**. When the running agent started with an earlier version, it says the shown
prompt applies from its next start, or, for an ACP agent whose conversation keeps the
prompt it began with, to a new conversation (whether or not the agent is running).

Conditional sections add text only for some sessions:
`{{#if orchestrator}}…{{/if}}` and `{{#unless load_balancer}}…{{/unless}}`, each with an
optional `{{else}}` for the text to use otherwise, nested up
to 16 deep and left alone inside fenced code blocks, with the conditions `orchestrator`, `worker`, `feature_owner`,
`load_balancer` and `agent=<key>` (`claude`, `codex` or an ACP agent's id). A block
with an unknown condition, an `{{else}}` outside a block, and anything that looks like
a tag but is not one, stays as written, and Settings → Prompts warns about it;
there you can also preview a prompt as a plain session, an orchestrator (with or
without the load balancer) or a worker. When the load balancer is turned on or off,
idle agents whose prompt that changes restart with it.

**Behaviours**, also in Settings → Prompts, are prompts per kind of work: Writing
code, Testing, Code review, Debugging, Refactoring, UI/frontend, Research,
Documentation, Git & pull requests, Security and Planning & design, plus your own
(add, rename, delete). Built-in ones can stay empty or be hidden. Every agent gets
the ones with text in one **Behaviours** part, after its agent's prompt and before
the session's, each under its own heading (`### When you test`, `### When you write
code` and so on; `### <Name>` for your own). A worker hired as a built-in
specialist gets its own kinds of work first, marked "(your main work)": a tester
Testing, a code reviewer Code review, a security reviewer Security, a frontend
engineer UI/frontend and Writing code, a backend engineer Writing code, a UX or UI
designer Planning & design.

**Agent instruction files**, at the bottom of Settings → Prompts, edits the global
instruction files the installed agents' CLIs read themselves, in every session and
also outside Aura: `~/.claude/CLAUDE.md` (Claude Code), `$CODEX_HOME/AGENTS.md`
(Codex, default `~/.codex`; `AGENTS.override.md` is shown when it exists, since Codex
reads it instead), `~/.gemini/GEMINI.md` (Gemini CLI and Antigravity both read it;
Antigravity's `~/.gemini/AGENTS.md` and `~/.gemini/config/` files are shown when they
exist) and `$XDG_CONFIG_HOME/opencode/AGENTS.md` (OpenCode, default `~/.config`).
Saving creates the file and its folder, writes it whole, and asks before writing over
changes made on disk since it was loaded. Only these files can be read or written,
and only by the app, not by a session's tools or a remote device.

`{{agent}}`, `{{model}}` and `{{effort}}` are filled in, after the conditions, with
the values the agent starts with. Claude Code gets the prompt through `--append-system-prompt` and Codex
as developer instructions, in Aura's view and in their own TUI. ACP has no system
prompt, so ACP agents receive it at the start of the first message of a new
conversation. After a change, an idle agent restarts with the new prompt on your next
message; one that is working keeps its prompt until it next starts.

## Orchestrators

An orchestrator is a session you talk to like in a chat: it splits the work over
worker sessions that it starts and directs. Tick **Orchestrator** in the new-session
dialog, or turn an existing session into one with **Orchestrate** in the inspector
(`⌘K` → Make orchestrator). From the command line:
`aura new -p claude --orchestrator --prompt "…"`.

- **No folder of its own.** A new orchestrator belongs to no folder or repository
  (choose **Use a folder** in the dialog, or pass `--cwd`, to give it one anyway). It
  runs in a directory Aura keeps for it under its data directory and names the
  folder or repository of every worker it starts, so one orchestrator can drive work
  in several repositories. It finds them with `list_projects`: the folders your
  sessions work in and the repositories linked to your groups. It has no diff or git,
  and stays an orchestrator. No orchestrator switches to a terminal TUI: reports only
  reach it in the structured view.

- **Any agent, both ways.** The orchestrator can be Claude Code, Codex or an ACP
  agent, and each worker can be any of them too, so a Claude Code orchestrator can
  have Codex implement and Claude review, or the other way round.
- **Load balancer (optional).** Off by default; turn it on in Settings →
  Orchestrators. The orchestrator then picks the agent, model and effort of every
  worker itself, across agents, to spend as few tokens as the work allows: small
  models and low effort for mechanical tasks, strong ones where they pay off, another
  vendor's agent for review. It tells you each choice and why. Aura's routing policy
  can be read and rewritten there; your own rules, preferred agents and models, and
  agents and models never to use come on top and take precedence. Aura refuses to
  start a worker with one you forbade. With the load balancer off, nothing changes.
- **Workers are normal sessions.** In the sidebar they live under their leader (the
  orchestrator or feature owner at the top), never in a row of their own: the leader's
  row is sectioned by its whole tree (one worker waiting on you puts it in Waiting for
  you) and says "4 workers · 1 needs you". Leaders start collapsed; a worker that waits
  on you peeks out anyway. The chevron or the workers chip (or `←` / `→`) shows and hides
  the rest; Aura remembers that per leader. `⌘1…9`, `⌘[` `⌘]` and `j` / `k` move between
  leaders, and through the workers of the one you are on. Open a worker to read along,
  message it, approve its commands, or switch it to the agent's TUI.
- **Cleaning up workers.** "Clean up worker sessions…" (`Ctrl+Space k c`, or `⋯` in the
  sidebar) lists the workers agents started in the workspace, finished ones checked,
  and deletes them after one confirmation; `Ctrl+Space o x`, the workers panel and the
  orchestrator's row do the same for one orchestrator. Orchestrators, worktrees and
  branches are kept.
- **Reports come back by themselves.** When a worker stops (done, failed, or waiting
  for your approval or answer), Aura sends the orchestrator a short report with the
  worker's last reply as soon as the orchestrator is idle. It does not have to poll,
  so it can hand out work, end its turn, and continue when the reports come in.
- **Approvals stay with you.** Workers ask you, not the orchestrator, to approve
  commands; the orchestrator is told which worker is waiting. A worker running the
  same agent as its orchestrator starts with the orchestrator's permission and
  sandbox mode; other agents start with their defaults.
- **Parallel work in worktrees.** The orchestrator can give each worker its own git
  worktree, so workers changing the same repository do not overwrite each other.
- **Deleting goes down the tree.** Deleting an orchestrator deletes the workers it
  started, and theirs; the confirmation says how many. The orchestrator can delete
  its own workers too (`delete_session`), never anyone else's. Worktrees are kept;
  `aura rm --worktree` removes only the deleted session's own.

The orchestrator gets its tools from `aura mcp`, a small MCP server that comes with
Aura. Aura hands it to Claude Code (`--mcp-config`, with the tools allowed), Codex
(config override, with the tools approved) and ACP agents (`mcpServers`). The tools
are `list_agents`, `list_projects`, `start_session`, `send_message`, `list_sessions`,
`read_session`, `wait_for_sessions`, `interrupt_session`, `stop_session` and
`delete_session`, and they only reach the orchestrator's own workers. Its review tools
(`list_pull_requests`, `read_pull_review`, `create_review`, `update_review`,
`add_review_comment`, `edit_review_comment`, `delete_review_comment`, `discard_review`,
`start_pre_review` and `hide_pull_request`) work on your pull request list; see
[Reviews from orchestrators](#reviews-from-orchestrators). Its scheduled-task tools
(`list_scheduled_tasks`, `read_scheduled_task_history`, `create_scheduled_task`,
`update_scheduled_task`, `delete_scheduled_task`, `set_scheduled_task_enabled` and
`run_scheduled_task`) manage your scheduled tasks; see
[Scheduled tasks](#scheduled-tasks). A feature owner
gets more, and so do the workers on its team (see below); a plain orchestrator has
exactly these, and its workers get no tools. Each orchestrator's
`aura mcp` connects to the daemon with a token of its own, which only lets it use that
orchestrator's tools: it cannot act for another session, answer questions meant for
you, change settings, read other sessions or receive their events. A team member's
server holds its own token too, which reaches only its team's tools for itself. These
tools in turn refuse the daemon's own token in `daemon.json`. A session's token stops
working, also on a connection already open, when the session is deleted, stops
orchestrating or, for a team member, leaves its team. That token still opens
everything the app can do, and any program running as you can read it, so Aura keeps
agents apart from each other's tools, not from your account. ACP agents decide
themselves whether to ask before an MCP tool call; if yours does, the requests show up
as approvals like any other. Turning an orchestrator that has a folder back into a
regular session leaves its workers as regular sessions.

## Scheduled tasks

A scheduled task is a prompt Aura starts a new session with on a schedule: a nightly
dependency check, a Monday triage of new issues, a monthly report. Open **Scheduled
tasks** from the line under the sessions in the sidebar, `⌘K` → Scheduled tasks…, or
`Ctrl+Space s c`. The list shows each task's schedule, its next run and how its last
run went; pick one to edit it, **Run now**, disable or delete it, and see its history.

- **What it runs.** A name, the prompt, the agent, model, effort and permission mode
  (chosen like in the new-session dialog), the folder or repository, optionally a new
  git worktree per run on a branch of its own (`scheduled/<name>-<date>-<time>` unless
  you set the start of the name), and optionally a sidebar group.
- **Run as a session, an orchestrator or a feature owner.** Like in the new-session
  dialog, each run can start an [orchestrator](#orchestrators) or a
  [feature owner](#feature-owners--specialists) (with the feature's goal and, if you
  like, its own autonomy). It gets the same instructions and tools as one you start by
  hand, and the workers it starts are its own. An orchestrator or feature owner needs
  no folder: each run gets a directory of its own.
- **When.** Every N minutes or hours (elapsed time, counted from when you save the
  schedule), every N days at a time, every N weeks on the days you pick at a time, or
  every N months on a day at a time. A day a month does not have (the 31st in April,
  the 30th in February) runs on its last day. Times are your local time and follow
  daylight saving time: a time the clock skips (02:30 when the clock jumps from 02:00
  to 03:00) runs when it jumps, a time that comes twice runs once. The editor shows the
  next runs before you save.
- **Every run is a normal session, on the Scheduled tab.** The sidebar lists the runs
  on a Scheduled tab next to Sessions, by task, newest first, with the same row
  actions as any session. The tab shows how many runs it lists and whether one works,
  and, while Sessions is shown, what waits on you there. A run is titled with the
  task's name and the time, and the history links to it. Sessions scheduled tasks
  started before this tab existed are moved there through the run history.
- **The daemon runs them.** Tasks fire whether or not the app is open, and everything
  is kept in Aura's database across restarts.
- **Finished runs let go of their agent.** A minute after a run (and every worker of a
  run as an orchestrator) has finished and waits on nothing, Aura stops its agent
  process. The session and its history stay; a message resumes it. A run that waits
  on you keeps its agent, also a feature owner with a decision or checkpoint review
  open for you while its agent is idle.
- **No pile-ups.** While the session of the previous run is still working (or waits on
  you), a run is skipped and recorded as skipped, unless the task allows overlapping
  runs. Run now follows the same rule. A run as an orchestrator or feature owner
  still works while one of its workers does, even when it is idle itself.
- **Missed runs.** Runs that came due while Aura was not running, or the computer was
  asleep, run once when it is back, however many went by, and the history says how many.
  Set a task to skip them instead and the history records the skip.
- **Failed runs.** A run whose agent cannot start (the CLI is missing, the computer is
  out of resources) is recorded as failed. Its session stays on the Scheduled tab with
  the error, and the history links to it.
- **Clear history.** Clear a task's history in its editor, all of it or only the failed
  and skipped runs. The sessions the runs started are kept.

Orchestrators can manage your scheduled tasks with their tools (see
[Orchestrators](#orchestrators)). They go through the same code as the app, and the
window shows their changes as they happen. An orchestrator cannot choose permission
or sandbox modes: a task it creates runs its own agent with its own modes, any other
agent with the default, and when it changes what a task does (prompt, agent, model,
effort, folder or worktree) the task's modes go back to those. An orchestrator can
only schedule regular sessions, as those are all it can start itself: a task that runs
as an orchestrator or feature owner is yours to set up, and an orchestrator can rename,
reschedule, enable, disable, run or delete one but not change what it does. The
sessions a task starts are yours, not the orchestrator's workers.

## Feature owners & specialists

A feature owner is an orchestrator that owns one feature end to end. You act as its
product owner: you say what you want and why, and it decides, plans, staffs a team of
specialists, directs and checks their work, and comes back to you only for decisions
that are yours. When the feature is done you get a short delivery report. Tick
**Feature owner** in the new-session dialog (`⌘K` → New feature owner), give it a goal,
and optionally an autonomy level of its own. From the command line:
`aura new -p claude --feature-owner --goal "…"`. Plain orchestrators keep working
exactly as before; a feature owner is one with more to do.

- **Specialists.** Reusable personas the owner hires as workers: UX designer, UI
  designer, frontend engineer, backend engineer, tester (QA), code reviewer and
  security reviewer come with Aura. A worker hired as one gets the specialist's
  instructions in its system prompt (role, standards, what to deliver, how to report)
  and runs on the specialist's preferred agent, model and effort unless the owner names
  others; the load balancer's forbidden agents and models still apply. Manage them in
  Settings → Specialists: edit, delete or reset Aura's own to their shipped version,
  add your own, globally or for one project. A project's specialist replaces the
  global one with the same id for work in that project. The sidebar shows each hired
  worker's role next to it.
- **Decisions.** The owner decides what is not yours to decide and logs every decision
  that shapes the feature with its rationale (the inspector shows the log). A decision
  that is yours arrives as a card in the owner's chat: the question, the context, the
  options and the one it recommends. Click an option, add a note or answer in your own
  words; the answer goes back to the owner and into the log as your decision. The
  sidebar marks an owner that waits on you.
- **Autonomy.** Settings → Orchestrators → Feature owners, or per feature:
  - *Autonomous*: decides everything and asks only before irreversible or
    outward-facing actions. Aura refuses any other question.
  - *Blocking decisions* (default): asks only when a decision is truly yours and the
    work cannot go on well without it.
  - *Checkpoints*: as blocking decisions, and stops for your review at the checkpoints
    you pick: after design, before implementation, before delivery. The checkpoint
    becomes a card to approve or send back. While a review is open, Aura refuses to let
    the owner hire, start or message workers, or deliver. After you ask for changes it
    can rework with its team, but nobody new joins and nothing is delivered until a later
    review of that checkpoint is approved. Delivery waits until the latest review of
    every checkpoint you chose is approved, and never withdraws an open review. Only the
    **Approve** option, or an answer that is exactly "approve", "yes", "ok" or "lgtm",
    approves; anything else you write asks for changes.

  At every level the owner asks before irreversible or outward-facing actions: pushing
  to a shared branch or merging, pull requests and issues, releases and deployments,
  deleting data or branches that are not its team's, contacting people or services,
  and spending money.
- **Proposed specialists.** When the team needs a role no specialist covers, the owner
  can propose one. Its card lets you accept it for every project or one project, edit
  it first, or dismiss it.
- **Specialists from repeated work.** Aura keeps every ad-hoc worker an owner starts
  (one hired as no specialist) with its brief, a one-line summary of its role and its
  feature, also after the feature is gone. When a feature is delivered, when the owner
  calls `suggest_specialists`, or when you run `⌘K` → Suggest specialists (or the
  button in Settings → Specialists), Aura looks across those briefs for roles that
  keep coming back. A cheap check runs first: only when at least two briefs look alike,
  and no suggestion was made from them yet, does a small model (Claude Haiku through
  Claude Code, headless and in safe mode, with no tools, settings or MCP servers, in
  a scratch directory and with only the environment it needs to sign in; at most 24
  briefs and 24,000 bytes, three minutes all told) group them into roles. Each role becomes a suggestion card, in the owner's chat and under
  **Suggestions** in Settings → Specialists, with the briefs it was found in and a
  scope: the project when they all come from one repository, otherwise every project.
  Nothing is created until you accept it. Roles an existing specialist covers are left
  out, and a dismissed suggestion is not made again from the same briefs. Switch it
  off, or pick another model, in Settings → Specialists.
- **Delivery report.** The owner ends with a report card: what was done, why, how to
  test it and where (branch, worktree, URL or screen).
- **Meetings.** When a decision needs several roles' views, the owner holds a
  meeting (`hold_meeting`). A written one: a topic, one question, a few team members, and specialists
  hired just for their input if needed. Aura sends every attendee the question at
  once; each answers in writing in its next turn, briefly and without starting on the
  work. When all have answered, or the meeting's time ran out (20 minutes unless the
  owner says otherwise), the owner gets one message with every answer and records
  what it decided from it. When an attendee fails, is stopped, archived or deleted,
  the meeting closes at once, without those still to answer. An attendee busy
  with other work gets the question once it is free. Answers reach the owner only in
  that message, not again as worker reports, so a meeting costs one turn per attendee
  and one for the owner. After a daemon restart, a meeting still collecting asks
  again the attendees that had not answered and closes at its deadline, which may
  have passed already; answers given before the daemon went count, but only from a
  turn that finished. A checkpoint review holds meetings like other work: none while
  the review is open, and after you asked for changes only with the team the owner
  has, without guests.
- **Live meetings.** Settings → Orchestrators → Feature owners: meetings is *Written
  only* by default; a feature can have its own mode (inspector or Team tab). With
  *Live allowed*, a meeting is a thread the owner chairs: in each round the attendees
  speak one after the other, each sent the thread so far, in about the words per turn
  you set (150 by default). After each round the owner gets the round in one message
  and either steers another round (`continue_meeting`), up to the rounds you allow (2
  by default, at most 5), or closes the meeting with its outcome (`close_meeting`).
  A live meeting costs a turn per attendee per round, and every turn reads the thread,
  so the owner is told to hold one only when attendees must react to each other, and a
  written one (`mode: "written"`) otherwise. In written mode Aura refuses live
  meetings. Each round has the meeting's time (20 minutes by default). Only the last
  reply of a turn that finished on the thread counts as a speaker's turn: one its
  agent could not take in goes again, like any message from Aura. A speaker whose turn
  fails after that, or who is still busy when the round's time runs out, misses its
  turn and the next one speaks; one that is deleted, archived or stopped by you skips
  every turn left in the meeting. Checkpoint reviews hold the next round like a new
  meeting. After a daemon restart the meeting goes on at the turn it was at, asking
  again a speaker whose turn did not finish, and nothing is said or reported twice. The Team tab
  shows it as a thread, round by round with the owner's steers, and the chat a
  one-line card with the round and who is speaking.
- **One-on-ones.** Workers on the team can ask each other (`ask_teammate`) and the
  owner (`ask_owner`) directly. The teammate answers in its next turn, the owner with
  `reply_to_teammate`, and the answer comes back to the one who asked. A worker
  waiting on an answer is not reported to the owner until it goes on with it. When
  the one asked is stopped, archived, deleted or fails first, the question gets no
  answer and the asker is told at once. Against
  loops: nobody asks while answering a meeting or a question, a worker has at most two
  questions open and one per teammate, asks the same teammate at most eight times per
  feature, and cannot ask itself or anyone outside the team. One-on-ones go on during
  a checkpoint review: they only pass on what the team knows.
- **Team tab.** A feature owner's session has a **Team** tab next to Chat and Workers,
  which shows only when you open it (click it, `⌘K` → Show the feature owner's team,
  or `Ctrl+Space o t`): the goal, status and autonomy; every member with its role,
  agent, model, effort and status, and a button to open it; the meetings with each
  contribution and the decisions that came out of them; the one-on-ones, who asked
  whom and the answer; the decision log; and the delivery report. The chat itself
  only gets a one-line card per meeting that opens the Team tab on it. Aura
  remembers the tab per owner.

Everything a feature owner records is kept in its feature record in Aura's database,
across restarts, and goes when the owner is deleted; the ad-hoc briefs and the
specialists suggested from them stay. Your answers reach the owner even
when it is busy, failed or the daemon restarts in between. An answer counts as
delivered only once the owner's agent shows it took it in (its own reply to it, or
the turn ending well), not when it merely shows up in the chat; one it took in is
not sent twice. When the agent cannot take an answer, Aura tries again a few times
with growing pauses, then waits until the agent works again. An owner you stop is
sent nothing from Aura (answers, meeting notes, teammates' questions, worker reports,
review activity) until you message it, also across a daemon restart; then what
waited comes, one message at a time. On top of the orchestrator's
tools it has `list_specialists`, `hire`, `ask_user`, `record_decision`, `checkpoint`,
`propose_specialist`, `deliver_report`, `feature_status`, `hold_meeting`,
`continue_meeting`, `close_meeting`, `suggest_specialists` and `reply_to_teammate`. Each worker on its team gets an MCP server of its own
(`aura mcp --worker`) with `list_team`, `ask_teammate` and `ask_owner` only.

## ACP agents

Besides Claude Code and Codex, Aura runs any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP, version 1) in the
structured view. Install one of these, sign in to it once in a terminal, and it shows
up in the new-session dialog:

| Agent | Started as |
|---|---|
| Gemini CLI | `gemini --acp` |
| Antigravity | `agy acp` |
| GitHub Copilot | `copilot --acp` |
| OpenCode | `opencode acp` |
| goose | `goose acp` |
| Cursor | `cursor-agent acp` |
| Qwen Code | `qwen --acp` |
| Kimi CLI | `kimi acp` |
| Mistral Vibe | `vibe-acp` |
| Cline | `cline --acp` |
| Auggie | `auggie --acp` |

Settings → Providers shows which of them Aura found. From the command line:
`aura new --agent gemini --prompt "…"` or `aura new --agent antigravity --prompt "…"`.
Antigravity signs in with `agy login`; its models and thinking levels (the effort is a
separate choice, not part of the model name) are switched in the session like any other
ACP agent's.

**Permissions.** In Settings → Providers, choose an ACP agent and set Read, Edit,
Execute / shell, Fetch / network and Other to Ask or Allow. Save the policy to
apply it to future requests in all sessions of that agent. Aura asks by default.
The policy uses the tool kind reported by the agent. Actions the agent performs
without sending a permission request stay under its own control.

Antigravity's **Auto** mode can still ask before irreversible actions. To allow
single-use tool requests for one session, choose **Auto-approve** at creation or
in the permission picker. This overrides the saved policy, including for commands
and network access. Aura always asks if the agent offers no single-use grant.
Automatic approvals appear in the transcript. Select a native mode to return to the policy. ACP agents
without native modes offer **Use agent policy** and **Auto-approve**.

Orchestrators can pass `permission_mode` to `start_session` and `hire`, for
example `"auto-approve"` for Antigravity. Both tools report the worker's agent,
model, effort and permission mode. Use `list_agents` for the supported model
and effort combinations. Aura checks ACP choices when the agent connects.
Explicit modes more permissive than the orchestrator's own mode require
**Settings → Orchestrators → Let orchestrators start workers that skip approvals**.
This is off by default. Omitting the mode preserves same-agent inheritance.

**Other agents** go in `acp-agents.json` in Aura's data directory (`~/.aura`, or
`$AURA_DATA_DIR`). An entry with the id of a built-in agent replaces it, for example to
use a different path. Aura re-reads the file whenever its window regains focus, and
on Settings → Providers → Re-detect; no restart is needed.

```json
{
  "agents": [
    { "id": "my-agent", "name": "My Agent", "command": ["/opt/my-agent/bin/agent", "--acp"] },
    { "id": "gemini", "name": "Gemini CLI", "command": ["gemini", "--acp"], "env": { "GEMINI_API_KEY": "…" } },
    { "id": "claude-acp", "name": "Claude (ACP)", "command": ["npx", "-y", "@agentclientprotocol/claude-agent-acp"], "login": ["claude", "auth", "login"] }
  ]
}
```

`login` (optional) is the command Aura shows when the agent reports that it is not signed
in. For the built-in agents Aura knows it (`agy login`, `opencode auth login`,
`copilot login`, `goose configure`, `cursor-agent login`, `kimi login`, `vibe --setup`,
`cline auth`, `auggie login`) and keeps the program path you configured. The built-in
hint is chosen by the executable's name (case-insensitive, without `.exe`), so a custom
entry that points at a recognised executable, for example `/opt/tools/opencode`, gets
that program's hint too. For any other program, or a wrapper such as `npx`, without
`login`, Aura says to sign in with the agent's own app or CLI instead of guessing a
command. The command is shown for your shell (PowerShell on Windows, POSIX elsewhere).

**What works:** streamed messages and reasoning, tool calls (commands, file edits with
diffs, other tools), plans, approvals, interrupting, images (for agents that accept
them), context usage, and the agent's slash commands. Models, effort and modes can be
changed with `⌘K` → Model / Effort / Permission mode once the session has started, for
agents that offer them. Sessions resume after a restart when the agent supports it;
otherwise Aura says so and starts a new conversation.

**What does not:** ACP sessions have no terminal mode, cannot be forked, and cannot
run PR pre-reviews (those use Claude Code or Codex). Aura does not give agents access
to its own file system or terminals; they read files and run commands themselves and
ask for approval through ACP.

**Claude Code and Codex over ACP.** The native adapters are the default because they
expose more than ACP does (Codex rate limits and reviews, forking, the native TUI).
Their ACP bridges also work as custom agents, for example
`{ "id": "claude-acp", "name": "Claude (ACP)", "command": ["npx", "-y", "@agentclientprotocol/claude-agent-acp"] }`
or `@agentclientprotocol/codex-acp`.

## Keyboard basics

Shortcuts are shown with macOS keys; use `Ctrl` for `⌘` on Windows and Linux.

| Keys | Action |
|---|---|
| `⌘K` | Command palette (every action lives here) |
| `Ctrl+Space` | Leader menu (which-key shows what comes next) |
| `⌘N` / `⌘⇧N` | New session / new session in a git worktree |
| `⌘1…9`, `⌘[` `⌘]` | Jump between sessions (leaders) in the workspace |
| `⌘⇧K`, `⌃1…9` | Switch workspace / go to workspace 1–9 (`Alt+Shift+1…9` on Windows and Linux; `Ctrl+Space k` for more) |
| `Ctrl+H/J/K/L` | Move focus between sidebar, transcript, composer, inspector |
| `j` `k` `gg` `G` `Enter` | Navigate lists and transcript items |
| `←` `→` | In the sidebar: hide / show a leader's workers, step between it and them; on a section's heading, fold / unfold it |
| `Ctrl+Tab` `Ctrl+⇧Tab`, `Alt+1…9` | Next / previous tab, jump to a tab |
| `⌘W` / `⌘⇧T` | Close the tab / reopen the last closed one |
| `t` | In the sidebar: switch between the Sessions and Scheduled tabs (also `Ctrl+Space s s`) |
| `y` `Y` `n` `e` | Accept / accept for session / decline / edit the oldest pending approval |
| `⌘I` | Inbox: approvals across all sessions and pull request changes |
| `⌘T` | Toggle structured view and the provider's own TUI |
| `⌘D` | Diff of the session's working tree |
| `f` | Hint mode: label everything clickable, type the label |
| `Ctrl+\` or `Esc Esc` | Leave an embedded terminal |
| `?` | Keyboard help |

Everything is rebindable in Settings → Keymap; overrides are stored per user.

## Command line

The `aura` command talks to the same daemon as the app, so sessions started in one
show up in the other.

```bash
aura daemon start|stop|status
aura ls [--all]
aura new --provider claude|codex|terminal|acp [--agent ID] [--cwd DIR] [--title T] [--group G] [--prompt TEXT] [--system-prompt TEXT] [--branch B] [--orchestrator] [--feature-owner [--goal TEXT]] [--resume NATIVE_ID] [-- cmd args...]
aura attach <id>         # raw terminal passthrough; Ctrl+\ detaches
aura send <id> <text>
aura interrupt <id>
aura pending             # approvals and questions waiting across sessions
aura approve <session> <approval-id> [accept|session|decline|cancel]
aura mode <id> terminal|structured
aura kill <id>           # stop the process, keep the session resumable
aura rm <id> [--worktree]
aura events              # live JSON event stream
aura history <id>
aura mods list|new|approve|enable|disable|reload|rescan|logs|call   # see "Mods and themes"
aura themes list|new|check|use
aura remote status|on|off|pair|devices|revoke   # see "Remote access"
aura guide [mods|themes] # guides for coding agents, built into the binary
```

On macOS the installed binary is at `/Applications/Aura.app/Contents/MacOS/aura`;
link it onto your `PATH` to use it from a terminal:

```bash
ln -s /Applications/Aura.app/Contents/MacOS/aura /usr/local/bin/aura
```

Set `AURA_DATA_DIR` to use a different data directory (useful for tests).

## How it works

```
 Aura app (Tauri 2 + React)      aura CLI
            │                        │
            └──── WebSocket (127.0.0.1, token) ────┐
                                                   ▼
                              aurad (daemon, survives the app)
                              sessions · event log (SQLite) · git · GitHub
                                                   │
             ┌─────────────────────┬─────┴───────────────┬──────────────────┐
             ▼                     ▼                     ▼                  ▼
     claude (stream-json)  codex (app-server)   ACP agents (JSON-RPC)  any CLI in a PTY
```

The app starts `aurad` when needed and connects to it over a loopback WebSocket
protected by a token. The daemon writes `~/.aura/daemon.json` (readable only by you)
with the port and token. Session history is stored in SQLite under `~/.aura`.

**Logs.** Both write to the data directory: the daemon to `aurad.log`, the app to
`aura-desktop.log` (a development build to `aura-desktop-dev.log`). The app's log holds
what the window and the updater report, including update checks that failed quietly,
and errors in the window itself. It keeps 5 files of 5 MB (`aura-desktop.log`, then
`.1` up to `.4`, newest first). `RUST_LOG` sets how much is logged (default `info`).

See [`PLAN.md`](PLAN.md) for the full architecture and
[`docs/protocol/`](docs/protocol) for the captured Claude Code and Codex protocols.

## Remote access

Aura can let your phone (the Aura Android app, and later other clients) see and
drive your sessions over the network: list them, read transcripts live, send
messages (with images), answer approvals and questions, interrupt or stop, start a
new session in a project you already use (from a template, if you like), read what a
session changed, and see usage and cost. It is **off by default**.

```bash
aura remote on                    # listen on 0.0.0.0:7443 (TLS)
aura remote on --port 8443 --bind 192.168.1.10 --name "Studio Mac"
aura remote pair                  # one-time code + aura:// link (valid 5 minutes)
aura remote devices               # paired devices, last seen
aura remote revoke <device-id>    # unpair and disconnect a device
aura remote off
```

`on` and `pair` ask you to confirm at a terminal, and refuse to run inside an
Aura session, so an agent cannot open your machine to the network.

The daemon serves a second WebSocket, with TLS and a self-signed certificate made
the first time you turn it on. The phone pins that certificate's fingerprint when
it pairs, so nobody in between can listen in. Pairing uses a one-time code; after
that the device has its own token, which you can revoke at any time. Failed
attempts are rate limited. Remote devices get only what a phone needs: they cannot
change settings, browse files, manage mods, delete sessions, use terminals or
change remote access itself. What a session changed is read without running
anything the repository configures (hooks, filters, diff drivers), and only in that
session's folder. Everything lives in `~/.aura/remote/` (readable only by you), and
changes apply without restarting the daemon.

**SSH tunnel.** Instead of opening the port to your network you can bind it to
this machine only and tunnel to it: `aura remote on --bind 127.0.0.1`, then on
the other machine `ssh -L 7443:127.0.0.1:7443 you@your-mac` and connect to
`wss://127.0.0.1:7443/` with the same fingerprint.

**Android app.** Download `Aura-<version>-android.apk` from the
[latest release](https://github.com/EldinHb/Aura/releases/latest), copy it to the
phone and open it (Android asks to allow installing from that source), then tap
**Add server** and scan the code from `aura remote pair` or Settings → Remote access.
To build it yourself, see [`apps/android/README.md`](apps/android/README.md).
Besides sessions, the app shows a session's changes, sends photos and screenshots
(also through Android's Share to Aura), shows usage and cost, starts sessions from
templates, and has a home-screen widget and a Quick Settings tile for what waits on
you. Notifications can be tuned per kind in its Settings.

**Another desktop.** The desktop app can pair with Aura on another computer the same
way: the computer switcher at the top of the sidebar → **Add remote computer…**, paste
the `aura://pair` link or type the code. Its certificate is pinned and its token kept
in the system keychain. The window shows one computer at a time; the inbox and the
badge count every connected computer, and what a remote does not allow is hidden or
says so.

**Mods on another computer.** While the window shows a paired computer, it can use
that computer's mods: for example Teams, signed in on a managed Mac, read and answered
from a personal PC. A mod is offered only if it says so in its `mod.json` and you turn
on **Allow paired computers to use this mod** in Settings › Mods on the computer it
runs on; its sign-in and data stay there. The window asks before it runs the other
computer's mod code (unless it is the same as the copy shipped here). See
[`docs/design/remote-mods.md`](docs/design/remote-mods.md).

The protocol, the threat model and the exact methods remote clients may call are in
[`docs/design/remote.md`](docs/design/remote.md).

## Mods and themes

Features beyond running agents come as **mods**: packages with a part that runs
inside the daemon (in a sandbox, allowed only what its manifest lists) and a part
that adds to Aura's window — sidebar sections, views, inspector sections,
commands, keys, settings. Aura ships three, which are on unless you turn them off:

- **GitHub** (`mods/github`): your GitHub account through `gh`, the issue picker in
  the new-session dialog, issue and PR links on sessions, and the pull request
  next to a session's branch.
- **Pull requests** (`mods/pull-requests`): everything in the next section.
- **PR status** (`mods/pr-status`): a card in the Inspector for each pull request
  the selected session and its workers work on: its state, who reviewed and who
  is still to review, its checks, and whether it is ready to merge, kept up to date;
  approved ones can be squash-merged from the card. A PR's title opens its page in a
  tab: the conversation, commits, checks and changed files, laid out like GitHub's. It needs
  the GitHub CLI (`gh`), signed in, and works without the other mods.
- **Teams** (`mods/teams`): your Microsoft Teams chats, with desktop notifications
  for new messages and tools for agents to list, read and send chats as you (an
  agent's message waits for your approval by default). macOS and Windows (the
  sign-in is kept in the Keychain, or with Windows data protection); it needs an Entra app registration
  given in the environment variables `AURA_TEAMS_CLIENT_ID` and
  `AURA_TEAMS_TENANT_ID` (see [mods/teams/README.md](mods/teams/README.md)).

Settings → Mods lists them with what each may do, their settings and their log,
and lets you disable, reload or approve them. Your own mods go in
`~/.aura/mods/<id>`: Aura picks them up while it runs, asks you to approve each
one once, and reloads a mod when you save one of its files. No build step is
needed: a mod can be plain JavaScript files.

**Themes** change Aura's look: a JSON file in `~/.aura/themes/<id>.json` that
starts from the dark or light theme and overrides its design tokens (colours,
fonts, spacing, corners), optionally with a CSS file next to it. Pick one in
Settings → General → Theme; saved changes apply at once.

### For agents

Ask your coding agent to make a mod or a theme for you. Everything it needs is
built into the `aura` command, so it works on any machine with Aura installed:

```bash
aura guide mods            # how to write a mod: manifest, both APIs, the edit loop, an example
aura guide themes          # how to write a theme, with every token and its defaults
aura mods new my-mod       # a working mod (sidebar section, inspector section, daemon RPC)
aura themes new my-theme --base dark
```

The same guides are in [docs/agents/creating-mods.md](docs/agents/creating-mods.md)
and [docs/agents/creating-themes.md](docs/agents/creating-themes.md). To write a mod
in TypeScript inside this repository, with tests, see
[docs/mods/WRITING.md](docs/mods/WRITING.md).

## Pull requests and pre-reviews

This is the bundled **Pull requests** mod (it needs the **GitHub** mod).


The **Needs your review** section below sessions lists open GitHub PRs requesting
**your review** (not PRs where you are merely an assignee). Install GitHub CLI and
run `gh auth login` for github.com, then refresh the section. Aura uses that
account through the daemon; it does not import Gitbuddy's credentials. Optional
`AURA_GH_BIN` selects a GitHub CLI executable outside the usual search paths.

**You reviewed** lists open PRs of others you reviewed and are not asked to review
again; the ones with new commits since your review come first, marked ↻.

Below it, **Your pull requests** lists the open PRs you authored, each in one
group, the first that applies: **Needs your response** (changes requested, or a
review thread where someone else had the last word), **Ready to merge**,
**Waiting for review** (nobody reviewed it yet, or new commits arrived since every
review) and **Reviewed**. Empty groups are left out.

Each PR shows whether it is a draft, its checks (pass, fail, running or none) and
where reviews stand: GitHub's decision, else approved, changes requested or
commented from the latest reviews. A comment-only review counts as reviewed, as on
GitHub; a bot's review (such as Copilot's) never does. A line under the title
names up to three reviewers with their verdict (✓ approved, ✗ changes requested,
✎ commented, … asked), ↻ when new commits arrived since their review, bots
dimmed; hover it for everyone. All groups refresh together once a minute and
collapse independently.

Click a PR to open its description, conversation, existing reviews, metadata and
current diff in the main workspace. Applicable metadata and project fields can
be edited when GitHub grants access. Project fields may require additional GitHub
Projects permissions; their failure does not prevent reviewing the PR. Hide a PR
with its × control and restore it through **Show hidden**. Hiding persists per
account. Settings → Pull requests → **Hide pull requests matching** hides PRs by rule,
one per line: `author:<login>`, `label:<name>`, `repo:<owner/name>`,
`title:<text>` or `draft`, with `*` as a wildcard (`repo:acme/*`,
`title:*chore*`). The default, `author:dependabot`, hides Dependabot PRs; remove
the line to show them again. Rule-hidden PRs are also listed with **Show hidden**. **Review history** keeps results accessible after requests disappear.
The command palette also exposes refresh, hide/restore, history, and section
visibility actions. Session processes and unsent messages survive switching views.

**Pre-review…** always opens settings first: Claude Code or Codex, model, effort,
and default/add/replace review instructions. Replacement affects instructions;
PR context, the output schema and execution restrictions remain in place. The
last confirmed settings become the next default, independently of chat settings.
Current CLI versions supporting schema-constrained output and isolated settings
are required. Missing or incompatible CLIs surface an error without starting a
chat session or silently weakening the review restrictions.

Confirmed jobs run in the daemon (two at a time, with a 15-minute timeout), using
an isolated worktree at the captured commit. Shared partial mirrors are cached
under the daemon's `review-workspaces/mirrors` directory. Worktree contents are
removed on completion/cancellation and stale Git registrations are pruned on
reuse. A checkout failure can fall back to a clearly labeled diff-only review.
Closing the window does not stop jobs. A daemon restart marks interrupted jobs
as failed and resumes jobs that were still queued. Retry always reopens settings
and creates a separate attempt.

The result editor pairs a frozen diff with editable summary, verdict, risk and
findings. Add a finding from a diff line, navigate between findings and the diff,
and delete/restore findings before posting. Draft edits autosave to the daemon;
unsaved changes are also retained locally for recovery. Submitted reviews are
read-only. Provider runs use read-only policies, disable inherited integrations,
and remove GitHub token environment variables; normal chat permissions are not
inherited.

**Submit to GitHub…** saves pending edits and shows the exact review payload.
Only the explicit **Post** action sends it as your GitHub account. Findings stay
anchored to the reviewed commit; a changed PR triggers a warning and refreshed
preview. Unanchorable findings become Additional notes in the body. Deleted
findings and private agent rationale are excluded. A hidden receipt marker lets
Aura reconcile a request whose response was lost. If a submission outcome is
uncertain, use **Reconcile with GitHub**; Aura will not blindly repeat the POST.
The posted review ends with a line saying an AI agent drafted it and a person
reviewed it, naming the agent, the model (with the exact model id when the agent
reports it) and the effort. Each finding the agent wrote carries a short version of
that line; findings you added yourself do not.

### Reviews from orchestrators

An orchestrator can put the reviews its workers did into your pull request list, so
they reach you as pre-reviews do: `create_review` records one for a PR (`owner/repo#n`)
with a verdict, a summary and findings on lines of the PR's diff, signed with the
agent, model and effort of the worker named in `worker`. The PR shows it as
**ready**, and the editor names the orchestrator and worker that recorded it. It can
change what it recorded (`update_review`, `add_review_comment`, `edit_review_comment`,
`delete_review_comment`), discard it, start Aura's own pre-review
(`start_pre_review`), and hide or restore a PR (`hide_pull_request`), and it reads
the list and every pre-review with `list_pull_requests` and `read_pull_review`. These
go through the same checks, autosave revisions and live updates as the editor: what
it changes shows at once, and if you have unsaved edits, saving them asks you to
reload first rather than overwrite either side. A finding you wrote or edited is
yours: the orchestrator cannot change or delete it. A review it records with
`ready: false` shows as **drafting** and is read-only until it sets it ready, or
you choose **Take over and edit**. Posting stays yours: no tool previews, submits
or reconciles a review, and none comments on, edits or merges a PR on GitHub.

### Watching your own PRs for reviews

When a session is linked to a PR (see **Issues & PRs** in the inspector), the
inspector's **Review watch** section and the palette command **Watch PR for
reviews…** start a watch. Pick the reviewers to wait for: requested reviewers are
preselected, and choosing anyone else requests their review as your GitHub
account. The daemon then checks the PR's reviews every minute with plain GitHub
API reads, without an agent, and reports each approval, change request and
comment-only review as a toast, plus a desktop notification when Aura is in the
background. Reviews that existed before the watch started are not reported.

A watch ends when every chosen reviewer has responded or the PR closes. With no
reviewer chosen, it ends at the first review by anyone except the author and
you; automatic bot reviews such as Copilot's do not count unless you pick the bot.
Watches keep running in the daemon while the window is closed, and their results
are waiting in the inspector when you come back. **Check watched PRs for reviews
now** and **Stop watching PR for reviews** are in the palette too.

### Linking issues and PRs to a session

A session can be linked to any number of issues and pull requests. By default
Aura follows the conversation: the issue you ask the agent to work on and the PR
it opens. **Edit issues & PRs…** in the inspector (or the palette) turns that
off per kind and lets you add links mentioned in the session or paste URLs, and
remove them again. The new-session dialog takes several issues up front.

### Agents follow up on reviews

Every minute the daemon also looks at the open PRs you authored that are linked
to a session, with or without a watch. New reviews, inline review comments and
conversation comments go to that session's agent as a message from Aura, as soon
as it is idle. The agent fixes what needs fixing and pushes to the PR's branch;
it leaves the rest, and posting on GitHub, to you unless you told it otherwise.
You get a toast (and a desktop notification when Aura is in the background) when
the activity arrives, and another with the agent's summary when its turn ends.

- Activity that existed before Aura first looked at the PR is not handed over.
- Your own account's reviews and comments are skipped, since agents post as you.
  Conversation comments by bots (CI, coverage) are skipped; bot reviews count.
- An approval without a comment is announced but does not wake the agent.
- When several sessions are linked to the same PR, an orchestrator takes it over
  from its own workers; otherwise the session active last gets it.
- Untick **Hand new reviews and comments on these PRs to this session** in
  **Edit issues & PRs…** to stop it for a session.

### Pull request changes in the inbox

The daemon refreshes your pull requests every minute: the ones you opened, the ones
you are asked to review or have reviewed, and the ones linked to a session. It
compares each with the previous refresh and puts what changed in the inbox, one
entry per PR, with a toast and, when Aura is in the background and **Desktop
notifications** is on, a desktop notification. Click an entry or the notification
to open the PR in Aura; that marks it read.

- Reported: new commits, reviews (bot reviews are marked as such), comments and
  review-thread replies, your review being requested, and merging, closing or
  reopening. On your own PRs and linked ones also checks failing or passing again,
  merge conflicts, and becoming ready to merge.
- Your own actions are never reported, nor are conversation comments by bots.
- Changes found in one refresh form one entry, and later ones join it until you
  read it. The first refresh only records where things stand, and a daemon
  restart reports nothing twice. It all runs in the daemon, so it keeps working
  while the window is closed.
- **Settings → Pull requests** chooses which kinds of change reach the inbox and
  notifications.

---

## Building from source

Aura is a Rust workspace (daemon, CLI, Tauri 2 shell) with a React + TypeScript
frontend.

### Prerequisites

- Rust 1.90+ (stable), Node 20+, pnpm. `aurad` needs 1.89 (`std::fs::File::try_lock`, for the single-instance lock on its data directory) and Tauri 2.12 needs 1.90.
- macOS: Xcode or the Xcode Command Line Tools (with the license accepted).
- Linux: `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev` (Tauri 2 requirements).
- Windows: WebView2 runtime (ships with Windows 11).

### Build and run

```bash
# JavaScript dependencies of the app, the SDK and the mods (one pnpm workspace at the root)
pnpm install

# daemon + CLI (also copies them where the Tauri bundler expects sidecars) and the bundled mods
./scripts/build-sidecars.sh            # debug
./scripts/build-sidecars.sh release    # release
TARGET_TRIPLE=x86_64-apple-darwin ./scripts/build-sidecars.sh release   # cross-compile

# regenerate TypeScript types after changing Rust types
./scripts/export-ts.sh

# desktop app in dev mode (starts Vite, builds the shell, opens the window)
cd apps/desktop && pnpm tauri dev

# desktop app bundle (.app / .deb / .AppImage / .msi / NSIS depending on the host)
cd apps/desktop && pnpm tauri build
# macOS disk image (needs a logged-in GUI session; the DMG step drives Finder)
cd apps/desktop && pnpm tauri build --bundles dmg
```

On macOS, install with `./scripts/install-macos.sh` rather than copying by hand.
`pnpm tauri build` stages a real `Aura.app` in `target/release/bundle/macos/` with
the shipping identifier (`nl.havick.aura`). Launch Services registers any app
bundle it finds, and a registered bundle appears in Spotlight search, so a staged
copy shows up as a second "Aura" and `open -b nl.havick.aura` may resolve to the
build tree. The `.metadata_never_index` marker the build scripts drop in `target/`
keeps build output out of the Spotlight *content* index but does not prevent that
registration — so the install script unregisters and deletes the staging copy once
it is installed, leaving `/Applications/Aura.app` as the only Aura. It also stops
`aurad` first: the daemon outlives the app, and a stale one keeps serving the new
UI (and keeps reporting the CLI versions it detected at its own startup).

### Browser dev mode

The frontend talks to the daemon directly, so it also runs in a plain browser: start `aurad`, run `pnpm dev` in `apps/desktop`, open http://localhost:1420. The Vite dev server serves `~/.aura/daemon.json` on `/__aura/daemon.json` for this purpose (dev only). Playwright end-to-end tests run against this setup (`pnpm e2e`).

### Tests

```bash
cargo test --workspace                         # unit + integration tests (no network)
AURA_LIVE_TESTS=1 cargo test -p aura-provider-claude -- --ignored   # real Claude Code round trip
AURA_LIVE_TESTS=1 cargo test -p aura-provider-codex  -- --ignored   # real Codex round trip
AURA_LIVE_TESTS=1 AURA_ACP_LIVE_AGENT='["gemini","--acp"]' cargo test -p aura-provider-acp -- --ignored   # real ACP agent
cd apps/desktop && pnpm test && pnpm lint      # vitest + eslint (incl. the keyboard-reachability rule)
cd apps/desktop && pnpm e2e                    # Playwright, needs a running daemon + dev server
```

The mod host, the SDK and the bundled mods (no GitHub account or agent quota needed):

```sh
cargo test -p aura-mods -p aura-store         # QuickJS host, permissions, storage, migration
pnpm --filter @aura/github-client test        # the GitHub client the mods share
pnpm mods:typecheck && pnpm mods:test         # mods/github, mods/pull-requests, mods/pr-status, mods/teams
./scripts/build-mods.sh                       # bundle them where the installer picks them up
```

The README screenshots are generated from made-up sessions against a fake daemon,
so they need no daemon, agents or GitHub account and never touch a running Aura.
Regenerate them into `docs/screenshots` with:

```sh
cd apps/desktop && pnpm exec playwright test -c playwright.screenshots.config.ts
```

### Project layout

```
crates/aura-core            domain model, session manager, provider trait, in-memory store
crates/aura-store           SQLite store (rusqlite, FTS5)
crates/aura-pty             PTY spawning (portable-pty) + scrollback ring buffer
crates/aura-terminal        plain terminal provider
crates/aura-provider-claude Claude Code adapter (stream-json)
crates/aura-provider-codex  Codex adapter (app-server JSON-RPC)
crates/aura-provider-acp    Agent Client Protocol adapter (any ACP agent)
crates/aura-rpc             loopback WebSocket JSON-RPC server + client
crates/aura-git             worktrees, status, diff, commit, push (shells out to git)
crates/aura-mods            the mod host: QuickJS runtimes, permissions, the mod API
crates/aurad                the daemon
crates/aura-cli             the `aura` command
apps/desktop                Tauri 2 shell (src-tauri) + React frontend (src); src/mods loads mods' UI
packages/mod-sdk            @aura/mod-sdk: mod API types, `aura-mod build`, test host
packages/github-client      @aura/github-client: GitHub reads and writes shared by the mods
mods/                       the bundled mods (github, pull-requests, pr-status, teams)
docs/mods                   the mod design and how to write one
docs/agents                 the guides `aura guide` prints (making mods and themes)
docs/releases               hand-written release notes, put first in the GitHub release
docs/protocol               captured Claude / Codex traffic and notes
scripts/                    export-ts.sh (Rust -> TS types), build-sidecars.sh, build-mods.sh, install-macos.sh,
                            updater-manifest.mjs (the release's latest.json), test-update-macos.sh
```

### Releasing

Releases are built by [`.github/workflows/release.yml`](.github/workflows/release.yml)
on macOS (Apple Silicon and Intel), Windows and Linux. To publish one:

1. Set the new version in `apps/desktop/src-tauri/tauri.conf.json` (and, to keep them
   in step, `version` in the root `Cargo.toml` and `apps/desktop/package.json`).
2. Commit, then tag and push:
   ```bash
   git tag v0.2.0 && git push origin v0.2.0
   ```

The workflow refuses a tag that does not match the version in `tauri.conf.json`. It
builds every installer into a draft release and publishes it once all platforms
succeed, with release notes generated from the commits since the previous tag. Notes
written by hand go in `docs/releases/<version>.md` (`docs/releases/0.5.0.md`, say): the
workflow puts them first, above the generated ones. The release's notes are also what
the app's update banner links to and what `latest.json` carries.

Every installer is signed for the updater. Before publishing, the workflow assembles
`latest.json` from the signatures ([`scripts/updater-manifest.mjs`](scripts/updater-manifest.mjs))
and uploads it with the release; installed copies read it at
`https://github.com/EldinHb/Aura/releases/latest/download/latest.json` and see the new
version as soon as the release is published. Each platform gets an
`{os}-{arch}-{bundle}` entry, so an MSI, NSIS, `.deb` or `.rpm` install updates with
its own kind, and an `{os}-{arch}` fallback (the NSIS installer on Windows, the
AppImage on Linux). Before it publishes, the script downloads every installer and
verifies its signature against the public key in `tauri.conf.json`, and that it was
signed for the release's version: the checks the app makes. A release with an
unsigned or wrongly signed installer, or a missing platform, is not published.

#### The updater signing key

The app only installs updates signed with Aura's updater key. The public key is in
`apps/desktop/src-tauri/tauri.conf.json` (`plugins.updater.pubkey`); the private key
is never in the repository. On the maintainer's Mac it is at
`~/.tauri/aura-updater.key`, with its password in the Keychain under the service
`aura-updater-key`. The release workflow reads both from repository secrets, set once:

```bash
gh secret set TAURI_SIGNING_PRIVATE_KEY --repo EldinHb/Aura < ~/.tauri/aura-updater.key
security find-generic-password -s aura-updater-key -w | tr -d '\n' \
  | gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --repo EldinHb/Aura
```

Without them the build jobs fail. Keep a copy of the key file and its password
somewhere safe (a password manager): installed copies trust only this key, so if it
is lost, no update can reach them and every user has to install the next version by
hand. A new key goes into `tauri.conf.json` and needs that same manual install. If the
key leaks, anyone who can also publish a release in the repository can ship an update.

`requireSignedVersion` is on: the CLI writes the version into each signature, and the
app rejects a package whose signed version differs from the one `latest.json`
announces, so an old, validly signed release cannot be passed off as a new one.

#### Testing an update

`scripts/test-update-macos.sh` builds the current version and a signed next version
under a test name and identifier (`AuraUpdateTest`, `nl.havick.aura.updatetest`), serves
the second from a local `latest.json`, and checks that the first finds, downloads and
verifies it, stops its daemon, replaces itself, restarts as the new version and starts
the new daemon; and that a copy opened through a symbolic link is offered the update
without installing it. Everything stays under `/private/tmp/aura-update-e2e` with its own data
directory; an installed Aura and `~/.aura` are not touched. It needs the signing key
(above). The local manifest only works in builds with the `updater-test` Cargo
feature, which releases never enable, and only under the test identifier.

## License

MIT, see [`LICENSE`](LICENSE).
