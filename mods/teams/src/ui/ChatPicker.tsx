// "Teams: Open chat…": every chat, filtered as you type, newest activity first.
import { useMemo, useState } from "react";
import type { DialogProps } from "@aura/mod-sdk/ui";
import { KeyList, Modal, relTime, useListNav } from "@aura/host";
import { ChatAvatar } from "./Avatar";
import { previewOf } from "./format";
import { openChat, useTeams } from "./store";
import { matches } from "./TeamsSection";

export const PICKER_DIALOG = "pick";

export function ChatPicker({ close }: DialogProps) {
  const chats = useTeams((s) => s.chats);
  const meId = useTeams((s) => s.status?.user?.id ?? null);
  const [filter, setFilter] = useState("");
  const shown = useMemo(() => chats.filter((c) => matches(c, filter)), [chats, filter]);
  const pick = (i: number) => {
    const chat = shown[i];
    if (!chat) return;
    close();
    openChat(chat.id);
  };
  const nav = useListNav(shown.length, pick);
  const items = shown.map((chat) => {
    const p = previewOf(chat, meId);
    return {
      id: chat.id,
      render: (
        <span className="teams-pick-row">
          <ChatAvatar chat={chat} />
          <span className="teams-pick-text">
            <span className="teams-title-line">
              {chat.unread && <span className="teams-unread-dot" aria-label="unread" />}
              <span className="teams-title">{chat.title}</span>
              {chat.lastMessage && <span className="teams-age">{relTime(chat.lastMessage.at)}</span>}
            </span>
            <span className="teams-preview">{p.who ? `${p.who}: ` : ""}{p.text}</span>
          </span>
        </span>
      ),
    };
  });
  return (
    <Modal title="Open a Teams chat" onClose={close} onKeyDown={nav.onKeyDown}>
      <input className="teams-pick-input" value={filter} placeholder="Filter chats…" aria-label="Filter chats"
        onChange={(e) => {
          setFilter(e.target.value);
          nav.setIndex(0);
        }} />
      <KeyList items={items} index={nav.index} onSelect={nav.setIndex} onActivate={pick}
        empty={chats.length ? `No chats match “${filter}”` : "No chats yet."} />
    </Modal>
  );
}
