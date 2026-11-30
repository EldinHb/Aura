// This mod's items in Aura's inbox (the daemon half sets them, `data`: InboxData): an unread
// chat, or an agent's message waiting for approval. Opening either opens the chat.
import type { InboxItemProps } from "@aura/mod-sdk/ui";
import { relTime } from "@aura/host";
import { openChat } from "./store";

type Item = InboxItemProps["item"];

const dataOf = (item: Item): Record<string, unknown> | null =>
  item.data && typeof item.data === "object" && !Array.isArray(item.data) ? (item.data as Record<string, unknown>) : null;

export const chatIdOf = (item: Item): string | null => {
  const chatId = dataOf(item)?.chatId;
  return typeof chatId === "string" && chatId ? chatId : null;
};

const isRequest = (item: Item) => dataOf(item)?.kind === "sendRequest";

export function TeamsInboxItem({ item }: InboxItemProps) {
  return (
    <>
      <span className="chip">Teams</span>
      {isRequest(item) && <span className="chip">Approve?</span>}
      <span className="grow">
        <div className="inbox-title">{item.title}</div>
        {item.detail && <div className="dim inbox-sub">{item.detail}</div>}
      </span>
      <span className="dim">{relTime(item.at)}</span>
    </>
  );
}

export function openInboxItem(item: Item) {
  // An old item without data was an unread chat whose id is the item's.
  const chatId = chatIdOf(item) ?? (dataOf(item) ? null : item.id);
  if (chatId) openChat(chatId);
}
