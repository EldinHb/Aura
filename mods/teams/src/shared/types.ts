// The contract between the teams mod's daemon half and its UI half: what the RPCs
// (`ctx.rpc(name, params)`) take and answer, and what the events (`ctx.on(name, fn)`)
// carry. README.md › Contract describes the same, in words. No tokens ever cross it.

/** Where the mod is with the user's Microsoft account. */
export type AuthState =
  /** AURA_TEAMS_CLIENT_ID / AURA_TEAMS_TENANT_ID missing or not GUIDs, or not macOS. `error` says which. */
  | "unconfigured"
  | "signedOut"
  /** `signIn` gave an authorize URL; waiting for the browser (or `completeSignIn`). */
  | "signingIn"
  /** A sign-in is kept in the Keychain; the daemon half is checking it (start-up). */
  | "connecting"
  | "signedIn";

/** What kind of trouble `error` describes, for the UI to pick a look or an action. */
export type ErrorKind =
  /** Env vars missing or malformed, or not macOS: nothing works until fixed (README › Setup). */
  | "config"
  /** Sign-in failed or expired: sign in again. */
  | "auth"
  /** Microsoft Graph asked to slow down; polling resumes by itself. */
  | "rateLimited"
  /** Network or Graph failure; polling retries with back-off. */
  | "network"
  /** The Keychain or python3 could not be used. */
  | "system";

export interface TeamsUser {
  /** Entra object id; messages whose `from.id` is this are the user's own. */
  id: string;
  displayName: string;
  /** `mail` or `userPrincipalName`. */
  mail: string | null;
}

export interface TeamsStatus {
  state: AuthState;
  /** `state === "signedIn"`. */
  signedIn: boolean;
  /** The signed-in user; also while `connecting`, from the last session. */
  user: TeamsUser | null;
  /** ISO time of the last successful chat list read, or null. */
  lastSync: string | null;
  /** For people; null when all is well. */
  error: string | null;
  errorKind: ErrorKind | null;
  /**
   * ISO time of the next automatic retry while polling backs off (`errorKind` "rateLimited" or
   * "network"), for a countdown; null otherwise.
   */
  retryAt: string | null;
}

export type ChatKind = "oneOnOne" | "group" | "meeting";

export interface ChatMember {
  /** Entra user id (null for guests Graph does not resolve). */
  userId: string | null;
  displayName: string;
  /** True for the signed-in user. */
  me: boolean;
}

export interface MessagePreview {
  id: string;
  /** Sender's display name ("You" is not substituted: compare `fromId` with `TeamsUser.id`). */
  from: string | null;
  fromId: string | null;
  /** Plain text, HTML stripped, at most 200 characters. */
  text: string;
  /** ISO time. */
  at: string;
  /** A system line (members added, call ended, …). */
  system: boolean;
}

export interface ChatSummary {
  id: string;
  /** The topic; else the other member's name (1:1) or the members' names (group). */
  title: string;
  kind: ChatKind;
  members: ChatMember[];
  lastMessage: MessagePreview | null;
  /** The last message is from someone else and newer than when the user last read the chat. */
  unread: boolean;
  /**
   * Unread messages from others, counted from the newest 50, when the daemon half has read the
   * chat's messages since its last message changed; null when not known (then just `unread`).
   * 0 when read.
   */
  unreadCount: number | null;
  /** Teams web link to the chat. */
  webUrl: string | null;
}

/** `chats` RPC answer and `chats` event payload. Newest activity first. */
export interface ChatsSnapshot {
  chats: ChatSummary[];
  /** ISO time of the read these come from; null before the first one. */
  lastSync: string | null;
}

export interface MessageSender {
  id: string | null;
  name: string;
  kind: "user" | "application" | "unknown";
}

/** What every attachment has (the fields of before `kind` existed). */
export interface AttachmentBase {
  id: string;
  name: string | null;
  /** Graph's contentType: "reference" (a file link), "messageReference" (a quoted message), a card type, … */
  contentType: string;
  /** For files: a link to open them (SharePoint/OneDrive); null for the others. */
  url: string | null;
}

/** A file shared in the chat (Graph contentType "reference"): opened at `url`. */
export interface FileAttachment extends AttachmentBase {
  kind: "file";
}

/**
 * A card a bot or connector posted: Adaptive Card, or Bot Framework hero / thumbnail card. Render
 * from `content` (the card's own JSON) or show `text`.
 */
export interface CardAttachment extends AttachmentBase {
  kind: "card";
  cardType: "adaptive" | "hero" | "thumbnail";
  /** The card's JSON as Graph gives it; null when it is not JSON or larger than MAX_CARD_BYTES. */
  content: unknown;
  /** The card as plain text: titles, text, facts ("title: value"), images ("[image]"), actions ("title (url)"). */
  text: string;
  /**
   * The card's images that Teams hosts (an Adaptive Card's Image / ImageSet, a hero or thumbnail
   * card's images), one per distinct URL: when rendering `content`, an image whose `url` is one of
   * these is fetched with `hostedContent`, never loaded from the URL. Always set by the daemon
   * (optional only so older fixtures compile).
   */
  images?: CardImage[];
}

/** A Teams-hosted image in a card, keyed by the exact URL string the card's JSON has. */
export interface CardImage {
  url: string;
  chatId: string;
  messageId: string;
  contentId: string;
}

/** A quoted message (a reply's quote, or a forwarded message). */
export interface MessageReferenceAttachment extends AttachmentBase {
  kind: "messageReference";
  /** True for a forwarded message (Graph contentType "forwardedMessageReference"), false for a reply's quote. */
  forwarded: boolean;
  reference: {
    messageId: string | null;
    /** The quoted message's sender's name. */
    from: string | null;
    /** Its text, plain, at most 500 characters. */
    preview: string;
  };
}

/** Anything else (a code snippet, an announcement, an app's own type): its contentType and name only. */
export interface UnknownAttachment extends AttachmentBase {
  kind: "unknown";
}

export type MessageAttachment = FileAttachment | CardAttachment | MessageReferenceAttachment | UnknownAttachment;

/** Card JSON larger than this (in characters) is not passed on (`content: null`; `text` still is). */
export const MAX_CARD_BYTES = 64 * 1024;

/**
 * An image in a message's body that Teams hosts (a pasted picture, a custom emoji). Its bytes come
 * from the `hostedContent` RPC with `{chatId, messageId, contentId}`; never load the URL in the
 * HTML. The ids are the ones in the image's URL: `messageId` can be another message's (a custom
 * emoji, a quoted image).
 */
export interface MessageImage {
  /**
   * Its place among the body's `<img>` and `<customemoji>` elements, in document order, from 0:
   * the n-th such element of `body.content` is this image. Elements that are not hosted images
   * (an image from elsewhere) have no entry, so indexes can skip.
   */
  index: number;
  element: "img" | "customemoji";
  chatId: string;
  messageId: string;
  contentId: string;
  alt: string | null;
}

/** `hostedContent` RPC: one hosted image. */
export interface HostedContentParams {
  chatId: string;
  messageId: string;
  contentId: string;
}

/** `hostedContent` answer: the image, checked by its bytes (not Graph's header). */
export interface HostedContent {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** `data:<mime>;base64,…`, ready for an `<img src>`. */
  dataUrl: string;
  /** Size in bytes, at most MAX_HOSTED_CONTENT_BYTES. */
  bytes: number;
}

/** Hosted images larger than this are refused. */
export const MAX_HOSTED_CONTENT_BYTES = 5 * 1024 * 1024;

export interface MessageMention {
  /** Index Graph gives the `<at id="…">` tag in the HTML body. */
  id: number;
  /** The mentioned text as shown. */
  text: string;
  userId: string | null;
}

/** Set when an agent sent the message through the `send_message` tool. */
export interface AgentSend {
  messageId: string;
  chatId: string;
  /** The Aura session whose agent sent it (from the tool call's token). */
  sessionId: string;
  text: string;
  /** ISO time. */
  at: string;
  /**
   * How the send was allowed: "user" (approved in Aura on this computer, setting `agentSending`
   * "ask"), "remote" (approved in Aura on a paired computer: `approvedBy`) or "setting"
   * (`agentSending` "allow"). Missing on records from before approvals existed.
   */
  approval?: AgentSendApproval;
  /** For `approval: "remote"`: the paired computer. `deviceId` identifies it; `deviceName` is its own claim. */
  approvedBy?: ApprovedBy;
}

export type AgentSendApproval = "user" | "remote" | "setting";

/** The paired computer that approved an agent's message (`Caller` kind `remote`). */
export interface ApprovedBy {
  deviceId: string;
  deviceName: string;
}

export interface TeamsMessage {
  id: string;
  chatId: string;
  /** "message" for people's messages; "system" for event lines (members added, …). */
  kind: "message" | "system";
  /** Null for system lines. */
  from: MessageSender | null;
  /** Sent by the signed-in user (by hand or by an agent). */
  mine: boolean;
  /** ISO time. */
  at: string;
  editedAt: string | null;
  deleted: boolean;
  /** Teams' own body: render `html` sanitised (it may hold `<at>`, `<emoji>`, `<img>`, `<attachment>`). */
  body: { contentType: "html" | "text"; content: string };
  /** The body as plain text (also the short description of a system line). */
  text: string;
  /** Typed by `kind`; every one keeps id, name, contentType and url. */
  attachments: MessageAttachment[];
  /** Teams-hosted images in `body.content` (pasted pictures, custom emoji); fetch with `hostedContent`. */
  images: MessageImage[];
  mentions: MessageMention[];
  importance: "normal" | "high" | "urgent";
  /** Present when an agent sent it: label it "sent by an agent from session …". */
  agentSend: AgentSend | null;
}

/** `messages` RPC answer. */
export interface MessagesPage {
  chatId: string;
  /** Oldest first. */
  messages: TeamsMessage[];
  /** Pass as `before` for the page of older messages; null when there are none. Opaque. */
  before: string | null;
}

/** `signIn` RPC answer. Open `authUrl` in the browser (`openExternal`). */
export interface SignInStart {
  authUrl: string;
  /** `http://localhost:<port>`: what the browser is sent back to. */
  redirectUri: string;
  /**
   * True when a local listener waits on `redirectUri` and finishes the sign-in by itself (then
   * the `auth` event follows). False when it could not start (python3 missing): after signing in,
   * the browser shows a "can't connect" page whose address the user pastes into `completeSignIn`.
   */
  listening: boolean;
}

/** `auth` event: a sign-in finished (either way), or the user was signed out. */
export interface AuthEvent {
  ok: boolean;
  /** Why it failed or why the user was signed out; null when ok or on a plain sign-out. */
  error: string | null;
  status: TeamsStatus;
}

/**
 * `messagesChanged` event: messages of the chat the UI reports as shown (`viewing`) that were
 * edited or deleted since the daemon half last read them. Each is the whole message as it is now
 * (a deleted one has `deleted: true`): replace the shown message with the same id. Only messages
 * among the chat's newest 50 are watched, and only while the `viewing` report is fresh.
 */
export interface MessagesChangedEvent {
  chatId: string;
  messages: TeamsMessage[];
}

// ---- Agent send approval ----

/**
 * Setting `agentSending`: "ask" (default) holds each agent's message for the user's approval,
 * "allow" sends at once, "off" refuses.
 */
export type AgentSending = "ask" | "allow" | "off";

/**
 * An agent's message waiting for the user (`sendRequest` event, `pendingSends` RPC). Approving
 * sends exactly `text` to `chatId`; nothing in `approveSend` can change them.
 */
export interface SendRequest {
  id: string;
  chatId: string;
  chatTitle: string;
  /** The message, plain text, as the agent gave it. */
  text: string;
  /** The Aura session whose agent asked (from the tool call's token). */
  sessionId: string;
  /** ISO time it was asked. */
  at: string;
  /**
   * ISO time it expires (15 minutes after `at`); it then ends `expired`, not sent. The agent's
   * call stops waiting after about 40 s and the agent asks later with teams_send_status.
   */
  expiresAt: string;
}

export type SendRequestOutcome = "sent" | "rejected" | "expired" | "failed";

/** `sendRequestResolved` event: a request left the pending list. */
export interface SendRequestResolved {
  id: string;
  outcome: SendRequestOutcome;
  /** Why it failed ("failed"), or the sign-out that ended it ("expired"); else absent. */
  error?: string;
  /** The sent message's id ("sent"). */
  messageId?: string;
}

/** Data of this mod's inbox items (`aura.inbox`): an unread chat, or an agent's send request. */
export type InboxData = { kind: "chat"; chatId: string } | { kind: "sendRequest"; requestId: string; chatId: string };

/** `newMessages` event: messages from others that arrived since the last check. */
export interface NewMessagesEvent {
  chatId: string;
  chatTitle: string;
  /** Oldest first. Unread messages from others, at most 50. */
  messages: TeamsMessage[];
}

// ---- RPC parameters ----

export interface MessagesParams {
  chatId: string;
  /** The `before` of a previous page. */
  before?: string;
}

/**
 * `viewing` RPC: what one viewer (a window, or a tab of one) shows. Each viewer reports for
 * itself under its own `viewerId`; reports from different viewers never overwrite each other.
 *
 * - Notifications: new messages in a chat get no desktop notification while ANY live viewer shows
 *   that chat with `focused: true` (the `newMessages` event, unread state and inbox are unchanged).
 * - Edits: every chat a live viewer shows (focused or not; at most 5, the most recently reported
 *   first) is re-read each poll for edits and deletions (`messagesChanged`). A chat shown again
 *   after a while is compared with what was last read of it, so changes made meanwhile arrive too.
 * - Leases: send it when the shown chat or the focus changes, and again at least every poll
 *   interval (setting `pollSeconds`) while it stays. A viewer whose last report is older than two
 *   poll intervals is ignored, so a window that went away does not keep notifications muted.
 *   `{viewerId, chatId: null}` when it shows no chat (or closes).
 */
export interface ViewingParams {
  /**
   * Stable for the viewer's lifetime and unique among the open ones (a random id made when the
   * window or view starts). Older UIs that send none are treated as one shared viewer.
   */
  viewerId: string;
  /** The chat on screen, or null for none. */
  chatId: string | null;
  focused: boolean;
}

/** How many viewed chats are re-read for edits per poll. */
export const MAX_WATCHED_CHATS = 5;

/** `approveSend` / `rejectSend` RPC. */
export interface SendRequestParams {
  id: string;
}

export interface SendParams {
  chatId: string;
  /** Plain text; sent as HTML with newlines kept and everything escaped. */
  text?: string;
  /** Teams HTML, sent as is. Give `text` or `html`. */
  html?: string;
}

// ---- Writing assistant (the composer) ----

/**
 * Agent CLIs the assistant can run. "opencode" needs an Aura whose headless agent run supports it;
 * on one without, `assistModels` simply does not list it.
 */
export type AssistProvider = "claude" | "codex" | "opencode";

/**
 * - "compose": write a message from `instruction` (what the user wants to say), starting from
 *   `text` (the current draft) when there is one.
 * - "rewrite": rewrite `text` in `style` (an `instruction` may add to it).
 * - "proofread": fix spelling and grammar of `text` only; meaning, tone and language stay.
 */
export type AssistMode = "compose" | "rewrite" | "proofread";

export type AssistStyle = "rephrase" | "shorter" | "longer" | "formal" | "casual" | "emojify";

export interface AssistModel {
  /** Pass as `model`. */
  id: string;
  displayName: string;
  description: string | null;
  /** Efforts the model takes (pass one as `effort`); empty when it takes none. */
  efforts: string[];
  defaultEffort: string | null;
  /** The CLI's own default model. */
  isDefault: boolean;
}

/**
 * `assistModels` answer: the providers the assistant can use (installed, and able to run without
 * any tool) with their models, and the installed ones it cannot use, with why.
 */
export interface AssistModels {
  providers: Array<{ provider: AssistProvider; version: string | null; models: AssistModel[] }>;
  /**
   * Installed providers the assistant will not run, because they cannot run without tools here:
   * `reason` says so for people ("needs a newer Aura", "update Codex"). Show them disabled with
   * it, or leave them out. Always set by the daemon (optional only so older fixtures compile).
   */
  unavailable?: Array<{ provider: AssistProvider; version: string | null; reason: string }>;
  /**
   * The settings' choice, resolved against what is installed: `assistProvider`, and
   * `assistModel` (empty: a Haiku model when listed, else the provider's default). Null when no
   * provider is available. The UI starts from its own last choice and falls back to these.
   */
  defaults: { provider: AssistProvider | null; model: string | null };
}

/** `assist` RPC. */
export interface AssistParams {
  /** Made by the UI (letters, digits, `-`, `_`; at most 64): `assistCancel` stops the run by it. */
  requestId: string;
  chatId: string;
  mode: AssistMode;
  /** The draft: optional for "compose", required for "rewrite" and "proofread". At most MAX_ASSIST_TEXT. */
  text?: string;
  /** What the user wants: required for "compose", optional for "rewrite". At most MAX_ASSIST_INSTRUCTION. */
  instruction?: string;
  /** Required for "rewrite". */
  style?: AssistStyle;
  provider: AssistProvider;
  /** One of `assistModels`' ids for the provider; null or absent: the provider's default. */
  model?: string | null;
  /** One of the model's `efforts`; absent: its default. */
  effort?: string;
}

/** `assist` answer. Show `text` as a suggestion; the user decides whether it replaces the draft. */
export interface AssistResult {
  /** The message, plain text for Teams (line breaks kept, no markdown headings). */
  text: string;
  /** A short remark for the user (what was assumed, what was unclear); not part of the message. */
  notes?: string;
  /** The exact model that ran, when the CLI says. */
  modelId: string | null;
}

/** `assistCancel` RPC: cancels that `assist` call, preparing or running (it then rejects with code "cancelled"). */
export interface AssistCancelParams {
  requestId: string;
}

export const MAX_ASSIST_TEXT = 8000;
export const MAX_ASSIST_INSTRUCTION = 2000;

/** RPC names (`ctx.rpc`). */
export const RPC = {
  status: "status",
  signIn: "signIn",
  completeSignIn: "completeSignIn",
  cancelSignIn: "cancelSignIn",
  signOut: "signOut",
  chats: "chats",
  messages: "messages",
  send: "send",
  markRead: "markRead",
  markUnread: "markUnread",
  viewing: "viewing",
  refresh: "refresh",
  agentSends: "agentSends",
  /** → SendRequest[]: the open requests, oldest first. */
  pendingSends: "pendingSends",
  /** {id} → TeamsMessage: sends the request's stored text to its stored chat. */
  approveSend: "approveSend",
  /** {id} → true: the agent is told the user declined. */
  rejectSend: "rejectSend",
  /** HostedContentParams → HostedContent: a hosted image's bytes (PNG, JPEG, GIF or WebP, ≤ 5 MB). */
  hostedContent: "hostedContent",
  /** → AssistModels. */
  assistModels: "assistModels",
  /**
   * AssistParams → AssistResult. Errors (code): invalid, unavailable (provider not installed),
   * cancelled, timeout (about 60 s), busy (too many runs at once), failed, signed_out.
   */
  assist: "assist",
  /** AssistCancelParams → true when that request was under way (preparing or running), false when none was. */
  assistCancel: "assistCancel",
} as const;

/** Event names (`ctx.on`). */
export const EVENTS = {
  /** TeamsStatus, on every change (state, error, lastSync). */
  status: "status",
  /** AuthEvent. */
  auth: "auth",
  /** ChatsSnapshot. */
  chats: "chats",
  /** NewMessagesEvent. */
  newMessages: "newMessages",
  /** AgentSend: an agent sent a message (label it in an open chat). */
  agentSent: "agentSent",
  /** MessagesChangedEvent: messages of the viewed chat were edited or deleted. */
  messagesChanged: "messagesChanged",
  /** SendRequest: an agent asks to send a message; it waits for approveSend / rejectSend. */
  sendRequest: "sendRequest",
  /** SendRequestResolved. */
  sendRequestResolved: "sendRequestResolved",
} as const;

/**
 * `aura.notify` target of this mod's notifications: the chat id (a string), for new messages and
 * for send requests alike.
 */
export type NotificationTarget = string;
