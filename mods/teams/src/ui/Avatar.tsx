// A 28px circle: a person's initials in their tonal pair, a people glyph for group chats, a
// bookmark for the chat with yourself.
import clsx from "clsx";
import type { ChatSummary } from "../shared/types";
import { chatAvatar, initials, toneOf } from "./format";

export function PeopleGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <circle cx="6" cy="5" r="2.5" />
      <path d="M1.5 13c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4v.5h-9z" />
      <circle cx="11.5" cy="5.5" r="2" />
      <path d="M11 9.1c2.1.1 3.5 1.5 3.5 3.6v.8h-2.8v-.5c0-1.6-.3-2.9-.7-3.9z" />
    </svg>
  );
}

function BookmarkGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M4 2h8a1 1 0 0 1 1 1v11l-5-3-5 3V3a1 1 0 0 1 1-1z" />
    </svg>
  );
}

/** A person's avatar by name; `key` keeps the colour stable when names repeat. */
export function PersonAvatar({ name, toneKey, className }: { name: string; toneKey?: string | null; className?: string }) {
  return <span className={clsx("teams-avatar", `teams-tone-${toneOf(toneKey || name)}`, className)} aria-hidden>{initials(name)}</span>;
}

export function ChatAvatar({ chat }: { chat: ChatSummary }) {
  const a = chatAvatar(chat);
  if (a.kind === "person") return <PersonAvatar name={a.name} toneKey={a.key} />;
  return <span className={clsx("teams-avatar", `teams-tone-${toneOf(a.key)}`)} aria-hidden>{a.kind === "group" ? <PeopleGlyph /> : <BookmarkGlyph />}</span>;
}
