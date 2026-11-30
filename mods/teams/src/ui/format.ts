// Words and small facts the Teams UI shows: initials and avatar tones, a chat's preview line,
// member lines, day separators and clock times.
import type { ChatSummary, TeamsMessage } from "../shared/types";

/** Up to two initials: "Alice Lee" → "AL", "bob" → "B". */
export function initials(name: string): string {
  const words = name.replace(/\(.*?\)/g, " ").trim().split(/\s+/).filter((w) => /\p{L}|\p{N}/u.test(w));
  if (words.length === 0) return "?";
  const first = (w: string) => Array.from(w.replace(/^[^\p{L}\p{N}]+/u, ""))[0] ?? "";
  return (first(words[0]) + (words.length > 1 ? first(words[words.length - 1]) : "")).toUpperCase();
}

/** One of four tonal container pairs, the same for the same person every time. */
export function toneOf(key: string): 0 | 1 | 2 | 3 {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return (Math.abs(h) % 4) as 0 | 1 | 2 | 3;
}

/** "self" for the chat with yourself (notes), "group" for group and meeting chats, else "person". */
export function chatAvatar(chat: ChatSummary): { kind: "self" | "group" | "person"; name: string; key: string } {
  const others = chat.members.filter((m) => !m.me);
  if (chat.kind === "oneOnOne" && others.length === 0 && chat.members.length > 0) return { kind: "self", name: chat.title, key: chat.id };
  if (chat.kind !== "oneOnOne") return { kind: "group", name: chat.title, key: chat.id };
  const other = others[0];
  return { kind: "person", name: other?.displayName || chat.title, key: other?.userId || other?.displayName || chat.id };
}

/** The list's second line: "You: …", "Bob: …" in group chats, the text alone from the other person in a 1:1. */
export function previewOf(chat: ChatSummary, meId: string | null): { who: string | null; text: string; placeholder: boolean } {
  const last = chat.lastMessage;
  if (!last) return { who: null, text: "No messages yet", placeholder: true };
  const text = last.text.replace(/\s+/g, " ").trim();
  if (last.system) return { who: null, text: text || "Chat event", placeholder: true };
  const mine = !!meId && last.fromId === meId;
  const who = mine ? "You" : chat.kind === "oneOnOne" ? null : firstName(last.from);
  if (!text || /^This message was deleted\.?$/.test(text)) return { who, text: text ? "[deleted]" : "[attachment]", placeholder: true };
  return { who, text, placeholder: /^\[(image|file[^\]]*)\]$/.test(text) };
}

function firstName(name: string | null): string | null {
  if (!name) return null;
  return name.split(/\s+/)[0] || name;
}

/** "Alice, Bob, Carol, You +3": others first, then you, at most `max` names. */
export function membersLine(chat: ChatSummary, max = 4): { short: string; all: string } {
  const others = chat.members.filter((m) => !m.me).map((m) => m.displayName);
  const names = [...others, ...(chat.members.some((m) => m.me) ? ["You"] : [])];
  const all = names.join(", ");
  if (names.length <= max) return { short: all, all };
  return { short: `${names.slice(0, max).join(", ")} +${names.length - max}`, all };
}

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** The day separator: "Today", "Yesterday", the weekday within a week, else "Monday, 24 Nov" (with the year when not this one). */
export function dayLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const date = new Date(t);
  if (days > 1 && days < 7) return date.toLocaleDateString(undefined, { weekday: "long" });
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

export const sameDay = (a: string, b: string) => startOfDay(Date.parse(a)) === startOfDay(Date.parse(b));

/** "09:12" in the user's locale. */
export function clock(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Messages by the same sender within 5 minutes share one header. */
export function startsGroup(prev: TeamsMessage | undefined, m: TeamsMessage): boolean {
  if (!prev || prev.kind !== "message" || m.kind !== "message") return true;
  if (prev.mine !== m.mine || (prev.from?.id ?? prev.from?.name) !== (m.from?.id ?? m.from?.name)) return true;
  if (!sameDay(prev.at, m.at)) return true;
  return Date.parse(m.at) - Date.parse(prev.at) > 5 * 60_000;
}

/** What `send` puts on the wire for plain text (the daemon half's textToHtml): its length counts against the limit. */
export function sentLength(text: string): number {
  return text
    .trim()
    .replace(/\r\n?/g, "\n")
    .replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"))
    .replace(/\n/g, "<br>").length;
}
