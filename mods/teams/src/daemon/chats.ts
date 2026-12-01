// Microsoft Graph chats and messages → the contract's ChatSummary and TeamsMessage. Pure.
import type {
  AgentSend,
  ChatKind,
  ChatMember,
  ChatSummary,
  MessageAttachment,
  MessageMention,
  MessagePreview,
  MessageSender,
  TeamsMessage,
} from "../shared/types";
import { htmlToText, truncate } from "./html";

// ---- Graph shapes (the fields read) ----

export interface GraphIdentity {
  id?: string | null;
  displayName?: string | null;
}

export interface GraphFrom {
  user?: GraphIdentity | null;
  application?: GraphIdentity | null;
  device?: GraphIdentity | null;
}

export interface GraphBody {
  contentType?: string;
  content?: string | null;
}

export interface GraphMessage {
  id: string;
  chatId?: string | null;
  messageType?: string;
  createdDateTime?: string;
  lastEditedDateTime?: string | null;
  lastModifiedDateTime?: string | null;
  deletedDateTime?: string | null;
  importance?: string;
  from?: GraphFrom | null;
  body?: GraphBody | null;
  attachments?: Array<{ id?: string; name?: string | null; contentType?: string; contentUrl?: string | null }>;
  mentions?: Array<{ id?: number; mentionText?: string; mentioned?: { user?: GraphIdentity | null } | null }>;
  eventDetail?: { "@odata.type"?: string } | null;
}

export interface GraphPreview {
  id: string;
  createdDateTime?: string;
  isDeleted?: boolean;
  messageType?: string;
  body?: GraphBody | null;
  from?: GraphFrom | null;
  eventDetail?: { "@odata.type"?: string } | null;
}

export interface GraphMember {
  displayName?: string | null;
  userId?: string | null;
  email?: string | null;
}

export interface GraphChat {
  id: string;
  topic?: string | null;
  chatType?: string;
  webUrl?: string | null;
  lastUpdatedDateTime?: string;
  members?: GraphMember[];
  lastMessagePreview?: GraphPreview | null;
  viewpoint?: { isHidden?: boolean; lastMessageReadDateTime?: string | null } | null;
}

// ---- helpers ----

const time = (iso: string | null | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

export function chatKind(chatType: string | undefined): ChatKind {
  return chatType === "oneOnOne" || chatType === "meeting" ? chatType : "group";
}

/** "Members added", "Call ended", …: a system message's event type in words. */
export function systemEventText(detail: { "@odata.type"?: string } | null | undefined): string {
  const type = detail?.["@odata.type"] ?? "";
  const name = /([A-Za-z]+)EventMessageDetail$/.exec(type)?.[1];
  if (!name) return "Chat event";
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function sender(from: GraphFrom | null | undefined): MessageSender | null {
  if (from?.user) return { id: from.user.id ?? null, name: from.user.displayName || "Unknown user", kind: "user" };
  if (from?.application) return { id: from.application.id ?? null, name: from.application.displayName || "App", kind: "application" };
  if (from?.device) return { id: from.device.id ?? null, name: from.device.displayName || "Device", kind: "unknown" };
  return null;
}

function bodyText(body: GraphBody | null | undefined): string {
  const content = body?.content ?? "";
  return body?.contentType === "html" ? htmlToText(content) : content.trim();
}

/** Names joined for a title: "Ann, Bob and Cy", "Ann, Bob, Cy and 4 others". */
export function joinNames(names: string[], max = 3): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length <= max) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const rest = names.length - max;
  return `${names.slice(0, max).join(", ")} and ${rest} ${rest === 1 ? "other" : "others"}`;
}

/**
 * The chat's display title: its topic; else for 1:1 the other member's name; for group and
 * meeting chats the other members' names. Falls back to "Chat" (and "Just you").
 */
export function chatTitle(chat: Pick<GraphChat, "topic" | "chatType" | "members">, meId: string | null): string {
  const topic = chat.topic?.trim();
  if (topic) return topic;
  const others = (chat.members ?? []).filter((m) => !meId || m.userId !== meId).map((m) => m.displayName?.trim() || m.email || "Unknown user");
  if (chatKind(chat.chatType) === "oneOnOne") return others[0] ?? "Just you";
  if (others.length === 0) return (chat.members ?? []).length ? "Just you" : "Chat";
  return joinNames(others);
}

/**
 * Unread: the last message is from someone else, is not a system line or deleted, and is newer
 * than when the user last read the chat (never read counts as unread).
 */
export function isUnread(chat: Pick<GraphChat, "lastMessagePreview" | "viewpoint">, meId: string | null): boolean {
  const p = chat.lastMessagePreview;
  if (!p || p.isDeleted || p.messageType === "systemEventMessage") return false;
  const fromId = p.from?.user?.id ?? p.from?.application?.id ?? null;
  if (meId && fromId === meId) return false;
  const at = time(p.createdDateTime);
  const read = time(chat.viewpoint?.lastMessageReadDateTime);
  if (Number.isNaN(read)) return true;
  return Number.isFinite(at) && at > read;
}

export function previewOf(p: GraphPreview | null | undefined): MessagePreview | null {
  if (!p) return null;
  const system = p.messageType === "systemEventMessage";
  const from = sender(p.from);
  return {
    id: p.id,
    from: from?.name ?? null,
    fromId: from?.id ?? null,
    text: system ? systemEventText(p.eventDetail) : p.isDeleted ? "This message was deleted." : truncate(bodyText(p.body), 200),
    at: p.createdDateTime ?? "",
    system,
  };
}

export function members(chat: GraphChat, meId: string | null): ChatMember[] {
  return (chat.members ?? []).map((m) => ({
    userId: m.userId ?? null,
    displayName: m.displayName?.trim() || m.email || "Unknown user",
    me: !!meId && m.userId === meId,
  }));
}

/** A Graph chat as the contract's ChatSummary. `unreadCount` is filled in by the caller. */
export function toSummary(chat: GraphChat, meId: string | null): ChatSummary {
  const unread = isUnread(chat, meId);
  return {
    id: chat.id,
    title: chatTitle(chat, meId),
    kind: chatKind(chat.chatType),
    members: members(chat, meId),
    lastMessage: previewOf(chat.lastMessagePreview),
    unread,
    unreadCount: unread ? null : 0,
    webUrl: chat.webUrl ?? null,
  };
}

/** Newest activity first: the last message's time, else 0. */
export function byActivity(a: ChatSummary, b: ChatSummary): number {
  const ta = time(a.lastMessage?.at) || 0;
  const tb = time(b.lastMessage?.at) || 0;
  return tb - ta;
}

const MESSAGE_TYPES = new Set(["message", "systemEventMessage"]);

/** A Graph chat message as a TeamsMessage, or null for types not shown (typing, unknown). */
export function toMessage(m: GraphMessage, chatId: string, meId: string | null, agentSend: AgentSend | null = null): TeamsMessage | null {
  const type = m.messageType ?? "message";
  if (!MESSAGE_TYPES.has(type)) return null;
  const system = type === "systemEventMessage";
  const from = system ? null : sender(m.from);
  const deleted = !!m.deletedDateTime;
  const contentType = m.body?.contentType === "html" ? "html" : "text";
  const importance = m.importance === "high" || m.importance === "urgent" ? m.importance : "normal";
  const attachments: MessageAttachment[] = (m.attachments ?? []).map((a) => ({
    kind: a.contentType === "reference" ? ("file" as const) : ("unknown" as const),
    id: a.id ?? "",
    name: a.name ?? null,
    contentType: a.contentType ?? "unknown",
    url: a.contentType === "reference" ? (a.contentUrl ?? null) : null,
  }));
  const mentions: MessageMention[] = (m.mentions ?? []).map((x) => ({
    id: x.id ?? 0,
    text: x.mentionText ?? "",
    userId: x.mentioned?.user?.id ?? null,
  }));
  return {
    id: m.id,
    chatId,
    kind: system ? "system" : "message",
    from,
    mine: !!meId && from?.id === meId,
    at: m.createdDateTime ?? "",
    editedAt: m.lastEditedDateTime ?? null,
    deleted,
    body: { contentType, content: deleted ? "" : (m.body?.content ?? "") },
    text: system ? systemEventText(m.eventDetail) : deleted ? "This message was deleted." : bodyText(m.body),
    attachments: deleted ? [] : attachments,
    images: [],
    mentions: deleted ? [] : mentions,
    importance,
    agentSend,
  };
}

/** Messages from others, not deleted, newer than `readAt` (null: all of them). */
export function unreadMessages(messages: TeamsMessage[], readAt: string | null | undefined): TeamsMessage[] {
  const read = time(readAt);
  return messages.filter((m) => m.kind === "message" && !m.mine && !m.deleted && (Number.isNaN(read) || time(m.at) > read));
}

/** One line per message for agents: `[2026-11-30 10:02 UTC] Ann: text`. */
export function messageLine(m: TeamsMessage): string {
  const at = m.at ? `${m.at.slice(0, 16).replace("T", " ")} UTC` : "unknown time";
  if (m.kind === "system") return `[${at}] (${m.text})`;
  const who = m.from?.name ?? "Unknown";
  const flags = [m.mine ? "you" : null, m.agentSend ? `sent by an agent from session ${m.agentSend.sessionId}` : null, m.editedAt ? "edited" : null]
    .filter(Boolean)
    .join(", ");
  const files = m.attachments.filter((a) => a.contentType === "reference").map((a) => `[file: ${a.name ?? "attachment"}]`);
  const text = [m.text, ...files].filter(Boolean).join(" ");
  return `[${at}] ${who}${flags ? ` (${flags})` : ""}: ${text}`;
}
