// The teams mod's daemon half: the user's Microsoft Teams chats through Microsoft Graph, signed
// in with OAuth 2.0 auth code + PKCE (a python3 helper listens for the browser's redirect), the
// refresh token kept in the macOS Keychain. The app registration comes from aurad's environment
// (AURA_TEAMS_CLIENT_ID, AURA_TEAMS_TENANT_ID). The contract with the UI half is
// src/shared/types.ts and README.md › Contract.
//
// RPC (`mod.teams.*`):
//   status                          → TeamsStatus
//   signIn                          → SignInStart {authUrl, redirectUri, listening}; finishes in the
//                                     background (`auth` event)
//   completeSignIn {redirectUrl}    → TeamsStatus: finish with the address the browser ended on
//   cancelSignIn                    → TeamsStatus
//   signOut                         → TeamsStatus
//   chats {refresh?}                → ChatsSnapshot (cached; `refresh` reads Graph first)
//   messages {chatId, before?}      → MessagesPage
//   send {chatId, text?, html?}     → TeamsMessage
//   markRead {chatId}               → true
//   markUnread {chatId}             → true: the chat's last message is unread again
//   hostedContent {chatId, messageId, contentId}
//                                   → HostedContent {mime, dataUrl, bytes}: a Teams-hosted image
//   assistModels                    → AssistModels: available agent CLIs and their models
//   assist {requestId, chatId, mode, text?, instruction?, style?, provider, model?, effort?}
//                                   → AssistResult {text, notes?, modelId}: a suggested message
//   assistCancel {requestId}        → true when a run was stopped
//   viewing {viewerId, chatId|null, focused}
//                                   → true: per viewer; no desktop notification for a chat any live
//                                     focused viewer shows; viewed chats watched for edits
//   refresh                         → ChatsSnapshot (reads Graph now when signed in)
//   agentSends {chatId}             → AgentSend[]
//   pendingSends                    → SendRequest[]: agents' messages waiting for the user
//   approveSend {id}                → TeamsMessage: sends the request's stored text to its chat
//                                     (from a paired computer: recorded as approval "remote")
//   rejectSend {id}                 → true
// Events: status, auth, chats, newMessages, agentSent, messagesChanged, sendRequest,
// sendRequestResolved.
// Paired computers (mod.json `remote`, once allowed in Settings › Mods): everything above but
// signIn, completeSignIn, cancelSignIn and signOut, which are also refused here for them.
// Agent tools (every session, only while configured): teams_list_chats, teams_read_chat,
// teams_send_message.
import { defineDaemon, remoteOrigin, type Caller, type DaemonApi } from "@aura/mod-sdk/daemon";
import { RPC } from "./shared/types";
import { Assistant } from "./daemon/assist";
import { Teams, TeamsError, validChatId, type TeamsOptions } from "./daemon/teams";
import { toolsWhileConfigured } from "./daemon/tools";

/** Before 0.2 the setting was `agentsMaySend` (boolean): false becomes `agentSending: "off"`. */
export async function migrateSettings(aura: DaemonApi) {
  const old = aura.settings.get("agentsMaySend");
  if (old === undefined || old === null) return;
  if (old === false) await aura.settings.set("agentSending", "off");
  await aura.settings.set("agentsMaySend", null);
}

/**
 * Signing in and out stays on the computer Teams runs on: the browser's redirect comes back to
 * its loopback, and a paired computer must not swap or drop its account. mod.json's `remote`
 * section leaves these out already; this refuses them for paired computers, directly or through
 * another mod (`via`), whatever that section says.
 */
export function onThisComputer<P>(fn: (p: P) => unknown) {
  return (p: P, caller?: Caller) => {
    if (remoteOrigin(caller)) {
      throw new TeamsError("local_only", "Teams signs in and out only on the computer it runs on: do it in Aura there.");
    }
    return fn(p);
  };
}

export function activate(aura: DaemonApi, opts: TeamsOptions = {}) {
  void migrateSettings(aura).catch((e) => console.warn("teams: could not migrate agentsMaySend", e?.message));
  const teams = new Teams(aura, opts);
  const assistant = new Assistant(
    aura,
    {
      requireSignedIn: () => teams.requireSignedIn(),
      chatTitle: (id) => teams.chatTitle(id),
      recentMessages: (id, n) => teams.recentMessages(id, n),
      authGeneration: () => teams.authGeneration(),
      validChatId,
    },
    { now: opts.now, uuid: opts.uuid },
  );
  const off = [
    aura.rpc.handle(RPC.status, async () => {
      await teams.started();
      return teams.status();
    }),
    aura.rpc.handle(RPC.signIn, onThisComputer(() => teams.signIn())),
    aura.rpc.handle(RPC.completeSignIn, onThisComputer((p: { redirectUrl?: unknown } | undefined) => teams.completeSignIn(p?.redirectUrl))),
    aura.rpc.handle(RPC.cancelSignIn, onThisComputer(() => teams.cancelSignIn())),
    aura.rpc.handle(RPC.signOut, onThisComputer(() => teams.signOut())),
    aura.rpc.handle(RPC.chats, (p) => teams.chats(p?.refresh === true)),
    aura.rpc.handle(RPC.messages, (p) => teams.messages(p?.chatId, p?.before)),
    aura.rpc.handle(RPC.send, (p) => teams.send(p?.chatId, p?.text, p?.html)),
    aura.rpc.handle(RPC.markRead, (p) => teams.markRead(p?.chatId)),
    aura.rpc.handle(RPC.markUnread, (p) => teams.markUnread(p?.chatId)),
    aura.rpc.handle(RPC.hostedContent, (p) => teams.hostedContent(p)),
    // The composer's writing assistant (one headless agent run per suggestion).
    aura.rpc.handle(RPC.assistModels, () => assistant.listModels()),
    aura.rpc.handle(RPC.assist, (p) => assistant.assist(p)),
    aura.rpc.handle(RPC.assistCancel, (p) => assistant.cancel(p)),
    // A sign-out or an account switch stops the runs working on the old account's chats.
    teams.onSessionEnd(() => assistant.cancelAll()),
    aura.rpc.handle(RPC.viewing, (p) => teams.setViewing(p?.viewerId, p?.chatId ?? null, p?.focused)),
    aura.rpc.handle(RPC.refresh, () => teams.chats(true)),
    aura.rpc.handle(RPC.agentSends, (p) => teams.agentSends(p?.chatId)),
    aura.rpc.handle(RPC.pendingSends, () => teams.pendingSends()),
    // Approved on a paired computer: recorded with that computer (`approval: "remote"`).
    aura.rpc.handle(RPC.approveSend, (p, caller) => teams.approveSend(p?.id, remoteOrigin(caller))),
    aura.rpc.handle(RPC.rejectSend, (p) => teams.rejectSend(p?.id)),
    aura.settings.onChange((key) => {
      if (key === "pollSeconds") teams.rescheduleIfPolling();
    }),
    toolsWhileConfigured(aura, teams),
  ];
  return {
    teams,
    dispose: () => {
      off.forEach((d) => d());
      teams.dispose();
    },
  };
}

export default defineDaemon((aura) => activate(aura).dispose);
