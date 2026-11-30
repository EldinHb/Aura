// A stand-in for "@aura/host" in this mod's UI tests (see vitest.config.ts): Aura's store with
// the fields the mod reads, the list and dialog pieces it uses, and links and focus recorded
// instead of opened.
import type { ComponentProps, ReactNode } from "react";
import { create } from "zustand";

export const useStore = create<{
  selectedId: string | null;
  select: (id: string | null) => void;
  sessions: Record<string, { title: string; provider?: string }>;
}>((set) => ({
  selectedId: null,
  sessions: {},
  select: (selectedId) => set({ selectedId }),
}));

/** URLs opened in the system browser. */
export const opened: string[] = [];
/** Regions `setFocus` was asked for. */
export const focused: string[] = [];

export async function openExternal(url: string) {
  opened.push(url);
}

export function setFocus(region: string) {
  focused.push(region);
}

export function ExternalLink({ href, children, ...props }: ComponentProps<"a"> & { href: string }) {
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault();
        opened.push(href);
      }}>
      {children}
    </a>
  );
}

export { timeAgo, exactTime } from "../../../../apps/desktop/src/lib/time";
export { relTime, shortId } from "../../../../apps/desktop/src/lib/platform";
export { useListNav, KeyList } from "../../../../apps/desktop/src/components/Modal";

export function Modal({ title, children, onClose, onKeyDown }: { title: ReactNode; children: ReactNode; width?: number; onClose?: () => void; onKeyDown?: (e: any) => void }) {
  return (
    <div role="dialog" aria-label={typeof title === "string" ? title : undefined} onKeyDown={onKeyDown}>
      {children}
      <button type="button" hidden onClick={onClose} />
    </div>
  );
}
