// The status-bar item: a chat glyph and the number of unread chats. Hidden unless signed in.
// Click: the newest unread chat, else the sidebar section; Shift-click: always the sidebar.
import clsx from "clsx";
import { setFocus } from "@aura/host";
import { openChat, unreadChats, useTeams } from "./store";

export function ChatGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M3 2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7l-3.5 2.6V12H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm1 3v1.4h8V5zm0 3v1.4h5V8z" />
    </svg>
  );
}

/** Reveals and focuses the "Teams" sidebar section. */
export function focusSection() {
  setFocus("sidebar");
  requestAnimationFrame(() => {
    const list = document.querySelector<HTMLElement>(".teams-section .teams-list[tabindex], .teams-section button");
    list?.scrollIntoView({ block: "nearest" });
    list?.focus();
  });
}

/** Opens the newest unread chat; false when there is none. */
export function openLatestUnread(): boolean {
  const chat = unreadChats(useTeams.getState().chats)[0];
  if (!chat) return false;
  openChat(chat.id);
  return true;
}

export function StatusItem() {
  const status = useTeams((s) => s.status);
  const unread = useTeams((s) => unreadChats(s.chats).length);
  if (!status?.signedIn) return null;
  const trouble = status.error && status.errorKind !== null;
  const label = `Teams, ${unread === 0 ? "no" : unread} unread chat${unread === 1 ? "" : "s"}`;
  const tip = trouble ? `${label}\n${status.error}` : `${label}\n${unread ? "Click to open the latest" : "Click to show your chats"}`;
  return (
    <button type="button" className={clsx("teams-status", trouble && "teams-status-trouble")} aria-label={label} title={tip}
      onClick={(e) => {
        if (e.shiftKey || !openLatestUnread()) focusSection();
      }}>
      <ChatGlyph />
      {unread > 0 && <span className="badge accent">{unread > 99 ? "99+" : unread}</span>}
    </button>
  );
}
