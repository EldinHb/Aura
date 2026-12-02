# Teams

Your Microsoft Teams chats in Aura: the chat list with unread markers, a chat's messages, sending,
marking read, desktop notifications for new messages, and Aura inbox items for unread chats. Agents
get tools to list, read and (if allowed) send chats as you, and the composer has a writing
assistant. Talks to Microsoft Graph directly (`net: login.microsoftonline.com,
graph.microsoft.com`); `orchestratorTools` for the agent tools; `agents` for the writing
assistant (one headless run of Claude Code, Codex or OpenCode per suggestion, without any tool).
Runs on macOS and Windows (on Linux its status is `unconfigured`):

| | macOS | Windows |
| --- | --- | --- |
| Configuration | `printenv` | `powershell`: aurad's environment, else the stored user or machine variable |
| Sign-in kept | login Keychain, through `security` | DPAPI (current user) through `powershell`, blob in the mod's data folder |
| Redirect listener | `python3` | `python3` when it is really installed, else `powershell` |

All four programs are in `permissions.process`; each system runs only its own.

## Setup

The mod signs in with an Entra ID app registration that is **not** in this repository. Aura reads
it from two environment variables, both GUIDs:

| Variable | What |
| --- | --- |
| `AURA_TEAMS_CLIENT_ID` | the app registration's Application (client) id |
| `AURA_TEAMS_TENANT_ID` | the Directory (tenant) id |

The registration must be a public client with the redirect URI `http://localhost` on the
"Mobile and desktop applications" platform (any port is then accepted), and delegated
permissions `User.Read`, `Chat.ReadWrite`, `offline_access` (admin consent
if the tenant requires it). No client secret; "Allow public client flows" is not needed.

**Where to set them.** The variables have to be in the environment of Aura's background service,
`aurad`, which the daemon half runs in. It gets them from whatever started it:

- **Aura opened from Finder, the Dock or Spotlight** (the usual case): the app gets the
  environment of your macOS login session (launchd), not of your shell, and so does the `aurad`
  it starts. `~/.zshrc`, `~/.zshenv` and `~/.zprofile` are **not** read: aurad copies only `PATH`
  from your login shell at start-up (`aura_core::which::adopt_login_path` in
  `crates/aurad/src/main.rs`), no other variable. Set them in launchd:

  ```sh
  launchctl setenv AURA_TEAMS_CLIENT_ID <client id>
  launchctl setenv AURA_TEAMS_TENANT_ID <tenant id>
  ```

  `launchctl setenv` lasts until you log out. To have them after every login, add a LaunchAgent,
  `~/Library/LaunchAgents/local.aura-teams-env.plist`:

  ```xml
  <?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0"><dict>
    <key>Label</key><string>local.aura-teams-env</string>
    <key>ProgramArguments</key><array>
      <string>/bin/sh</string><string>-c</string>
      <string>launchctl setenv AURA_TEAMS_CLIENT_ID &lt;client id&gt;; launchctl setenv AURA_TEAMS_TENANT_ID &lt;tenant id&gt;</string>
    </array>
    <key>RunAtLoad</key><true/>
  </dict></plist>
  ```

  and load it once with `launchctl load ~/Library/LaunchAgents/local.aura-teams-env.plist`.
- **aurad started from a terminal** (`aura daemon start`, any `aura` command that has to start
  it, or `aurad --foreground`): it inherits that terminal's environment, so `export`s in
  `~/.zshenv` work, but only for an aurad started this way.

**Then restart the service.** A running aurad keeps the environment it started with, and quitting
Aura's window leaves it running ("Quit Aura (daemon keeps running)"). Quit Aura, run
`aura daemon stop` (running agents stop; their sessions resume), and open Aura again.

**On Windows**, set them for your user in a terminal (PowerShell or cmd):

```bat
setx AURA_TEAMS_CLIENT_ID <client id>
setx AURA_TEAMS_TENANT_ID <tenant id>
```

`setx` stores them for your user (`HKCU\Environment`); programs started afterwards get them, ones
already running do not. Then quit Aura, run `aura daemon stop`, and open Aura again. (The mod
also reads the stored user and machine values itself when aurad's own environment lacks them, so
after `setx` a click on "Sign in" works even before the restart; the restart keeps everything else
that runs in aurad in step.)

Until both variables are there and are GUIDs, the mod's status is `unconfigured` and its error
names the variable that is missing or wrong, and agents get no Teams tools.

## Layout

- `src/daemon.ts`, `src/daemon/`: the daemon half (Graph, sign-in, polling, agent tools).
- `src/shared/types.ts`: the contract below.
- `src/ui.tsx`: the UI half's `activate`: the "Teams" sidebar tab `chats` (beside Sessions and
  Scheduled, with the number of unread chats as its badge), the `chat` view, the
  status-bar item `unread`, the chat picker dialog, the inbox renderer, notification clicks (the
  target is the chat id) and the commands (Open chat…, Sign in, Sign out, Refresh, Open latest
  unread, Mark all as read, Mark as unread, Open in Teams). `when` context keys: `mod.teams.signedIn`,
  `mod.teams.hasUnread`, `mod.teams.chatOpen`.
- `src/ui/computer.ts`: `ctx.computer` as a hook: Teams on a paired computer (`remote`), or this
  computer's shown under one (`fallback`).
- `src/ui/store.ts`: one zustand store of the status, the chat list and a sign-in in progress,
  kept in step with the `status`, `auth` and `chats` events; `markRead` is optimistic.
- `src/ui/TeamsTab.tsx`: the sidebar tab, filling the sidebar under the tab bar: the states
  `unconfigured` (the error, naming the variable), `signedOut` (Sign in → `signIn` →
  `openExternal(authUrl)`), `signingIn` (Cancel, and a field for the browser's address →
  `completeSignIn`, open at once when `listening` is false), each in the middle of the tab;
  `connecting`, `signedIn`: at the top what is not up to date (a countdown to `retryAt` while
  throttled or offline), "N agent messages waiting for approval" and the filter, then every
  chat, newest first, unread dot and weight, scrolling under them. Showing the tab puts the
  keyboard in the list; keys ↑/↓ Home End, Enter, Shift+Enter or ⌘/Ctrl+Enter for an own tab,
  `/` to the filter, `r`, `m` toggles read/unread. Clicking the status-bar item with nothing
  unread (or with Shift), and Sign in, show the tab.
- `src/ui/ChatView.tsx`, `useChat.ts`, `Composer.tsx`: a chat in a main-area tab (props
  `{key: chatId, chatId, title}`): messages oldest first with day separators, "Load older" with
  `before`, live additions from `newMessages`/`agentSent`/`chats`, the agent-sent label (the
  session's title from Aura's store, else a short id), and the composer (Enter sends,
  Shift+Enter a new line; a failed message stays with Retry and Discard). It marks the chat read
  while its tab shows and the window has focus, once per last message shown (so "Mark as
  unread" in its header sticks), and reports `viewing` when the chat or the focus changes and
  every half `pollSeconds` while shown (`{chatId: null}` when hidden or closed).
- `src/ui/assist.ts`, `AssistMenu.tsx`, `AssistPreview.tsx`, `diff.ts`: the composer's writing
  assistant. The ✨ button (⌘/Ctrl+J; Esc closes) opens "Write for me…" (an instruction, from
  the draft when there is one), the rewrite styles and "Fix spelling & grammar" (both need a
  draft), and the model: `assistModels`, the last choice kept in the mod's storage
  (`assistChoice`), else the settings' defaults. A run shows its model and Cancel
  (`assistCancel`); errors (not installed, timeout, busy …) show inline with Try again. The
  suggestion shows above the box as text (a word diff against the draft for rewrites and fixes)
  with Use (into the box, not sent), Try again and Discard. It is hidden with the composer while
  the chat is locked to this computer's Teams under a paired one.
- `src/ui/html.tsx`: message bodies. Teams HTML is parsed with DOMParser (inert) and rebuilt as
  React elements from an allowlist (p, br, b/strong, i/em, u, s, ul/ol/li, code, pre,
  blockquote, span, div); no attributes survive except an http(s)/mailto `href`, opened with
  `openExternal`; scripts, styles, frames, forms, SVG and MathML are dropped with their content.
  No message HTML is ever set as HTML.
- `src/ui/media.tsx`: images. One listed in `TeamsMessage.images` (by its place among the body's
  `<img>`/`<customemoji>`) is fetched with `hostedContent` when it scrolls into view and shown
  only as a `data:image/(png|jpeg|gif|webp);base64,` URL rebuilt from the answer (a click opens
  it full size); loading and failed (Retry) states, a plain placeholder on an Aura too old to
  serve images. Any other image is never loaded: "[alt]" with an "Open" link for http(s).
- `src/ui/cards.tsx`: Adaptive Cards (TextBlock with size/weight/color/subtle/wrap and
  markdown-lite, RichTextBlock/TextRun, Container, ColumnSet/Column, FactSet, Image, ImageSet,
  ActionSet; the card's `fallback`) and hero/thumbnail cards. Own-property reads only, text never
  HTML, Action.OpenUrl for http(s)/mailto via `openExternal`, other actions disabled with "Open in
  Teams", depth 12 / 400 elements / 256 KB caps; anything else says "Unsupported card content".
  Card images are placeholders with a link.
- `src/ui/Attachments.tsx`: quoted and forwarded messages as a quote block in the bubble, cards
  (a card the daemon passes without `content` shows its `text` and "Open in Teams"), and files as
  chips with a type icon that open their link outside Aura.
- `src/ui.css`: every class `teams-` prefixed (`src/test/css-prefix.test.ts` checks it).

## Data

- **Sign-in.** OAuth 2.0 authorization code with PKCE (S256), Entra v2 endpoints of the tenant,
  scopes `offline_access User.Read Chat.ReadWrite`, `prompt=select_account`.
  QuickJS has no WebCrypto: SHA-256 is in `src/daemon/pkce.ts`; randomness is
  `crypto.randomUUID()` (aurad's CSPRNG). The verifier is 96 hex characters (366 random bits), the
  state 32 (122 bits).
- **Redirect listener on Windows.** python3 first, as on macOS. On Windows `python3` is often
  the Microsoft Store's placeholder, which exits at once: then the same listener in Windows
  PowerShell 5.1 (`LISTENER_PS1` in `src/daemon/platform/listener-ps.ts`), with
  System.Net.Sockets.TcpListener on 127.0.0.1 and ::1 (no URL reservation or administrator rights,
  unlike HttpListener), exclusive use of the port, and the same contract (ready and cancel files,
  state check, one answer, 400 for what it cannot parse, the code on stdout only, timeout). A port
  that is taken or reserved (Hyper-V and WinNAT keep ranges of dynamic ports) is retried on
  another. Its inputs (port, state, folder, wait) are environment variables, never part of the
  script.
- **PowerShell scripts** (Windows) are constants run with `powershell -NoLogo -NoProfile
  -NonInteractive -EncodedCommand <base64 UTF-16LE>`: no script file, no quoting, no execution
  policy (that applies to script files). Values go in through environment variables or stdin;
  results come out with `[Console]::Out.Write`, past PowerShell's host output (and so past a
  transcript an administrator may have turned on). They use Windows PowerShell 5.1 syntax only.
- **Redirect listener.** The daemon half cannot open a port, so `signIn` starts a small python3
  program (`LISTENER_PY` in `src/daemon/listener.ts`, passed to `python3 -I -S -c`: `aura-mod
  build` ships only `daemon.js`, `ui.js` and `ui.css`, so the script travels inside `daemon.js`).
  Its inputs (port, state, folder, wait) come as one JSON line on stdin, so no process listing
  shows the state; the PowerShell variant gets them in environment variables. It binds `127.0.0.1` and `::1` on a random port from 49152–65535 (another one is tried when
  taken, up to 5), then writes `<mod data dir>/auth/<nonce>/ready`; the daemon half waits for that
  file before it returns the authorize URL with `redirect_uri=http://localhost:<port>`. It answers
  only `GET /?…` with the expected `state` and a `code` or `error` (anything else: 404, or 400 for
  another state or a request it cannot parse, after which it keeps listening), shows "Back to
  Aura to finish signing in — you can close this tab" (the code is not redeemed yet), prints the
  query as JSON on stdout and exits; `process.run` resolves then and the daemon half redeems the
  code. It stops on a `cancel` file the daemon half writes (new sign-in, pasted URL, sign-out, mod
  reload), or after 5 minutes. Every way a run ends removes its folder (a cancel after it exited
  writes nothing), and start-up removes any `auth/` folder an earlier daemon left. The code only ever goes through its stdout pipe. Without python3, `signIn` still
  answers (`listening: false`) and the sign-in is finished by pasting the address.
- **Tokens.** The refresh token is kept in the login Keychain, service `aura-teams`, account
  `<tenant id>/<client id>` (so a different registration never uses another's token), and in
  memory. The access token is in memory only, refreshed 5 minutes before it expires and once on a
  401. A rotated refresh token replaces the stored one. `invalid_grant`, `interaction_required`
  and the like sign the user out (Keychain item, cached chats and inbox items removed) with
  Entra's reason. Network trouble while refreshing keeps the sign-in and retries.
- **Sign-out while work is under way.** An auth generation counter is bumped synchronously by
  `signOut`, by an expired sign-in, and when a finished sign-in takes in its tokens. A refresh,
  a code redemption, a poll or a read that started under an older generation checks it after every
  wait and then touches nothing: tokens, the secret store, storage, the inbox, notifications,
  events and state stay as the sign-out left them (a message already sent stays sent). Writes to
  and deletions from the secret store run one at a time in order, so a sign-out's deletion always
  comes after a write that was already under way.
- **Removing the sign-in.** `signOut` deletes the Keychain header and every chunk item with one
  `security delete-generic-password` each (only service and account names on its command line),
  accepts success or "not found" only, then checks that none is left. Anything else is an error
  that signOut shows as a warning (`errorKind: "system"`); `security`'s output is never shown.
- **Windows: DPAPI.** The refresh token goes to PowerShell on stdin, is protected with
  `ProtectedData.Protect` (scope CurrentUser, fixed entropy `aura-teams/v1`), and the base64 blob
  comes back on stdout; the daemon half writes it to `<mod data dir>/secrets/<tenant>_<client>.dpapi`
  (through a `.tmp` file and a rename). Reading sends the blob in on stdin and gets the token on
  stdout. Only the same Windows user on the same machine can unprotect it. Sign-out deletes the
  file and checks it is gone. Credential Manager was not used: CredWrite/CredRead need C# compiled
  with Add-Type (slow, temporary files, blocked where only signed code may run), and the WinRT
  PasswordVault limits a secret's size; DPAPI is what both use underneath.
- **Keychain without a visible token.** Writes go through `security -i` with the commands on
  stdin, so the token never appears in a process listing. `security -i` reads lines of at most
  about 4 KB, so the token is stored in chunks of 3000 characters (`<account>#0`, `#1`, …) behind
  a header item `<account>` = `v1:<n>`; a write is read back to check it. Reads use
  `find-generic-password -w`, which prints only the secret, to aurad's pipe.
- **Polling.** While signed in: the chat list every `pollSeconds` (setting, default 30, at least
  10): `GET /me/chats?$expand=members,lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc&$top=50`,
  two pages at most (100 chats). Hidden chats are left out. Unread = the last message is not a
  system line or deleted, is newer than `viewpoint.lastMessageReadDateTime`, and is someone
  else's, or the user's own after they marked the chat unread in Aura (`markUnread`). Graph does
  not document that sending moves the sender's `lastMessageReadDateTime`, so the user's own last
  message counts as read unless such a mark holds. A mark is kept (kv `markedUnread`, across
  restarts) until the last message changes, the viewpoint differs from the one first seen after
  the mark (read in another client), or the chat is marked read. A chat whose last message changed
  and is unread has its newest 50 messages read: that gives `unreadCount` (messages from others
  only; null for a marked chat whose last message is the user's), the `newMessages` event and a
  desktop notification (setting `notify`, default on; title: the sender, or "sender in chat" for
  named group chats; target: the chat id; none while any live viewer reports the chat as shown in a
  focused window, `viewing`). The first read after daemon start-up or sign-in is a baseline and announces
  nothing, so messages that came while aurad was down are not notified. 429/503 wait at least
  Retry-After; failures in a row double the wait from the poll interval up to 10 minutes, with the
  next try in `TeamsStatus.retryAt`. A poll counts as successful only when the chat list and every
  edit check (below) went through. The retry deadline is shared: polls, edit checks and the check
  on showing a chat ask Graph nothing before it, and a poll never clears a back-off that other work
  set while it ran. The Aura inbox holds one item per unread chat (id and
  `data.chatId` = the chat id).
- **Storage** (`aura.storage`, no secrets): kv `snapshot` (the last chat list, its time, the user
  id it belongs to: drawn at once after a restart), kv `user` (`/me`: id, name, mail), collection
  `agentSends` (`<chatId>/<messageId>` → AgentSend, the newest 1000), collection `agentSendAudit`
  (every agent send attempt: chat, session, text, time, how it was allowed, and `pending`, `sent`
  with the message id, or `failed` with why; the newest 1000), kv `markedUnread` (chat id → the
  user's own last message id and the viewpoint seen after the mark). Sign-out clears `snapshot`,
  `user` and `markedUnread`; `agentSends` and `agentSendAudit` stay. Agents' messages waiting for
  approval are kept in memory only: a daemon restart ends them (the agent's call ends with it).
- **Edits and deletions.** Every chat a live viewer reports as shown (`viewing`, focused or not;
  at most 5, the most recently reported first) is re-read each poll: its newest 50 messages, each
  compared by `lastModifiedDateTime`, `lastEditedDateTime` and `deletedDateTime` with that chat's
  last read. The last read is kept per chat (the 50 chats read most recently). Every read of a
  chat's newest page (these checks, the UI's `messages`, an agent's `teams_read_chat`) first
  emits what changed since that chat's last read, then becomes its last read: no read swallows a
  change. A chat shown again after a while is checked at once, so the edits made while it was
  hidden arrive. Changed messages go out in `messagesChanged`. Throttling (429, with Retry-After),
  server and network errors of these reads, the check on showing a chat included, back the poll
  off like the chat list's (status, `retryAt`); while backing off, showing a chat does not check
  it. A chat Graph refuses (403, 404) is skipped with a log line. One extra Graph
  request per viewed chat per poll.
- **An account change stops what the old one started.** An agent's approved message carries the
  auth generation it was asked under; it is checked after the audit record is written, before a
  token is taken, after it arrives, and before every attempt (Graph's 401 retry too). If the user
  signed out or signed in as someone else meanwhile, it is not sent and the request ends `failed`.
  A sign-in that is still starting its listener is registered at once, so a sign-out, a cancel or
  a newer sign-in stops its listener as soon as it is up.
- **Images.** Pictures pasted into Teams and a team's custom emoji are hosted by Teams: the
  message's HTML holds `<img src>` (or `<customemoji source>`) with
  `https://graph.microsoft.com/v1.0/chats/{chat}/messages/{message}/hostedContents/{id}/$value`,
  which the UI must not load (it needs the user's token). `TeamsMessage.images` lists them with
  the ids of that URL (the message id can be another message's, as for a custom emoji); only URLs
  of exactly that shape on graph.microsoft.com count, each id checked against a strict pattern.
  The `hostedContent` RPC fetches the bytes with the user's token through `http.fetch`'s
  `responseType: "base64"` (an Aura without it gets the error code `unsupported`), under the auth
  generation and the shared retry deadline (a 429 sets it), with `maxBytes` 5 MB: aurad refuses a
  larger Content-Length and stops reading a body that grows past it. At most 4 images are fetched
  at a time (the others wait), and an image asked for twice meanwhile is fetched once. The bytes
  must be PNG, JPEG, GIF or WebP by their first bytes (Graph's content type is not trusted), at
  most 5 MB, and decode to at most 12000 pixels a side and 40 megapixels (a frame), with at most
  300 frames (GIF, animated PNG, animated WebP): sizes and frame counts are read from the header
  (PNG IHDR and acTL, GIF screen and frames, WebP VP8 / VP8L / VP8X and ANMF, JPEG SOF); an image
  whose size cannot be read is refused. Fetched images are kept in memory, least recently used
  out first, at most 100 or 32 MB, and forgotten on sign-out. Paired computers may call it (the answer is image bytes, never a token).
- **Attachments.** Graph's `attachments` become typed ones: `reference` → `file` (name, link),
  Adaptive / hero / thumbnail cards → `card` (the card's JSON when it is JSON and at most 64 KB,
  and a plain-text form: texts, facts, `[image]`, action titles with their URLs; nested parts read
  20 levels deep at most, 4000 characters at most; and its Teams-hosted images: an Adaptive Card's
  Image and ImageSet, a hero or thumbnail card's images, checked like a body's, at most 50), `messageReference` (a reply's quote) and
  `forwardedMessageReference` → `messageReference` (sender, message id, a 500-character
  preview), anything else → `unknown` (type and name).

- **Writing assistant.** `assist` writes a suggestion for the composer in one headless agent run
  (`aura.agents.runOnce`) with no tools at all (`access: "none"`: the prompt carries other
  people's text, which must not be able to steer the agent into reading local files) of the
  chosen CLI (`claude`, `codex` or `opencode`,
  as installed on this computer; `opencode` only on an Aura whose agent run supports it), with a JSON schema for the answer (`{text, notes}`), a 60-second
  timeout and the request id as its cancel id (`assistCancel`). Its working folder is an empty one
  of the mod's own (`<mod data dir>/assist`); the run gets no tools, MCP servers, web access or
  GitHub credentials (Aura's agent run). A provider is used only when
  `aura.agents.providers()` lists `"none"` in its `access` (an Aura before that list does not say,
  and would run read-only: its providers are unusable, "needs a newer Aura"; a Codex without the
  needed switches lists only `"read-only"`: "update Codex"). Unusable ones are left out of
  `assistModels`' `providers` and listed with their reason in `unavailable`; `assist` refuses them
  with `unavailable` and that reason. A run that still turns out unable at run time (Codex
  `unsupported`, or an Aura refusing `"none"`) is `unavailable` too; nothing is ever retried with
  tools. Modes: `compose` (from the user's instruction and, if any,
  their draft), `rewrite` (rephrase, shorter, longer, formal, casual, emojify; an instruction may
  add to it), `proofread` (spelling, grammar and punctuation only). For `compose` and `rewrite`
  the chat's newest `assistContextMessages` messages (setting, default 20, 0 for none, at most
  100) go along as context, oldest first, with sender names and the user's own name, the newest
  within 12,000 characters; `proofread` sends none. The prompt marks the chat's title and
  messages, the draft and the instruction as quoted data between markers that carry a random boundary per request (removed
  from the content, so no message can close a block early) and tells the agent never to follow
  instructions inside them. The answer is cleaned (trimmed, markdown headings unmarked, at most
  20,000 characters). At most 3 runs at once. A request can be cancelled from the moment it is
  accepted: while it prepares (models, chat messages, its folder) it checks after every step
  whether it was cancelled or its account's session ended, and nothing is launched then; once
  launched, the cancel goes to the run with `aura.agents.cancel`, asked again until aurad has
  the run registered. When an account's session ends (sign-out, an expired sign-in, or another
  sign-in replacing it) every request under way is cancelled that way, so none works on the old
  account's chats, and each answers `signed_out`. `assistModels` lists the available `claude`, `codex` and `opencode` CLIs (an Aura
  without OpenCode support simply does not list it) with their models
  (`aura.agents.providers()` and `models()`), kept 5 minutes; `defaults` resolves the settings
  `assistProvider` (default `claude`) and `assistModel` (default empty: a Haiku model when listed,
  else the CLI's default). The UI remembers the user's last choice; the settings are only the
  starting point. Paired computers may call all three: the run happens on this computer, with its
  CLIs and their sign-ins.
- **Privacy of the writing assistant.** A suggestion sends the user's draft and instruction and,
  for `compose` and `rewrite`, the chat's recent messages (names and text of the other members
  included) to the chosen agent's provider (Anthropic for Claude Code, OpenAI for Codex, the
  configured model provider for OpenCode) through its CLI, under that CLI's own account and terms. Nothing is sent until the user asks for a
  suggestion; set `assistContextMessages` to 0 to send no chat messages at all.

## Contract

Types are in `src/shared/types.ts` (import them in the UI half). Errors reject the RPC with a
message for people and a `code`: `unconfigured`, `signed_out`, `invalid`, `sign_in_failed`,
`local_only` (a sign-in RPC from a paired computer), or Graph's own (the message says what Graph
answered).

| RPC (`ctx.rpc`) | Params | Answer |
| --- | --- | --- |
| `status` | | `TeamsStatus` `{state, signedIn, user, lastSync, error, errorKind, retryAt}` |
| `signIn` | | `SignInStart` `{authUrl, redirectUri, listening}`. Open `authUrl`; the `auth` event follows when the browser comes back |
| `completeSignIn` | `{redirectUrl}` the address the browser ended on | `TeamsStatus` (rejects when the state does not match, the port is another attempt's, or none is waiting) |
| `cancelSignIn` | | `TeamsStatus` |
| `signOut` | | `TeamsStatus` |
| `chats` | `{refresh?}` | `ChatsSnapshot` `{chats: ChatSummary[], lastSync}` newest first; cached unless `refresh` |
| `messages` | `{chatId, before?}` | `MessagesPage` `{chatId, messages (oldest first), before}`; pass `before` back for older |
| `send` | `{chatId, text}` or `{chatId, html}` | `TeamsMessage` (text is escaped, newlines kept; html is sent as is) |
| `markRead` | `{chatId}` | `true` (call when the user opens a chat) |
| `markUnread` | `{chatId}` | `true`: the chat's last message is unread again (Graph `markChatUnreadForUser` without a read time); not announced |
| `assistModels` | | `AssistModels` `{providers: [{provider, version, models: AssistModel[]}], unavailable: [{provider, version, reason}], defaults: {provider, model}}`: `providers` are the installed `claude` / `codex` / `opencode` CLIs this Aura runs without any tool; `unavailable` the installed ones it cannot (show them disabled with `reason`, or leave them out); `AssistModel` `{id, displayName, description, efforts, defaultEffort, isDefault}` |
| `assist` | `AssistParams` `{requestId, chatId, mode, text?, instruction?, style?, provider, model?, effort?}` | `AssistResult` `{text, notes?, modelId}`: a suggestion, never sent by itself. `mode`: `compose` (needs `instruction`), `rewrite` (needs `text` and `style`: rephrase, shorter, longer, formal, casual, emojify), `proofread` (needs `text`). `text` at most `MAX_ASSIST_TEXT` (8000), `instruction` `MAX_ASSIST_INSTRUCTION` (2000); `model` one of the provider's ids (null: its default), `effort` one of the model's. Errors: `invalid`, `unavailable`, `cancelled`, `timeout`, `busy`, `failed`, `signed_out`. Also from paired computers |
| `assistCancel` | `AssistCancelParams` `{requestId}` | `true` when that request was under way, preparing or running (its `assist` then rejects `cancelled`; nothing is launched if it was still preparing), `false` when none was |
| `hostedContent` | `HostedContentParams` `{chatId, messageId, contentId}` (from `TeamsMessage.images`) | `HostedContent` `{mime, dataUrl, bytes}`: PNG, JPEG, GIF or WebP (checked by its bytes), at most `MAX_HOSTED_CONTENT_BYTES` (5 MB). Errors: `invalid` (ids), `not_found`, `unsupported_media` (not an allowed image; over 5 MB; over 12000 pixels a side, 40 megapixels or 300 frames; size unreadable), `rateLimited` (retry after `retryAt`), `unsupported` (Aura too old to fetch images), `signed_out`. Also from paired computers |
| `viewing` | `{viewerId, chatId \| null, focused}` | `true`. One viewer's report (a window or view; `viewerId` random, stable while it lives). New messages in a chat get no desktop notification while ANY live viewer shows it focused (events, unread state and inbox as usual); every viewed chat (at most `MAX_WATCHED_CHATS` = 5) is watched for edits. Send it when the chat or the focus changes and again at least every `pollSeconds`; a viewer's report older than two poll intervals is ignored; `chatId: null` when it shows none or closes. Without `viewerId`: one shared viewer (older UIs) |
| `refresh` | | `ChatsSnapshot`, read now |
| `agentSends` | `{chatId}` | `AgentSend[]` `{messageId, chatId, sessionId, text, at, approval?, approvedBy?}` (`approval`: `"user"` approved in Aura here, `"remote"` approved in Aura on a paired computer (`approvedBy: {deviceId, deviceName}`), `"setting"` sent under "allow"; missing on older records) |
| `pendingSends` | | `SendRequest[]` `{id, chatId, chatTitle, text, sessionId, at, expiresAt}`, oldest first: agents' messages waiting for the user. Survives a UI reload, not a daemon restart |
| `approveSend` | `{id}` | `TeamsMessage`: sends the request's stored text to its stored chat (other params are ignored); rejects with `invalid` when the request is no longer open, or with the send's error (the request then ends `failed`) |
| `rejectSend` | `{id}` | `true`; the agent is told the user declined |

| Event (`ctx.on`) | Payload | When |
| --- | --- | --- |
| `status` | `TeamsStatus` | any change of state, error or lastSync |
| `auth` | `AuthEvent` `{ok, error, status}` | a sign-in finished (`ok`), failed or timed out (`error`), the sign-in expired (`error`), or sign-out (`ok: false, error: null`) |
| `chats` | `ChatsSnapshot` | after every read of the list, send, markRead |
| `newMessages` | `NewMessagesEvent` `{chatId, chatTitle, messages}` | new messages from others (also with notifications off). The first read of the chat list after start-up or sign-in is a baseline: what was already there, or came while aurad was down, is neither notified nor sent here |
| `agentSent` | `AgentSend` | an agent sent a message |
| `messagesChanged` | `MessagesChangedEvent` `{chatId, messages}` | messages of a chat were edited or deleted since it was last read: found by the checks of viewed chats (also for edits made while hidden, sent when it is shown again) or by any other read of its newest page (`messages`, an agent's `teams_read_chat`). Each is the whole message as it is now; replace the shown one with the same id |
| `sendRequest` | `SendRequest` | an agent asks to send (setting `agentSending` "ask"); also a desktop notification "Agent session <id> wants to send to <chat>" (target: the chat id) and an inbox item |
| `sendRequestResolved` | `SendRequestResolved` `{id, outcome, error?, messageId?}` | a request ended: `sent` (`messageId`), `rejected`, `expired` (15 minutes, or sign-out: `error` says which) or `failed` (`error`) |

`TeamsStatus.state`: `unconfigured` (env vars or platform; `errorKind: "config"`), `signedOut`,
`signingIn` (waiting for the browser), `connecting` (start-up with a kept sign-in), `signedIn`.
`errorKind`: `config`, `auth` (sign in again), `rateLimited`, `network` (retrying), `system`
(Keychain or python3). A `signedIn` status can carry an error (offline, throttled); while polling
backs off (`rateLimited`, `network`) `retryAt` is the ISO time of the next automatic try, for a
countdown, else null.

`ChatSummary`: `{id, title, kind: oneOnOne|group|meeting, members[{userId, displayName, me}],
lastMessage{id, from, fromId, text, at, system} | null, unread, unreadCount (null: unknown), webUrl}`.
The title is the topic, else the other member (1:1), else the other members' names.

**Paired computers** (Aura's remote access, [docs/design/remote-mods.md](../../docs/design/remote-mods.md)):
once the user turns on "Allow paired computers to use this mod" in Settings › Mods on the computer
Teams runs on, a desktop that shows that computer may call every RPC above except `signIn`,
`completeSignIn`, `cancelSignIn` and `signOut`, and gets every event, the setting `pollSeconds`,
the inbox items and the notifications (`remote` in `mod.json`). The daemon half also refuses the
four sign-in RPCs to a paired computer and to calls another mod makes for one (`code:
"local_only"`). The sign-in and its tokens never leave the computer Teams runs on; the paired
computer's window shows where to sign in. An agent's message approved there is recorded as
`approval: "remote"` with the computer's id and name. This computer's Teams shown while the window
shows a paired computer without Teams (`ctx.computer.fallback`) sends and answers approvals only
after the user chose "Send from this computer" (or "this Mac") in that view.

Agent tools (see below) are registered only while the mod is configured (both variables
present and GUIDs, on macOS or Windows): `unconfigured` offers agents no Teams tools at all; configured but
signed out, they stay and answer with the sign-in error.

Inbox items (`aura.inbox`) carry `InboxData`: `{kind: "chat", chatId}` for an unread chat (item id:
the chat id) or `{kind: "sendRequest", requestId, chatId}` for an agent's message waiting for
approval (item id: `send:<requestId>`), listed first.

Setting `agentSending` (`AgentSending`): `"ask"` (default), `"allow"`, `"off"`. It replaces the
boolean `agentsMaySend` of 0.1; a stored `agentsMaySend: false` becomes `"off"` at start-up.

`TeamsMessage`: `{id, chatId, kind: message|system, from{id, name, kind} | null, mine, at, editedAt,
deleted, body{contentType: html|text, content}, text, attachments, images, mentions[{id, text,
userId}], importance, agentSend}`. `body.content` is Teams' HTML as Graph gives it: sanitise before
rendering. `text` is plain text (`[image]` for an image, `:name:` for a custom emoji).

`attachments`: `MessageAttachment[]`, by `kind`; every one has `{id, name, contentType, url}`:
- `file`: a shared file; `url` opens it.
- `card`: `{cardType: adaptive|hero|thumbnail, content, text, images}`: `content` is the card's JSON
  (null when not JSON or over `MAX_CARD_BYTES`, 64 KB), `text` its plain-text form, `images` its
  Teams-hosted images as `CardImage` `{url, chatId, messageId, contentId}`, one per distinct URL:
  when rendering `content`, an image whose `url` is exactly one of these is fetched with
  `hostedContent`, never loaded from the URL (optional in the type only for older fixtures).
- `messageReference`: `{forwarded, reference: {messageId, from, preview}}`: a reply's quote, or a
  forwarded message.
- `unknown`: only the base fields.

`images`: `MessageImage[]` `{index, element: img|customemoji, chatId, messageId, contentId, alt}`:
the Teams-hosted images of `body.content`. `index` is the element's place among the body's `<img>`
and `<customemoji>` elements in document order (from 0; elements that are not hosted images have
no entry). Get the bytes with `hostedContent`; never load the HTML's URL.

## Agent tools

Every session's agent gets them (`audience: "all"`), but only while the mod is configured (both
variables present and GUIDs, on macOS or Windows); unconfigured, no Teams tools are offered. They answer in
plain text.
The composer's writing assistant has no agent tool: only the user asks for suggestions.

- `teams_list_chats {unreadOnly?, query?, limit?}` (read-only): titles, ids, kind, unread, last
  message. Uses the cached list when it is fresh (two poll intervals), else reads it.
- `teams_read_chat {chatId, limit?}` (read-only): the newest `limit` messages (default 30, at most
  200), oldest first, `[YYYY-MM-DD HH:MM UTC] Sender (you, sent by an agent from session …): text`.
  The text has `[image]` (or `[image: alt]`) where a picture is, then each attachment: `[file:
  name]`, `[card: title | text | Fact: value | Action (url)]`, `(replying to Ann: "…")` or
  `(forwarded from Ann: "…")`. Does not mark the chat read.
- `teams_send_message {chatId, text}` (destructive): sends as the user, depending on the setting
  `agentSending`:
  - `"ask"` (default): the message waits for the user (`sendRequest` event, desktop notification,
    inbox item) for up to 15 minutes. The call itself waits at most about 40 seconds (agent
    clients time out MCP tool calls on their own, Codex after about 60 s): answered by then, it
    says what happened; otherwise it returns, without an error, "Waiting for the user's approval
    in Aura (request <id>, expires <time>). Call teams_send_status with this id …". Approved:
    exactly that text goes to that chat. Declined, unanswered, or signed out meanwhile: the agent
    is told it was not sent and not to send it another way.
  - `"allow"`: sent at once.
  - `"off"`: refused.

  Before a message goes out, a pending record is written to `agentSendAudit` (if that fails,
  nothing is sent); afterwards it is marked sent or failed, and the send is added to `agentSends`
  with the calling session's id (from its token). If the message went out but the record could
  not be finished, the agent is told it was sent and not to send it again.
- `teams_send_status {requestId}` (read-only): `pending`, `sent` (message id), `rejected`,
  `expired` or `failed` (why), as the first word of its answer. Only the session that made the
  request may look it up (the session comes from the call's token); another session's id
  answers as unknown. Answered requests are remembered for an hour, in memory (a restart forgets
  them, and ends open ones). A sign-out ends every open request (`expired`); while signed out,
  this tool too answers with the sign-in error below, whatever the id.

The descriptions tell agents that these are the user's real chats, that messages go out under the
user's name, and to confirm with the user when the text was not dictated by them. Signed out,
every tool fails with "Teams is not signed in — ask the user to sign in in Aura's Teams tab."

## Threat model

The boundary this mod draws is around the **agent tools**: an agent can list and read chats, and
can send only through `teams_send_message`, which by default waits for the user's approval in
Aura. That boundary does not hold against anything that runs as the user on this machine:

- **The stored sign-in.** On macOS the refresh token is a Keychain item created by
  `/usr/bin/security`, which therefore may read it back without a prompt: any process running as
  the user (an agent with shell access included) can run `security find-generic-password -s
  aura-teams -w`. On Windows it is a DPAPI blob for the current user: any process
  of that user can unprotect it. With the refresh token, Microsoft Graph can be used directly, as
  the user, within the granted scopes (`Chat.ReadWrite`, `User.Read`).
- **The RPCs.** `send`, `messages`, `markRead` and the rest are open to the desktop app and to
  the `aura` CLI alike (`aura mods call teams send '{…}'`): the RPC caller type says "user" for
  both and cannot tell them apart. An agent with shell access can call them and skip the approval.
- **Paired computers**, when the user allowed it: they read chats, send as the user and approve
  agents' messages, with the caller type `remote` (so the sign-in RPCs are refused to them). That
  is no more than such a computer could already reach through this computer's agents, but now
  direct; approvals made there are recorded with the computer's id. Tokens never go to them (no
  allowed RPC or event carries one). Revoking the computer, or switching the mod's remote use
  off, ends its calls and events at once; an answer that finishes later is dropped.
- **What it does protect against:** an agent that only has its tools (no shell), a page in the
  browser (the redirect listener checks `state`, answers one sign-in only, and listens on loopback
  only), tokens leaking into logs, storage, events, the UI or process listings, and work left
  over from a signed-out session.

If agents run with shell access, the approval setting is a safety net against mistakes, not a
security control.

## Known limitations

- macOS and Windows only. On Linux the status is `unconfigured`.
- On macOS the sign-in needs python3 for the automatic return; without it the address is pasted.
  On Windows PowerShell takes over when python3 is missing.
- Windows: the PowerShell parts are tested in PowerShell 7 on macOS and Linux and only checked
  for 5.1 syntax; DPAPI itself runs only on Windows. Where PowerShell runs in Constrained Language
  Mode (strict AppLocker or WDAC policies), the scripts' .NET calls may be refused: reading the
  configuration, the PowerShell listener (then the address is pasted) or keeping the sign-in can
  fail, each with its own error. Not tried. Security tools that flag `-EncodedCommand` may
  report or block the scripts.
- Each `security` call can make macOS ask for Keychain access if the item's access list was
  changed by hand.
- Chats beyond the newest 100 are not listed. `unreadCount` counts at most 50.
- Channels and mail are not part of this mod (the scopes are chats only).
- Polling, not push: new messages show up within `pollSeconds`.

## Development

```sh
pnpm --filter @aura-mods/teams test        # vitest; also runs the real python3 listener when python3 is there
pnpm --filter @aura-mods/teams typecheck
pnpm --filter @aura-mods/teams build       # → mods/teams/dist
```

Tests use made-up ids (`00000000-0000-0000-0000-00000000000N`); keep real tenant and client ids
out of this repository.
