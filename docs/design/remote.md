# Remote access — design and protocol

Status: implemented (released in 0.6.0). This file is the
contract for remote clients (the Android app first). Field names below are
exactly what goes over the wire.

## 1. What it is

Aura's daemon (`aurad`) serves its JSON-RPC 2.0 API on a loopback WebSocket
for the desktop app and the CLI. Remote access adds an **opt-in second
listener**: a TLS WebSocket, `wss://<host>:<port>/`, off by default, that
speaks the same JSON-RPC protocol to paired devices, limited to an explicit
allowlist of methods.

- Default bind address `0.0.0.0`, default port `7443`.
- Self-signed certificate made on first enable, kept in the data directory
  (`<data_dir>/remote/cert.pem`, `key.pem`, 0600) and reused after that.
  Clients **pin its SHA-256 fingerprint** (lowercase hex of the DER
  certificate, no separators). There is no CA and the certificate's host name
  is not meaningful: clients must skip host name verification and check the
  fingerprint instead.
- Config and paired devices live in `<data_dir>/remote/config.json` and
  `devices.json` (0600). Changing the config starts, stops or rebinds the
  listener at once; no daemon restart.
- `serverId` is a random UUID made once per installation and kept in
  `config.json`.

Turning it on, from a terminal (the desktop UI uses the same RPCs):

```bash
aura remote on [--bind 0.0.0.0] [--port 7443] [--name "Studio Mac"]
aura remote pair       # prints the code, fingerprint, addresses and the aura:// link
aura remote devices    # aura remote revoke <deviceId>; aura remote off
```

`aura remote on` and `aura remote pair` ask for confirmation at a terminal
and refuse to run inside an Aura session (when `AURA_SESSION_ID` or
`AURA_SESSION` is set, which Aura sets for every agent and terminal it
starts) or without a terminal on stdin.

## 2. Threat model (short)

- **Network attacker** (same Wi-Fi, café, LAN): sees only TLS. Without the
  pinned fingerprint a client refuses the connection, so no MITM. Without a
  valid pair code or device token the attacker can only call `remote.pair` /
  `remote.auth`, which are rate limited (5 failures per minute per IP, then
  every attempt is refused and the connection closed). Pair codes are 8 chars
  from a 31-character alphabet (`A–Z` and `2–9` without `I`, `L`, `O`) (~8.5·10¹¹), live 5 minutes and work once.
- **Lost or stolen phone**: the user revokes the device on the desktop
  (`remote.revokeDevice`); its live connections drop at once and its token is
  refused from then on. Tokens are 32 random bytes and the daemon stores only
  their SHA-256 hash.
- **A paired device is the user** for what the allowlist permits: it can read
  every session and send agents messages, and agents can run commands. It can
  not change settings, read the file system directly, manage mods, delete
  sessions, update Aura or manage remote access itself. It may use a mod only
  when the mod offers itself (`remote` in its mod.json) **and** the user
  allowed it in Settings › Mods on this computer, and only the names the mod
  lists ([remote-mods.md](remote-mods.md)).
- **An agent on the desktop opening remote access**: a session's tools
  (session tokens) may only turn remote access off and revoke devices;
  enabling, moving (bind/port) and pairing are refused with -32003. The CLI
  refuses `on`/`pair` inside an Aura session and without a terminal. This
  raises the bar; it is not a hard boundary against an agent that runs as the
  user, strips its environment and reads `daemon.json` itself.
- Out of scope: a process running as the same user on the desktop (it can
  read the data directory and the local token anyway).

## 3. Pairing flow

1. On the desktop, the user enables remote access (`remote.configure
   {enabled: true}`) and starts pairing (`remote.startPairing`). The app shows
   the returned `uri` as a QR code plus the code, the fingerprint and the
   addresses to pick from.
2. The phone scans `aura://pair?host=<ip>&port=<port>&fp=<fingerprint>&code=<code>&name=<server name>[&alt=<other addresses>]`.
   Every value is percent-encoded (an IPv6 host's colons as `%3A`, a space in
   the name as `%20`). `host` is the first of `addresses` (a bare IP, IPv6
   not bracketed).
   `alt` is optional: the rest of `addresses`, comma separated, IPv6 ones in
   brackets (`100.75.1.9,[2001:db8::5]`, sent as
   `100.75.1.9%2C%5B2001%3Adb8%3A%3A5%5D`). It is left out when there is only
   one address (e.g. the listener is bound to one IP). Decode the value, split
   on `,`, strip the brackets; try `host` first, then each `alt` in order,
   always with the same `port` and `fp`.
3. The phone opens `wss://host:port/` with TLS, accepting exactly the
   certificate whose SHA-256 is `fp`.
4. It calls `remote.pair {code, deviceName}` and gets
   `{deviceId, token, serverId, serverName, version}`. It stores
   `serverId, deviceId, token, host, port, fp` securely. The connection is now
   authenticated as that device.
5. On every later connection the phone calls `remote.auth {deviceId, token}`
   first. A new `remote.startPairing` replaces the previous code.

Before `remote.pair` or `remote.auth` succeeds, every other method is answered
with **-32010** and the connection is closed. A connection must have
authenticated 30 seconds after the TCP connect, TLS handshake and WebSocket
upgrade included; otherwise it is closed at whatever stage it is. At most 32
connections may be unauthenticated at once; more are closed right after
connect (the TLS handshake fails), so retry a little later. A failed pair/auth answers with the
error and closes the connection.

## 4. Transport details

- URL path: `/` (also accepted: `/ws`). Text frames carry JSON-RPC: requests
  `{"id": 1, "method": "...", "params": {...}}`, responses
  `{"id": 1, "result": ...}` or `{"id": 1, "error": {"code", "message", "data"?}}`,
  notifications `{"method": "...", "params": ...}` (no `id`). The
  `"jsonrpc": "2.0"` member is optional on requests and is not sent back,
  same as the loopback API.
- Message (and frame) limit: 16 MB. Before authentication, any message over
  64 KB closes the connection without an answer.
- The server answers WebSocket pings with pongs. There is no app-level
  heartbeat; use WebSocket pings (e.g. OkHttp `pingInterval`).
- The server never sends binary (PTY) frames to remote clients, and ignores
  binary frames from them.

## 5. Error codes

| code    | meaning | connection |
|---------|---------|------------|
| -32700  | parse error | stays |
| -32601  | unknown method | stays |
| -32602  | bad params (message says what) | stays |
| -32000  | internal / the operation failed (message says why) | stays |
| -32003  | forbidden: method not allowed for remote clients, or a parameter not allowed (e.g. `session.create` outside a known project). Mod calls say why in `data.code`: `not_offered`, `not_allowed`, `revoked`, `too_large` | stays |
| -32010  | not authenticated yet: call `remote.pair` or `remote.auth` first | **closed** |
| -32011  | auth failed: unknown or revoked device, or wrong token | **closed** |
| -32012  | pair code invalid, expired or already used | **closed** |
| -32013  | rate limited: too many failed pair/auth attempts from this IP; `data.retryAfterSecs` | **closed** |

## 6. Pre-auth methods (remote listener only)

### `remote.pair`
params `{code: string, deviceName: string}` — `code` compared
case-insensitively, spaces and dashes ignored. `deviceName` trimmed and
truncated to 64 characters; empty becomes `"Device"`.
result `{deviceId: string, token: string, serverId: string, serverName: string, version: string}`
— `token` is 64 lowercase hex characters, shown only this once.

### `remote.auth`
params `{deviceId: string, token: string}`
result `{serverId: string, serverName: string, version: string}`

Both are refused with -32003 on the loopback listener.

## 7. Local management methods (loopback only)

Refused with -32003 on the remote listener. A session's tools (session
tokens) may only call `remote.configure {enabled: false}` (also with
`serverName`) and `remote.revokeDevice`; enabling, `bindAddress`, `port`,
`remote.startPairing`, `remote.status` and `remote.listDevices` are refused
for them with -32003.

### `remote.status` → `RemoteStatus`
```ts
{ enabled: boolean, bindAddress: string, port: number, serverName: string,
  serverId: string, fingerprint: string | null, listening: boolean,
  error: string | null, addresses: string[] }
```
`fingerprint` is null until the certificate exists (first enable).
`error` says why the listener is not up (e.g. the port is taken).
`addresses` are the machine's non-loopback IP addresses, IPv4 first.

### `remote.configure` → `RemoteStatus`
params `{enabled?: boolean, bindAddress?: string, port?: number, serverName?: string}`
— omitted fields keep their value. `bindAddress` must be an IP address,
`port` 1–65535, `serverName` 1–64 characters after trimming. Applied at once.
A bind failure does not fail the call: it shows in `error`, `listening: false`.

### `remote.startPairing` → `PairingInfo`
```ts
{ code: string, expiresAt: string /* RFC 3339 */, uri: string,
  fingerprint: string, addresses: string[] }
```
Fails (-32000) when remote access is off.

### `remote.listDevices` → `RemoteDevice[]`
```ts
{ deviceId: string, name: string, pairedAt: string, lastSeenAt: string | null,
  lastAddress: string | null }
```

### `remote.revokeDevice` → `true`
params `{deviceId: string}` — forgets the device and closes its live
connections. Unknown id: -32000.

## 8. Methods allowed for remote clients

The single source of truth is `REMOTE_ALLOWED_METHODS` in
`crates/aura-rpc/src/remote.rs`. Everything else gets -32003. Shapes are the
ts-rs types in `apps/desktop/src/gen/` (`Session.ts`, `Event.ts`, …);
snake_case field names unless noted.

| method | params | result |
|---|---|---|
| `daemon.ping` | `{}` | `"pong"` |
| `daemon.info` | `{}` | `{version, pid, started_at}` (redacted: no token, port or data dir) |
| `provider.list` | `{}` | `ProviderInfo[]` — the agents: `kind`, `display_name`, `available`, `capabilities`, `agents` (ACP agents) |
| `provider.models` | `{provider}` | `ModelInfo[]` |
| `orchestrator.projects` | `{}` | `Project[]` — `{path, repo, groups, sessions, last_used}` |
| `workspace.list` | `{}` | `Workspace[]` |
| `workspace.create` | `{name}` | `Workspace` — `name` 1–40 characters, unique ignoring case |
| `workspace.rename` | `{id, name}` | `Workspace` |
| `session.set_workspace` | `{id, workspace}` | `Session[]` — the session and its workers, moved; a worker alone is refused (it stays with its orchestrator) |
| `session.list` | `{}` | `Session[]` — includes `status` (`idle`/`running`/`waiting_approval`/`waiting_input`/`error`/`exited`), `pending_count`, `attention` (`done`/`failed`/`waiting`/null) |
| `session.get` | `{id}` | `Session` |
| `session.history` | `{id, after_seq?: number = 0, limit?: number = 5000}` | `StoredEvent[]` — `{seq, ts, event}`; page with the last `seq` |
| `session.pending` | `{}` | `{approvals: Approval[], inputs: UserInputRequest[]}` |
| `session.attachment` | `{id, attachment}` | `{data: base64, media_type}` — images referenced from a transcript |
| `session.send` | `{id, input: {text, images?: ImageInput[], steer?: bool}}` | `true` (starts the agent if it is not running). Images must carry `data` (base64) + `media_type`; an image with a `path` is refused with -32003. Refused (-32003) for sessions with `mode: "terminal"` |
| `session.interrupt` | `{id}` | `true`. Refused (-32003) for `mode: "terminal"` sessions |
| `session.stop` | `{id}` | `true` |
| `session.respond_approval` | `{id, approval_id, decision: {option, updated_input?, message?}}` | `true` — `option`: `accept`/`accept_for_session`/`decline`/`cancel`/`edit_input` |
| `session.respond_input` | `{id, response: {request_id, answers: {[questionId]: string[]}, declined?: bool}}` | `true` |
| `session.mark_seen` | `{id}` | `Session` (clears `attention`, sets `seen_at`; never changes `work_state`) |
| `session.mark_unread` | `{id}` | `Session` (sets `attention: done` when it has none) |
| `work.accept` | `{id, force?: bool}` | `Session` — accepted: `done`, or `waiting` on its PR. Errors (`data.code`): `pending_open`, `needs_force` (a blocker: send `force`), `working`, `archived` |
| `work.unaccept` | `{id}` | `Session` — back to review; `not_accepted` unless the user accepted it |
| `work.later` | `{id, until: string \| null}` | `Session` — parked until `until` (RFC 3339) or until brought back; `in_past`, `archived` |
| `work.bring_back` | `{id}` | `Session`; `not_later` |
| `work.dismiss` | `{id}` | `Session` — the blocker cleared; `no_blocker` |
| `work.result` | `{id, turn_id?}` | `TurnResult` — the Result card of the latest result (or `turn_id`); `no_result` |
| `work.result_from_last_turn` | `{id}` | `Session` — the last turn becomes the result ("Review what's there"), Ready; its blocker dismissed. `working` (also while an orchestrator's workers work), `no_turn`, `pending_open`, `archived`, `not_reviewable` (a terminal; a feature owner, whose result is its delivery) |
| `work.recap` | `{since}` | `Recap` — leaders' latest work change each since `since` (the work log keeps 30 days), and `spend_by_session`: the 10 sessions that spent most since then |
| `session.create` | see below | `Session` |
| `session.git_status` | `{id}` | `SafeStatus` — `{files: FileStatus[], truncated}` for the session's own folder (its worktree when it has one); `{files: [], truncated: false}` when it is no repository |
| `session.git_diff_stat` | `{id, base?}` | `SafeDiffStat` — `{files: DiffStat[], truncated}`, each `{path, added, deleted}` against HEAD (or `base`) |
| `session.git_diff` | `{id, path?, staged?, base?}` | unified diff text, untracked files included; `""` when no repository. When cut, it ends with a line `# aura: truncated: …` |
| `feature.list` | `{}` | `Feature[]` — a feature owner's questions to the user are in `questions` |
| `feature.get` | `{id}` | `Feature` |
| `feature.answer` | `{id, question, option?, text?}` | `Feature` — answer a feature owner's question (`id` is the owner session) |
| `usage.summary` | `{from?, to?, groupBy?: "day"\|"session"\|"feature"\|"project"\|"agent"\|"model" = "day", splitBy?, timeZone?: string, tzOffsetMinutes?: number = 0, limit?: number = 50}` | `UsageSummary` (camelCase) — turns that ended in `[from, to)` (RFC 3339), summed: `totals` and `groups` (days in order with empty days filled in; else largest cost first, `more` = groups cut by `limit`). `splitBy` splits each group into `parts` (stacked bars). Send `timeZone` (IANA, e.g. `Europe/Amsterdam`) so days follow daylight saving; `tzOffsetMinutes` is the fallback. Input tokens are uncached input for every agent |
| `usage.session` | `{id, includeWorkers?: bool}` | `SessionUsage` (camelCase) — the session's `turns` (per turn: tokens, cache read/write, context after it, cost and whether `estimated`), `totals`, `allTotals` with its workers, `models`, `workers` |
| `usage.report` | `{from, to, title?, timeZone?, tzOffsetMinutes?}` | `UsageReport` (camelCase) — a summary of the period in Markdown, against the period of the same length before; made from the data, no model call |
| `usage.reports` | `{}` | `UsageReport[]` — the daily summaries Aura wrote (latest first, at most 30) |
| `template.list` | `{}` | `SessionTemplate[]` by name |
| `template.create` | `TemplateInput` | `SessionTemplate` — a preset of `session.create`'s options; `name` 1–60 characters, unique ignoring case. A session started from it is still a remote `session.create`, with every check below (a template's folder outside the known projects is refused then) |
| `template.update` | `{id, ...TemplateInput}` | `SessionTemplate` |
| `template.delete` | `{id}` | `true` |
| `mods.remote_list` | `{}` | `RemoteModInfo[]`: the mods offered to paired devices, with what each offers |
| `mods.remote_ui` | `{id}` | `{id, version, rev, js, css, uiSha256}`: an offered mod's UI half |
| `mods.remote_inbox` | `{}` | `{modId, items}[]` of offered mods that share their inbox |
| `mod.<id>.<name>` | the mod's | the mod's: only names the mod offers and the user allowed |

### Mods for paired devices
`REMOTE_MOD_METHODS` and `REMOTE_MOD_PREFIX` in `crates/aura-rpc/src/remote.rs`;
the mod host decides per call (`RemoteModGate`). Params at most 1 MB
(-32602 `too_large`), answers at most 8 MB (-32000 `too_large`); at most 8 mod
calls running per connection and 32 for all, 120 per 10 s per connection, one
`mods.remote_ui` at a time: more get -32000 `busy` with `retryAfterSecs`. An
answer that is ready after the device was revoked, the user switched the mod
off (even off and on again) or the name left its list is replaced by -32003
`revoked`. Shapes, the user's switch and the client side:
[remote-mods.md](remote-mods.md).

### Git, read-only, for remote clients
The session's changes, read in its own folder only: the device names a
session, never a folder. `path` must be relative and stay inside it (no `..`,
not absolute) and `base` a plain ref (letters, digits, `/ . _ - ~ ^`, not
starting with `-`, no `..`); otherwise -32003. Unknown params (a `cwd`) are
-32602. The desktop's `git.*` methods, and every git write, stay refused.

These do **not** run `git status` or `git diff`: those read working-tree
files through the repository's own config (`core.fsmonitor`, clean/process
filters, external diff drivers, textconv, hooks), which would run commands
the repository — any agent in it — chose. `aura_git::safe` asks git only
for metadata from the index and object store (`rev-parse`, `ls-files
--stage`, `ls-files --others`, `ls-tree`, `cat-file --batch`), with
`core.fsmonitor`, hooks, external diff, `core.sshCommand` and transports
overridden, no system config, no optional locks, no lazy fetch and literal
pathspecs. It reads the working-tree side itself and computes the diff
in-process. Tests run it against a repository configured to touch a marker
file from every one of those settings and assert the marker never appears.

- **Scope**: only the session's folder. In `repo/sub`, `repo/outside.txt` is
  never listed or read. Paths in results are relative to the session's
  folder (`a.txt`, not `sub/a.txt`), in diff headers too. A `path` starting
  with `:` (pathspec magic such as `:(top)x`) is refused with -32003.
- **Symlinks**: never followed. A tracked symlink shows as its link text, as
  git stores it; untracked symlinks and special files are left out; a file
  under a folder that is a symlink is not read (it shows as deleted).
- **Limits**: 300 files; 512 KB of diff per file, 4 MB in total; files and
  blobs over 8 MB are named, not diffed (`# aura: not shown: N bytes is too
  large`); 15 s per call, a git process still running then is killed. What
  is cut sets `truncated` (status, stat) or adds a `# aura: truncated` line
  (diff). At most 2 of these calls at a time per connection (8 for all remote
  connections): more get -32000 with `data.code: "busy"`; retry after one
  finishes.
- **What it costs**: no clean filters or end-of-line conversion are applied,
  so a file only git's filter would call unchanged (LFS, CRLF normalisation)
  shows as changed; renames are not detected (a delete plus an add);
  submodules are left out.

### `session.create` for remote clients
What the desktop's new-session dialog offers. Only these params are accepted
(unknown ones: -32602):
```ts
{ provider: "claude" | "codex" | "acp", agent?: string, cwd: string,
  title?: string, group?: string, workspace?: string, model?: string,
  effort?: string, permission_mode?: string, sandbox_mode?: string,
  system_prompt?: string, mode?: "structured", initial_prompt?: string,
  worktree?: { branch: string, base?: string },
  orchestrator?: boolean, feature_owner?: boolean, feature_goal?: string,
  autonomy?: { level: "autonomous" | "blocking_decisions" | "checkpoints",
               checkpoints: ("after_design" | "before_implementation" | "before_delivery")[] } }
```
`cwd` must be an existing folder that, with symlinks resolved, is the `path`
of a project from `orchestrator.projects` (also resolved) or lies inside one;
otherwise -32003. The session runs in the resolved folder, so its `cwd` may
differ from what was sent. An orchestrator (`orchestrator`, or
`feature_owner`, which makes one) may instead send an empty `cwd`: the daemon
makes it a folder of its own (`folderless`), as the desktop does; a worktree
then is refused (-32003). `worktree.branch` may not contain `..` or start
with `/`, `\` or `-` (-32003). `mode: "terminal"` and the terminal provider
are refused (-32003). Custom commands, resuming or forking native sessions,
making a session another one's worker (`orchestrator_id`) and custom worktree
paths are not available remotely (-32602).

### Notifications
After authentication the connection receives, unasked:

- `event` — `params` is an `Event` (tagged by `type`, all but `workspaces_changed`, `templates_changed`, `usage_report` and `specialist_suggestions_updated` with a
  `session_id`): `session_created`, `session_updated` (status, pending count,
  attention changes), `session_removed`, `turn_started`, `turn_completed`,
  `item_started`, `item_delta`, `item_completed`, `approval_requested`,
  `approval_resolved`, `user_input_requested`, `user_input_resolved`,
  `notice`, `usage`, `process_exited`, `feature_updated`, `workspaces_changed`,
  `templates_changed` (`{templates}`, all of them), `usage_report`
  (`{report}`, the daily usage summary when the user turned it on: worth a
  notification), and a few more a client may ignore. `turn_completed`'s
  `turn.usage` is what that turn spent; `usage.session` has it with costs.
- `lagged` — `{count}`: the client fell behind and events were dropped;
  re-fetch `session.list` and the open session's `session.history`.
- Of offered mods only: `mod.<id>.<event>` for the events the mod offers,
  `mods.notify` and `mods.inbox.changed` when it shares them,
  `mods.settings.changed` for the settings it offers, `mods.remote_changed`
  (re-read `mods.remote_list`) and `notifications.lagged`.

A typical client: `remote.auth` → `session.list` + `session.pending` →
keep the list fresh from `session_*` events (terminal-mode sessions are listed and can be stopped,
but not typed into); for an open session,
`session.history {id}` then apply that session's item/turn events; show
`approval_requested` / `user_input_requested` (and `session_updated` with
`attention: "waiting"`) as notifications.

## 9. Not allowed remotely (examples)

`daemon.shutdown`, `daemon.window_hello`, `usage.daily`, `usage.set_daily`, `settings.*`, `fs.*`, `pty.*`,
`mods.*` (but the three above), `git.*`, `session.delete`, `session.delete_many`, `workspace.delete`, `workspace.touch`, `session.set`,
`session.set_system_prompt`, `prompts.*`, `specialists.*`, `schedules.*`,
`autonomy.set`, `remote.configure` and the other `remote.*` management
methods, the update methods, and session-tool methods (`orchestrator.*`
except `orchestrator.projects`, `owner.*`, `team.*`).

## 10. Without the app: SSH tunnel

The remote listener is a plain TLS WebSocket, so an SSH tunnel to it works
too: `ssh -L 7443:127.0.0.1:7443 user@desktop`, then connect to
`wss://127.0.0.1:7443/` with the same fingerprint. Bind address `127.0.0.1`
keeps the listener off the network entirely in that setup.

## 11. Desktop client

The desktop app is a remote client too: it pairs with other Aura
installations (a home server, another Mac) the way the phone does, and shows
one computer at a time — "This Mac" or a paired remote — while staying
connected to all of them.

### Why a loopback bridge

The webview cannot pin a self-signed certificate: WebKit/WebView2 only
accept certificates the OS trusts, and the remote's is self-signed by design.
So TLS to a remote happens in the Tauri shell, in Rust
(`crates/aura-remote-client`), and the webview reaches it through a bridge:

- The shell listens on `127.0.0.1` at a random port (started the first time
  the remotes are asked for). Each paired remote has its own random 256-bit
  bridge secret, kept in memory only.
- The webview opens `ws://127.0.0.1:<port>/ws?token=<secret>` — the same URL
  shape, CSP rule (`connect-src ws://127.0.0.1:*`) and `RpcClient` it uses for
  its own daemon.
- For each such connection the shell opens `wss://<remote>/` with a rustls
  verifier that accepts exactly the pinned fingerprint (no CA, no host name
  check; the handshake signature is still checked against the pinned
  certificate's key), calls `remote.auth` with the device token from the
  keychain, and only then completes the webview's WebSocket upgrade. From
  there it copies text frames both ways and drops binary (PTY) frames.

Considered and not taken: Tauri commands and events per call
(`invoke("remote_call")` plus an event per notification). It needs a second
client implementation in the frontend and pushes every streamed transcript
delta through Tauri's IPC; the bridge keeps one client and one code path for
local and remote, and the device token never enters the webview.

The bridge's secret only protects against other local processes that are
not the user (the same threat model as the daemon's loopback token, §2).

### State, backoff and failure

The shell keeps each remote's state and sends the whole list to every window
as `aura://remotes-changed` on every change:

| `state.kind` | meaning |
|---|---|
| `idle` | nothing asked for a connection, or every one was closed |
| `connecting` | an attempt is under way |
| `online` | `{serverName, version}` from `remote.auth` |
| `retrying` | `{reason, retryAt}` (epoch ms): unreachable, timed out, lost, or -32013 (waits `retryAfterSecs`) |
| `revoked` | -32011, the token is gone from the keychain, or another `serverId` answered: **final** until paired again |
| `cert_mismatch` | `{expected, actual}`: another certificate answered: **final** until paired again, never accepted silently |

Attempts back off from 1 s doubling to 30 s with ±20 % jitter (as the
Android app). Until `retryAt` the bridge refuses the webview's reconnects
(HTTP 503 on the upgrade) without touching the network, so the webview
client's own quick reconnect loop costs nothing. A final state is refused
(403) until the user pairs again. Addresses are tried in order — the one that
answered last first, then the rest of `host` + `alt` — and a mismatch on one
address does not stop the others; it is reported only when none connects.
Live connections ping the remote every 15 s and count as lost after 45 s
without anything from it. Removing a remote or pairing it again ends its
bridged connections at once; the webview reconnects on the new token and
certificate.

A remote that goes away never touches the local daemon's connection: they
are separate clients, and the local one is never routed through the bridge.

### Pairing and storage

`remote_pair {host, port, fingerprint, code, alt, replaces?}` (from a pasted
`aura://pair` link, or typed) connects with the given fingerprint pinned and
calls `remote.pair` with `deviceName` = this computer's host name. A wrong
fingerprint pairs nothing and names the one the computer showed. Pairing
again with the same `serverId` replaces token and fingerprint and keeps the
user's name for it; with `replaces` set and a different `serverId` (the
remote was reinstalled), the old entry goes.

- Device tokens: the OS keychain (`keyring`: macOS Keychain, Windows
  Credential Manager, Secret Service on Linux), service
  `nl.havick.aura.remote`, account = `serverId`. Never in a file, never in
  the webview or localStorage.
- Everything else (`id`=`serverId`, `label`, `serverName`, `host`, `alt`,
  `port`, `fingerprint`, `deviceId`, `pairedAt`): `<data dir>/desktop/remotes.json`, 0600.
- Removing a remote deletes both. The remote still lists the device until it
  is revoked there (a device cannot revoke itself).

Shell commands: `remotes_list`, `remote_device_name`, `remote_pair`,
`remote_rename`, `remote_remove`, `remote_bridge` (→ `{port, token}`),
`remote_retry`.

### In the app

- **Switcher** at the top of the sidebar (`leader h h`, `⌘K Computer: …`):
  this computer, each remote with its state and waiting count, "Add remote
  computer…", "Manage remote computers…". `leader h n/p` cycles, `leader h l`
  goes back to this computer.
- **What follows the computer shown**: the store's `client`, so the sidebar,
  workspaces, sessions, transcripts, composer, approvals and the new-session
  dialog. Usage history (per-turn lines, the session and global dashboards,
  written summaries) and session templates (also in Settings → Templates,
  which names the computer) are the shown computer's too: a remote allows
  `usage.summary/session/report/reports` and `template.*`. Each computer's view (tabs, selection, workspace, open
  orchestrators) is kept in memory while another is shown; only this
  computer's is saved across restarts. Transcripts reload on return.
- **Always this computer**: settings (all tabs but Templates, including
  remote access itself), the daily usage summary (its setting and its
  notification; a remote's dashboard leaves it out), mods (except a shown
  remote's mods that it offers: [remote-mods.md](remote-mods.md)), themes,
  scheduled tasks, updates (`localClient`).
- **Inbox and badge**: every connected computer's sessions are tracked in the
  background (`session.list` + `session_*` events); the count and the Dock
  badge add them up, and the inbox lists other computers' approvals and
  questions labelled with the computer's name, answers them on that computer,
  and switches to it to open one. Approvals and questions on a computer not
  shown also raise a desktop notification.
- **What a remote refuses** (§9) is hidden or refused with "not available on
  remote computers": `lib/remoteCapabilities.ts` mirrors
  `REMOTE_ALLOWED_METHODS` (a test keeps them equal), the remote client
  refuses other methods before sending, commands that need them leave the
  palette and menus (a key bound to one says why), the new-session dialog
  offers no terminal and picks folders from `orchestrator.projects` instead of
  browsing, terminal sessions show a note instead of a terminal, and git,
  file links and local images are left out.
