/** What mods put in Aura's inbox (`aura.inbox.set`), per mod and computer (this one and each paired computer's offered mods). */
import { create } from "zustand";
import type { InboxItem } from "./registry";

/** `computer`: the computer whose instance of the mod owns the items. */
export type ModInboxEntry = { modId: string; computer: string; items: InboxItem[] };

export const useModInbox = create<{ items: ModInboxEntry[] }>(() => ({ items: [] }));

export function unreadModItems(items = useModInbox.getState().items): number {
  return items.reduce((n, m) => n + m.items.filter((i) => i.unread).length, 0);
}
