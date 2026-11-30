// One chat's messages while its view is open: the newest page, older pages on request, live
// additions from the daemon half's events, and messages being sent (kept until they went, or
// until the user discards a failed one: typed text is never lost).
import { useCallback, useEffect, useRef, useState } from "react";
import { EVENTS, RPC, type AgentSend, type ChatsSnapshot, type MessagesChangedEvent, type MessagesPage, type NewMessagesEvent, type TeamsMessage } from "../shared/types";
import { getCtx } from "./ctx";
import { message } from "./store";

export interface Pending {
  /** Ours, for React and for retrying the same message. */
  clientId: string;
  text: string;
  state: "sending" | "failed";
  error: string | null;
}

export interface ChatMessages {
  messages: TeamsMessage[];
  /** Whether older messages are there (`before` of the oldest page read). */
  hasOlder: boolean;
  loading: boolean;
  error: string | null;
  older: "idle" | "busy" | "failed";
  pending: Pending[];
  reload(): void;
  loadOlder(): void;
  send(text: string): void;
  retry(clientId: string): void;
  discard(clientId: string): void;
  /** Messages sent from elsewhere in this view (an approved agent message). */
  add(messages: TeamsMessage[]): void;
}

/** How far back (pages of 50) a catch-up follows before it starts the list over from the newest. */
export const MAX_CATCH_UP_PAGES = 20;

const byTime = (a: TeamsMessage, b: TeamsMessage) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

/** `incoming` over `list`: new ones added, known ones replaced (edits, deletions), oldest first. */
export function mergeMessages(list: TeamsMessage[], incoming: TeamsMessage[], sends: Map<string, AgentSend>): TeamsMessage[] {
  const out = new Map(list.map((m) => [m.id, m]));
  for (const m of incoming) {
    if (!m?.id) continue;
    out.set(m.id, m.agentSend || !sends.has(m.id) ? m : { ...m, agentSend: sends.get(m.id)! });
  }
  return [...out.values()].sort(byTime);
}

export function useChat(chatId: string): ChatMessages {
  const [messages, setMessages] = useState<TeamsMessage[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [older, setOlder] = useState<"idle" | "busy" | "failed">("idle");
  const [pending, setPending] = useState<Pending[]>([]);
  /** Every message shown. */
  const ids = useRef(new Set<string>());
  /**
   * Messages read as pages, so known to have no gap between them and the oldest shown. Live
   * additions (the `newMessages` event, sends) are shown at once but are not in here: what came
   * before them is only known once a page read reaches them.
   */
  const linked = useRef(new Set<string>());
  /** Agent sends heard before their message was read. */
  const sends = useRef(new Map<string, AgentSend>());
  const live = useRef(true);
  const loaded = useRef(false);
  const fetching = useRef(false);
  const again = useRef(false);

  const take = useCallback((incoming: TeamsMessage[], how: { replace?: boolean; paged?: boolean } = {}) => {
    if (!live.current) return;
    if (how.replace) {
      ids.current = new Set();
      linked.current = new Set();
    }
    for (const m of incoming) {
      if (!m?.id) continue;
      ids.current.add(m.id);
      if (how.paged) linked.current.add(m.id);
    }
    setMessages((list) => mergeMessages(how.replace ? [] : list, incoming, sends.current));
  }, []);

  const readNewest = useCallback(async (first: boolean) => {
    const ctx = getCtx();
    if (!ctx) return;
    // One read at a time; a reason to read again meanwhile reads once more after it.
    if (fetching.current) {
      again.current = true;
      return;
    }
    fetching.current = true;
    if (first) {
      setLoading(true);
      setError(null);
    }
    do {
      again.current = false;
      try {
        const page = await ctx.rpc<MessagesPage>(RPC.messages, { chatId });
        if (!live.current) break;
        if (!loaded.current) {
          take(page.messages, { paged: true });
          setBefore(page.before);
        } else {
          // More arrived than one page holds: follow pages back until they meet what is shown.
          // This cursor is the catch-up's own; "Load older" keeps its place at the oldest shown.
          const seen = (list: TeamsMessage[]) => linked.current.size === 0 || list.some((m) => linked.current.has(m.id));
          let got = page.messages;
          let cursor = page.before;
          for (let n = 1; !seen(got) && cursor && n < MAX_CATCH_UP_PAGES && live.current; n++) {
            const older = await ctx.rpc<MessagesPage>(RPC.messages, { chatId, before: cursor });
            got = [...older.messages, ...got];
            cursor = older.before;
          }
          if (!live.current) break;
          if (seen(got) || !cursor) take(got, { paged: true });
          else {
            // Still a gap after that many pages: show the newest ones, and "Load older" goes on
            // from them, rather than leaving messages silently missing in the middle.
            take(got, { replace: true, paged: true });
            setBefore(cursor);
          }
        }
        loaded.current = true;
        setError(null);
      } catch (e) {
        if (live.current && !loaded.current) setError(message(e));
      }
    } while (again.current && live.current);
    fetching.current = false;
    if (live.current && first) setLoading(false);
  }, [chatId, take]);

  useEffect(() => {
    const ctx = getCtx();
    live.current = true;
    loaded.current = false;
    fetching.current = false;
    sends.current = new Map();
    ids.current = new Set();
    linked.current = new Set();
    setMessages([]);
    setBefore(null);
    setPending([]);
    setOlder("idle");
    void readNewest(true);
    if (!ctx) return;
    const offs = [
      ctx.on(EVENTS.newMessages, (ev: NewMessagesEvent) => {
        if (ev?.chatId !== chatId || !Array.isArray(ev.messages)) return;
        take(ev.messages);
        // At most the newest 50: read pages back to what is shown, so a burst leaves no gap.
        if (loaded.current && ev.messages.some((m) => !linked.current.has(m.id))) void readNewest(false);
      }),
      ctx.on(EVENTS.agentSent, (send: AgentSend) => {
        if (send?.chatId !== chatId) return;
        sends.current.set(send.messageId, send);
        if (ids.current.has(send.messageId)) setMessages((list) => list.map((m) => (m.id === send.messageId ? { ...m, agentSend: send } : m)));
        else void readNewest(false);
      }),
      // Edited or deleted since read: the shown copy is replaced (an agent's label stays).
      ctx.on(EVENTS.messagesChanged, (ev: MessagesChangedEvent) => {
        if (ev?.chatId !== chatId || !Array.isArray(ev.messages)) return;
        const changed = new Map(ev.messages.filter((m) => m?.id).map((m) => [m.id, m]));
        setMessages((list) => list.map((m) => {
          const now = changed.get(m.id);
          return now ? { ...now, agentSend: now.agentSend ?? m.agentSend } : m;
        }));
      }),
      // A message we have not seen (yours from another device, or one the poll found first).
      ctx.on(EVENTS.chats, (s: ChatsSnapshot) => {
        const last = s?.chats?.find((c) => c.id === chatId)?.lastMessage;
        if (loaded.current && last && !linked.current.has(last.id)) void readNewest(false);
      }),
    ];
    return () => {
      live.current = false;
      offs.forEach((off) => off());
    };
  }, [chatId, readNewest, take]);

  const loadOlder = useCallback(async () => {
    const ctx = getCtx();
    if (!ctx || !before || older === "busy") return;
    setOlder("busy");
    try {
      const page = await ctx.rpc<MessagesPage>(RPC.messages, { chatId, before });
      if (!live.current) return;
      take(page.messages, { paged: true });
      setBefore(page.before);
      setOlder("idle");
    } catch {
      if (live.current) setOlder("failed");
    }
  }, [before, chatId, older, take]);

  const deliver = useCallback(async (p: Pending) => {
    const ctx = getCtx();
    if (!ctx) return;
    setPending((list) => list.map((x) => (x.clientId === p.clientId ? { ...x, state: "sending", error: null } : x)));
    try {
      const sent = await ctx.rpc<TeamsMessage>(RPC.send, { chatId, text: p.text });
      if (!live.current) return;
      take([sent]);
      setPending((list) => list.filter((x) => x.clientId !== p.clientId));
    } catch (e) {
      if (live.current) setPending((list) => list.map((x) => (x.clientId === p.clientId ? { ...x, state: "failed", error: message(e) } : x)));
    }
  }, [chatId, take]);

  const send = useCallback((text: string) => {
    const p: Pending = { clientId: crypto.randomUUID(), text, state: "sending", error: null };
    setPending((list) => [...list, p]);
    void deliver(p);
  }, [deliver]);

  const retry = useCallback((clientId: string) => {
    const p = pending.find((x) => x.clientId === clientId);
    if (p && p.state === "failed") void deliver(p);
  }, [deliver, pending]);

  const discard = useCallback((clientId: string) => setPending((list) => list.filter((x) => x.clientId !== clientId)), []);

  return {
    messages,
    hasOlder: before !== null,
    loading,
    error,
    older,
    pending,
    reload: () => void readNewest(true),
    loadOlder: () => void loadOlder(),
    send,
    retry,
    discard,
    add: (list) => take(list),
  };
}
