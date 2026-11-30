# Remote mods — design

Status: implemented on `feat/remote-mods` (backend: aura-mods, aura-rpc,
aurad, aura-cli, aura-remote-client, mods/teams; desktop: apps/desktop). Builds on [remote.md](remote.md) (protocol,
threat model, desktop client) and [../mods/SPEC.md](../mods/SPEC.md).

## 1. What it is

A desktop window that shows a paired remote computer (remote.md §11) can use
that computer's mods: their sidebar sections, views, status-bar items,
commands, inbox items and notifications, with the mod's daemon half, its
sign-ins and its data staying on the computer where it runs (the **host**).
The window that uses it is the **client**. First consumer: `mods/teams`, which
can sign in only on a company-managed Mac; a personal Windows PC that shows
the Mac reads and sends chats and approves agents' sends through it.

A mod is usable remotely only when **both**:

1. the **mod opts in**: its `mod.json` has a `remote` section naming exactly
   which RPCs and events paired computers may use (absent: never remote), and
2. the **user allows it on the host**: Settings › Mods › *the mod* ›
   "Allow paired computers to use this mod". Off by default, for bundled mods
   too. Only the host's own window can turn it on.

Desktop clients only. Nothing stops the Android app from calling the new
methods later; it does not today. Out of scope: remote mods' agent tools
(they are the host's agents' tools already), mod settings from a remote,
installing or approving mods from a remote (all stay "Always this computer").

## 2. Manifest: `remote`

```jsonc
"remote": {
  "rpc":    ["status", "chats", "messages", "send"],  // aura.rpc.handle names
  "events": ["status", "chats", "newMessages"],       // aura.emit names
  "settings": ["pollSeconds"],  // setting keys they may read (default none)
  "inbox":  true,   // its aura.inbox items go to paired computers (default false)
  "notify": true    // its aura.notify notifications go to them (default false)
}
```

- `Manifest.remote: Option<RemoteSpec>` in `crates/aura-mods/src/manifest.rs`;
  `RemoteSpec { rpc, events, settings: Vec<String>, inbox: bool, notify: bool }`.
- `validate`: each name `[A-Za-z0-9_]{1,64}`, no duplicates, at most 64 per
  list; no wildcards; every `settings` key is one of the manifest's settings. A mod without a `ui` entry may still opt in (RPC only),
  but the desktop shows nothing for it.
- `apiVersion` stays 1: the field is additive; an older Aura ignores it
  (`Manifest` does not deny unknown fields) and so never offers the mod.

## 3. The host's switch, and updates

Stored in `mods.state.v1` (`SavedState` in `crates/aura-mods/src/host.rs`):

```rust
#[serde(default)]
remote: BTreeMap<String, RemoteGrant>,   // mod id → what the user allowed
struct RemoteGrant { spec: RemoteSpec, dir: String /* identity(&e.dir) */ }
```
plus, in memory, a **grant generation** per mod: bumped by every
`mods.remote_set` for it (on, off, a new spec). §4 uses it to drop late replies.

- **On** = a grant exists, holding the `remote` section the user saw and the
  folder identity (like `approved_dirs`: another folder claiming the id does
  not inherit it).
- **Effective allowlist** = manifest `remote` ∩ `grant.spec` (per list; the
  booleans ANDed). An update that **shrinks** the list takes effect at once.
  One that **grows** it does not get the new names: the mod keeps working
  remotely with the old intersection, and `mods.list` says
  `remoteNeedsReview: true`; Settings › Mods shows "Teams 0.3.0 also wants
  paired computers to use: `pin`, `pinned` — Allow". Allowing replaces
  `grant.spec`. The manifest dropping `remote` entirely ends remote use (the
  grant is kept, so re-adding the same list needs no new click).
- The gate also requires the mod `Running` and, for a non-bundled mod,
  `approved` (unchanged rules).
- New loopback method `mods.remote_set {id, enabled, spec?, revision?}` → the
  mod's `ModInfo`. Enabling (also to accept a grown list) needs the window
  secret (`needs_window`, as `mods.approve`), the `spec` the user was shown
  (within the manifest's section) and the `remoteRevision` it was shown for;
  if the mod changed since (another folder, version or `remote` section),
  it is refused with `code: "stale"` and the window shows it again. Disabling is
  allowed for the user token too (`aura mods remote off <id>`), so the CLI
  can always close it. Session tokens: refused (they reach only `mods.tools.*`).
  Remote devices: refused (all `mods.*` but §4's three).
- `mods.list` gains per mod: `remote` (manifest spec or null), `remoteEnabled`,
  `remoteGranted` (effective spec), `remoteNeedsReview`, `remoteRevision`
  (hex SHA-256 of the folder identity, version and `remote` section: what a
  consent is for), and `uiSha256` (hex SHA-256 of `ui.js` bytes ‖ `0x00` ‖
  `ui.css` bytes) for §6.
- Settings › Mods (`apps/desktop/src/mods/ModsSettings.tsx`): the switch with
  the exact lists ("Paired computers may call: … and receive: …"), a hint when
  remote access is off, and the review row above. Every change broadcasts
  `mods.remote_changed {}`.

## 4. Protocol (remote listener)

All refusals are -32003 (connection stays) with `data.code` (as `busy` for
git reads and as mods' own error codes, so the UI half sees `err.code`).

| method | params | result |
|---|---|---|
| `mods.remote_list` | `{}` | `RemoteModInfo[]` — only mods passing the gate |
| `mods.remote_ui` | `{id}` | `{id, version, rev, js, css, uiSha256}` — as `mods.ui_source`; `not_offered` otherwise |
| `mods.remote_inbox` | `{}` | `{modId, items: InboxItem[]}[]` — mods with `inbox` granted |
| `mod.<id>.<name>` | the mod's | the mod's — `name` in the effective `rpc` list |

```ts
type RemoteModInfo = {
  id: string; name: string; version: string; description?: string;
  source: "bundled" | "user" | "dev"; hasUi: boolean; uiSha256: string | null;
  remote: { rpc: string[]; events: string[]; settings: string[]; inbox: boolean; notify: boolean }; // effective
  settings: Setting[]; settingValues: Record<string, Json>;  // only the effective `settings` keys; read-only
};
```

**Gate**, evaluated on every call and every notification (never cached per
connection, so a switch turned off or an update that shrinks the list applies
to the next message): device authenticated (as today) → mod known, `Running`,
approved → manifest has `remote` → grant exists for this folder → name in the
effective list.

| `data.code` | when |
|---|---|
| `not_offered` | unknown mod, no `remote` section, switch off, or not running/approved. One reason for all, so the device learns only "not available" |
| `not_allowed` | the mod is offered but this RPC is not in its effective list |
| `busy` (code -32000) | over the call limits below; `data.retryAfterSecs: 1` |
| `too_large` | params over 1 MB (-32602), or a result over 8 MB (-32000) |
| `revoked` | the reply was ready but the gate no longer holds (below) |

**Late replies.** A call records the mod's grant generation when it passes
the gate. Before its answer (result or error) is sent, aura-rpc checks again:
the device still paired, the gate still passing for that name, and the
generation unchanged. Otherwise the answer is dropped and replaced by
-32003 `revoked`, so a reply that finishes after the switch went off (even if
it went on again), the name left the list, or the device was revoked never
reaches the device. The mod's side effects stand (the call cannot be undone).

Mod errors pass through as today (`data.code`, `data.data`).

**Limits.** At most 8 `mod.*` calls in flight per connection and 32 over all
remote connections (semaphores as `REMOTE_GIT_READS`), plus 120 calls per
10 s per connection (token bucket); `mods.remote_ui` at most 1 in flight per
connection. Script and CSS caps are the existing `MAX_SCRIPT_BYTES` /
`MAX_STYLES_BYTES`. Mods' own `CALL_TIMEOUT` (15 min) applies.

**Notifications.** Today the notification bus (`AppState.notifications`)
reaches user connections only. Remote connections get it too, through a
filter that runs the gate per message and passes only:

- `mod.<id>.<event>` with `event` in the effective `events`;
- `mods.notify` (`{modId, title, body, target}`) when `notify` is granted;
- `mods.inbox.changed {modId}` when `inbox` is granted;
- `mods.settings.changed {modId, key, value}` for an offered mod and a `key`
  in its effective `settings`;
- `mods.remote_changed {}` (any switch, grant, reload, start/stop of an
  opted-in mod): the client re-reads `mods.remote_list`;
- `notifications.lagged`.

Everything else on the bus (`mods.changed`, `approval.request`,
`mods.tools.changed`, other mods' events) is dropped.

**Where the code goes.**

- `crates/aura-rpc/src/remote.rs`: `REMOTE_MOD_METHODS = ["mods.remote_list",
  "mods.remote_ui", "mods.remote_inbox"]` and the `mod.` prefix accepted by
  `authorize` for `Caller::Remote`; everything else stays refused.
- `crates/aura-rpc/src/server.rs`: `ExtCall` gains `remote: Option<RemoteCaller
  {device_id, device_name}>` (name from `DeviceRecord`); `remote_dispatch`
  applies size and rate limits and forwards to `ext`; `handle_socket` starts
  the notification task for authenticated remote connections with the filter.
  A new trait, injected through `RpcServer::start_full`:
  ```rust
  pub trait RemoteModGate: Send + Sync {
      /// The grant generation when `name` may be called now; Err: the refusal's `data.code`.
      fn admit(&self, mod_id: &str, name: &str) -> Result<u64, &'static str>;
      /// Still allowed, with the same generation, when the answer is ready.
      fn still_admits(&self, mod_id: &str, name: &str, generation: u64) -> bool;
      fn forwards(&self, notification: &Value) -> bool;
  }
  ```
  `aurad/src/main.rs` passes the `ModHost`. aura-rpc refuses before `ext`
  (no mod code runs for a refused call); `ModHost::handle_as` checks the gate
  again for `remote` calls (defence in depth) and answers the three
  `mods.remote_*` methods only for them.
- `crates/aura-mods/src/host.rs`: `RemoteSpec`/`RemoteGrant`, the gate,
  `mods.remote_set`, `mods.remote_*`, `uiSha256`, `mods.remote_changed`.

## 5. Caller

```ts
type RemoteOrigin = { deviceId: string; deviceName: string };
type Caller =
  | { kind: "user" } | { kind: "session"; sessionId: string }
  | { kind: "mod"; id: string; via?: RemoteOrigin } // via: a remote call led here
  | ({ kind: "remote" } & RemoteOrigin);             // a paired computer
```

Built in `handle_as` from `ExtCall.remote`. Mods that ignore `caller` treat a
remote like the user, which matches remote.md §2 ("a paired device is the
user for what the allowlist permits"); mods may refuse more for `remote`.

**Remote origin across `aura.mods.call`.** A remote must not reach mod B
through an offered mod A that calls B, and B must not mistake one party for
another. QuickJS has no async context, so an `aura.mods.call` cannot be tied
to the call it was made for. The host therefore keeps, per mod, every call
running in it with the party it acts for (a device's, also a `mods.call`
carrying `via`; or this computer's: the user's RPC, a session's tool) and
decides each `aura.mods.call` A makes by all of them (`RunningOrigin`):

- nothing of a paired device runs in A: A's own call, `{kind: "mod", id}`;
- only calls of one device D run in A: `{kind: "mod", id, via: D}`, set by
  the host, not by A's code. It passes **B's** gate (B offered, `name` in B's
  effective `rpc`, else `not_offered`/`not_allowed`), counts as D's inside B
  in turn, and B's answer (result or error) is replaced by `revoked` when
  B's grant generation changed while it ran;
- calls of several parties (two devices, or a device and this computer):
  refused with `code: "ambiguous_origin"`, fail closed, rather than guessed.

A's background work while one device's call runs is treated as that
device's (a refusal or a narrower gate, never a widening). Work A defers
past the call's end (a timer) is not tracked; that needs A itself to carry
it, and A is code the host's user approved.

## 6. Where the UI half comes from

**Decision: fetched from the host (`mods.remote_ui`), loaded only after the
client trusts that exact code.**

- *Client's own copy* was considered: no code crosses machines, but it fails
  for user/dev mods the client lacks, and with different Aura versions the UI
  talks a contract the host daemon may not speak (the Teams Contract changed
  within 0.x). The UI must match the daemon it calls.
- *Fetched* code runs in the client window with its full rights, including
  the client's own daemon (`localClient`) and Tauri. Remote access so far
  trusts one way (the host trusts the device); this adds the other way. So:
  - The channel is the pinned-certificate bridge to a computer the user paired
    (remote.md §11); the device token never enters the webview.
  - **Same code as shipped here: no prompt.** If `uiSha256` equals that of the
    client's own *bundled* mod with the same id (`mods.list` on the local
    daemon), nothing new runs: load it.
  - **Otherwise a client-side approval**, once per (computer, mod id,
    `uiSha256`): "Studio Mac offers Teams 0.2.0 (user mod). Its window code
    will run in this app with this app's full rights, on this computer too.
    Load it?" A changed hash (update, dev rebuild) asks again. Until approved
    the mod is listed as "waiting" under the computer in Settings › Mods and
    in a one-line note on the sidebar while that computer is shown.
  - The webview hashes the `js`/`css` it received (`crypto.subtle`) and loads
    only when that hash is the approved one, not the one the list claims.
  - Approvals are kept by the shell next to the remote in
    `<data dir>/desktop/remotes.json` (`modTrust: {[modId]: uiSha256}`), so
    removing or re-pairing the computer drops them. Shell commands
    `remote_mod_trust {remoteId, modId, sha256}` / `remote_mod_untrust`;
    `remotes_list` returns `modTrust`. Like every UI-half approval, this is a
    prompt for the user, not a boundary against code already in the window.
  - **Un-trusting** (or removing the computer) stops new loads and unloads
    the instance, but code that already ran may have left listeners or state
    in the window: only a window reload clears it. The Settings row says
    "Reload the window to finish removing it" and offers the reload.

## 7. The desktop: one instance per computer

The loader (`apps/desktop/src/mods/loader.ts`) becomes per computer:
`ModInstances(computer, client)`; `LOCAL` uses `mods.list`/`mods.ui_source` as
today; each online remote uses `mods.remote_list`/`mods.remote_ui` on its
`RemoteRpcClient`, re-synced on `mods.remote_changed`, reconnect and
`lagged`. Remote instances load in the background for every connected
computer (inbox, badge and notifications need them), each in its own `blob:`
module, so module state (a mod's zustand store) is per instance.

**ctx for a remote instance**: `rpc`/`on` go to that computer's client;
`ctx.computer = {id, name, remote: true}` (new; `{id: "local", …, remote:
false}` locally); `storage` prefix `aura.mod.<id>@<serverId>.`; `settings.get`
from `settingValues`, `settings.set` rejects "change it on <name>";
`ctx.call`/`onMod` reach only that computer's offered mods; `client` is the
`RemoteRpcClient`; `context.set` keys are per instance.

**Which instance shows.** Registry entries (`mods/registry.ts`) carry
`computer`; keys become `<computer>/<modId>:<id>`. While computer C is shown:

| slot kind | shows |
|---|---|
| global: sidebar sections and tabs (and tab badges), status-bar items, views, dialogs, commands, key bindings, which-key groups, `when` context | for each mod id, **C's instance if C offers it, else the local one**. One "Teams" section: the Mac's while the Mac is shown, the local one otherwise. A local fallback shown under a remote is **attributed** (below) |
| session-bound: inspector sections, session-row chips, branch decorations, new-session fields, transcript links | only the instance of the computer the session belongs to (today a local mod also renders on a remote's sessions, against the wrong daemon: fixed here) |
| settings tabs | local only (settings are "Always this computer") |
| inbox renderers, notification clicks | the instance that owns the item, whatever is shown |

**Local fallback under a remote** (C ≠ local, C does not offer the mod):
- Its sidebar section title, sidebar tab, status-bar item, view tabs, dialogs and palette
  entries carry the computer: "Teams · This computer" (`localName()`: "This Mac" on macOS), styled as
  "not the computer shown".
- `ctx.computer` gains `fallback: boolean` (true while the instance is shown
  under another computer). Destructive actions need the local instance
  explicitly chosen: core's `ctx.confirm` shows "This PC" for a fallback
  instance, and mods gate sends on it (Teams: the composer stays disabled
  with "Send from this computer" until clicked, per view).

**Actions are bound to the instance that was displayed.** Every rendered
piece, view tab, dialog and confirmation holds its instance (computer + mod
id) from when it was shown; a click, Enter or an approval runs there even if
the shown computer changed meanwhile. Commands keep their ids
(`teams.openChat`); the palette and key bindings resolve the instance when
the palette opens or the key is pressed (what is displayed then) and carry
it into `run`, never resolving again at the end of an async step. Mod view
tabs belong to their computer's tab state (remote.md §11) and resolve their
view in that computer's instance.

**Inbox, badge, notifications.** Each remote's `mods.remote_inbox` items are
listed like other computers' approvals: labelled with the computer, counted
in the badge, opened by switching to it and calling its renderer's `open`.
`mods.notify` from a remote becomes a desktop notification titled
"Teams on Studio Mac: …", target `{__mod, __computer, target}`; a click
switches computer, then calls that instance's `notificationClick`. The host
still shows its own notification; no cross-computer dedupe (the user is at
one of them).

`lib/remoteCapabilities.ts` mirrors `REMOTE_MOD_METHODS` and allows `mod.*`
(the host decides per name); its test compares with the Rust list.

## 8. Revocation and failure

- **Device revoked / remote access off**: `Kill::Device` / `Kill::All` close
  the socket (as today); the notification task and pending answers go with it.
  A call already inside the mod runs to completion on the host (QuickJS calls
  cannot be aborted); its answer is dropped (§4, late replies). The client's bridge goes
  `revoked`; it unloads that computer's instances, closes their tabs and drops
  their inbox items.
- **Switch off / list shrinks / mod stops**: the next call is refused, the
  next event not forwarded (per-message gate), and replies of calls still
  running become `revoked` (§4); `mods.remote_changed` makes clients unload
  (or reload) the instance.
- **Host offline**: instances stay loaded and show their own offline state
  (`ctx.onConnection`); calls fail with the client's connection error.

## 9. Teams

`mods/teams/mod.json`:

```json
"remote": {
  "rpc": ["status", "chats", "messages", "send", "markRead", "markUnread", "viewing",
          "refresh", "agentSends", "pendingSends", "approveSend", "rejectSend"],
  "events": ["status", "auth", "chats", "newMessages", "agentSent", "messagesChanged",
             "sendRequest", "sendRequestResolved"],
  "settings": ["pollSeconds"],
  "inbox": true, "notify": true
}
```

- **Not remote: `signIn`, `completeSignIn`, `cancelSignIn`, `signOut`.** The
  redirect listener is on the host's loopback, and the tenant's device policy
  is why the PC cannot sign in at all; a remote sign-in could also swap the
  host's account. Sign-out stays on the host: a lost PC is handled by revoking
  the device, which leaves the host's sign-in intact. The daemon half also
  refuses these four for a remote caller (`kind: "remote"`, or `kind: "mod"`
  with `via`), as defence in depth.
- **Approving agent sends remotely: yes** (the key use case). `approveSend`
  for a remote caller records `approval: "remote"` with `approvedBy:
  {deviceId, deviceName}` in `agentSends` / `agentSendAudit`
  (`AgentSend.approval` gains `"remote"`). The id is what identifies the
  device; the name is the device's own claim, kept for people.
- **UI** (`ctx.computer.remote`): signed out or unconfigured shows "Sign in to
  Teams on Studio Mac" without a button; Sign in/Sign out commands get
  `when: !mod.teams.remote`. `viewing` works per viewer as is (a focused chat
  on the PC suppresses the Mac's notification for it). Links (`openExternal`)
  open on the client, which is what the user wants.
- **Threat model** (README): the tokens never leave the host (no allowed RPC or
  event carries one); paired computers with the switch on can read chats, send
  as the user and approve agents' sends; that is no more than a paired device
  could already reach through the host's agents, but now direct and audited.
  The caller type now tells a remote from the user; the CLI still says `user`.

## 10. Docs to update

- `docs/design/remote.md`: §2 (paired devices may use opted-in, allowed mods),
  §5 (`data.code`), §8 (new table rows, `mod.<id>.<name>`), notifications
  list, §9 (`mods.*` except the three), §11 ("Always this computer: mods" →
  except remote mods of the shown computer).
- `docs/mods/SPEC.md` (manifest `remote`, `Caller`, `ctx.computer`),
  `docs/agents/creating-mods.md` (a "Remote use" section: what to list, what
  never to list, checking `caller.kind`), `packages/mod-sdk/types/aura-mod.d.ts`
  and `packages/mod-sdk/src/ui.ts`, README "Remote access" and "Mods",
  `mods/teams/README.md` (Contract: a Remote column; Threat model).

## 11. Implementation plan

**B1 aura-mods** — `RemoteSpec` (with `settings`) parse/validate;
`RemoteGrant` in `SavedState` and the grant generation; effective spec and
gate (`admit`/`still_admits`/`forwards`); `mods.remote_set` (window for on);
`mods.list` fields and `uiSha256`; `mods.remote_list/ui/inbox` with settings
filtered; `Caller` `remote` and `via`, remote origins tracked per mod across
`aura.mods.call` with the target's gate; `mods.remote_changed`. Tests
(`host_tests.rs`): absent section → never offered; switch off →
`not_offered`; name outside list → `not_allowed`; grown manifest keeps the
old intersection and flags review; shrunk applies at once; other folder with
the same id not granted; enabling without window refused, disabling with
user token allowed; only listed settings in the snapshot; remote caller
reaches the mod as `remote`; A→B with `via` refused when B is not offered;
generation changes on off→on.

**B2 aura-rpc** — `REMOTE_MOD_METHODS`, `mod.` prefix in `authorize`,
`ExtCall.remote`, `RemoteModGate`, the late-reply check, notification filter
for remote connections, limits. Tests on the real listener (as the existing
remote tests): allowed call round-trips; refused call never reaches `ext`;
only allowed events arrive (mod event, other mod's event, unlisted setting,
`mods.changed`, `approval.request`); switch off mid-call turns the reply into
`revoked`; switch off mid-subscription stops events at once; revoke closes;
9th concurrent call `busy`; oversize params `too_large`.

**B3 aurad** — pass `ModHost` as the gate; `aura mods remote off|status <id>`
in aura-cli.

**B4 aura-remote-client** — `modTrust` in `remotes.json` (default empty, old
files load), `remote_mod_trust`/`remote_mod_untrust`, dropped on remove and
re-pair. Tests in `store.rs`.

**B5 mods/teams** — `remote` section; refuse sign-in RPCs for remote callers
(direct and `via`); `approval: "remote"` + `approvedBy {deviceId,
deviceName}`; UI `ctx.computer.remote` and `fallback` states. Vitest: remote
and `via` callers refused for the four, audit record, section renders the
"sign in on" state, composer gated in fallback.

**F1 apps/desktop: instances** — loader per computer; `ctx.computer`
(`fallback` too); per-instance storage, settings, context; registry keys with computer;
`remoteCapabilities` mirror. Tests: `registry.test.ts` (twin resolution:
remote shown → remote Teams only; local shown → local only; mod only local →
shown on both), loader with a fake remote client (sync on
`mods.remote_changed`, unload on revoke).

**F2 trust** — hash check, auto-trust when equal to the local bundled hash,
approval dialog (extend `ApprovalDialog.tsx`), Settings › Mods "From other
computers" list; un-trust unloads and asks for a window reload. Tests: wrong
hash never imports; changed hash asks again; un-trust offers the reload.

**F3 slots, commands, inbox, notifications** — fallback attribution and
instance-bound actions per §7; slot filtering per §7 (session-
bound slots by the session's computer), command dispatch to the shown
instance, remote inbox items and badge, notification routing with switch.
Tests next to `views.test.ts`, `openSessions.test.ts`, inbox tests: a
fallback piece is labelled; an action started on the Mac's instance still
runs there after switching to This PC.

**F4 host settings** — the switch, lists, review row, remote-access-off hint.

**Docs** — §10, with the code.

Not testable in CI: a real Mac↔Windows pair and the tenant's device policy;
covered by a manual check (pair, enable Teams' switch on the Mac, read, send,
approve an agent's send from the PC, turn the switch off, revoke the PC).
