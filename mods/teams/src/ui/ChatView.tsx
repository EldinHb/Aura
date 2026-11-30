// A Teams chat in a main-area tab: header, messages oldest to newest with day separators, and
// a composer. Opening it (while its tab shows and the window has focus) marks the chat read,
// and so does a message that arrives while it is in view.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { ViewProps } from "@aura/mod-sdk/ui";
import { ExternalLink, exactTime, useStore } from "@aura/host";
import type { AgentSend, MessageAttachment, TeamsMessage } from "../shared/types";
import { PersonAvatar } from "./Avatar";
import { Composer } from "./Composer";
import { ApprovalCards, useSessionName } from "./SendApproval";
import { inSentence, useComputer } from "./computer";
import { clock, dayLabel, membersLine, sameDay, startsGroup } from "./format";
import { renderBody, safeHref } from "./html";
import { markRead, markUnread, reportViewing, useTeams, viewingEveryMs } from "./store";
import { useChat, type Pending } from "./useChat";

export interface ChatViewProps {
  key: string;
  chatId: string;
  /** The tab's title until the chat list is read. */
  title?: string;
}

/** Within this many pixels of the bottom, new messages keep the list scrolled down. */
const STICK_PX = 80;

export function ChatView({ props, active, close }: ViewProps<ChatViewProps>) {
  const account = useTeams((s) => s.account);
  const signedOut = useTeams((s) => s.status?.state === "signedOut" || s.status?.state === "unconfigured");
  // Signed out: the tab goes, with what it showed and what was typed in it.
  useEffect(() => {
    if (signedOut) close();
  }, [signedOut, close]);
  if (signedOut) return null;
  // A new chat in the same (preview) tab, or another account, starts from nothing.
  return <Chat key={`${account}:${props.chatId}`} chatId={props.chatId} fallbackTitle={props.title} active={active !== false} />;
}

function useWindowFocus(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const on = () => setFocused(true);
    const off = () => setFocused(false);
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  }, []);
  return focused;
}

function Chat({ chatId, fallbackTitle, active }: { chatId: string; fallbackTitle?: string; active: boolean }) {
  const chat = useTeams((s) => s.chats.find((c) => c.id === chatId));
  const signedIn = useTeams((s) => !!s.status?.signedIn);
  const data = useChat(chatId);
  const focused = useWindowFocus();
  const title = chat?.title ?? fallbackTitle ?? "Teams chat";

  // The sidebar marks the chat whose tab shows.
  useEffect(() => {
    if (!active) return;
    useTeams.setState({ activeChatId: chatId });
    return () => {
      if (useTeams.getState().activeChatId === chatId) useTeams.setState({ activeChatId: null });
    };
  }, [active, chatId]);

  // The daemon half does not notify about the chat on screen, and watches it for edits. Each view
  // is its own viewer (a lease that lapses unless repeated); hidden or gone, it shows no chat.
  const [viewerId] = useState(() => crypto.randomUUID());
  // This computer's Teams under a paired computer that has none: acting as the user here needs
  // an explicit choice, once per view.
  const computer = useComputer();
  const [chosen, setChosen] = useState(false);
  const gated = computer.fallback && !chosen;
  const focusedNow = useRef(focused);
  focusedNow.current = focused;
  useEffect(() => {
    if (!active) return;
    reportViewing(viewerId, chatId, focused);
    const timer = setInterval(() => reportViewing(viewerId, chatId, focusedNow.current), viewingEveryMs());
    return () => clearInterval(timer);
  }, [active, focused, chatId, viewerId]);
  useEffect(() => {
    if (!active) return;
    return () => reportViewing(viewerId, null, focusedNow.current);
  }, [active, chatId, viewerId]);

  const ready = !data.loading && !data.error;
  // Once per last message shown: a failed mark puts the dot back, and "Mark as unread" sets it,
  // neither of which may be undone at once.
  const marked = useRef<string | null | undefined>(undefined);
  const lastId = chat?.lastMessage?.id ?? null;
  // Shown again later: a chat marked unread meanwhile is read on that visit.
  useEffect(() => {
    if (!active) marked.current = undefined;
  }, [active]);
  useEffect(() => {
    if (!ready || !active || !focused || !chat || marked.current === lastId) return;
    // Seen read or unread: either way, marking it unread now keeps it unread.
    marked.current = lastId;
    if (chat.unread) void markRead(chatId);
  }, [ready, active, focused, chat, lastId, chatId]);

  const members = chat ? membersLine(chat) : null;
  return (
    <div className="teams-page">
      <header className="teams-head">
        <div className="teams-head-text">
          <h1 className="teams-head-title" title={title}>{title}</h1>
          {members && members.short && <p className="teams-members" title={members.all}>{members.short}</p>}
        </div>
        <div className="teams-head-actions">
          {chat && !chat.unread && <button type="button" className="btn small" data-command="teams.markUnread" onClick={() => void markUnread(chatId)}>Mark as unread</button>}
          {chat?.webUrl && safeHref(chat.webUrl) && <ExternalLink href={chat.webUrl} className="btn small teams-open">Open in Teams ↗</ExternalLink>}
        </div>
      </header>
      <Messages data={data} />
      <ApprovalCards chatId={chatId} onSent={(m) => data.add([m])} locked={gated} />
      {!signedIn ? (
        <div className="teams-composer"><p className="notice">{computer.remote ? `Sign in to Teams on ${computer.name} to send messages.` : "Sign in to Teams to send messages."}</p></div>
      ) : gated ? (
        <div className="teams-composer teams-fallback">
          <p className="notice">This chat is in Teams on {inSentence(computer.name)}, not on the computer this window shows.</p>
          <button type="button" className="btn tonal small" onClick={() => setChosen(true)}>Send from {inSentence(computer.name)}</button>
        </div>
      ) : (
        <Composer title={title} onSend={data.send} />
      )}
    </div>
  );
}

function Messages({ data }: { data: ReturnType<typeof useChat> }) {
  const listRef = useRef<HTMLDivElement>(null);
  const near = useRef(true);
  const prev = useRef<{ first: string | null; last: string | null; height: number; count: number }>({ first: null, last: null, height: 0, count: 0 });
  const [fresh, setFresh] = useState(false);
  const { messages, pending } = data;

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const first = messages[0]?.id ?? null;
    const last = pending.length ? `p:${pending[pending.length - 1].clientId}` : (messages[messages.length - 1]?.id ?? null);
    const p = prev.current;
    if (p.count === 0) el.scrollTop = el.scrollHeight;
    else if (first !== p.first && last === p.last) el.scrollTop += el.scrollHeight - p.height; // older page above: stay put
    else if (last !== p.last) {
      if (near.current || last?.startsWith("p:")) el.scrollTop = el.scrollHeight;
      else setFresh(true);
    }
    prev.current = { first, last, height: el.scrollHeight, count: messages.length + pending.length };
  }, [messages, pending]);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    near.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
    if (near.current) setFresh(false);
  };

  let body: ReactNode;
  if (data.loading && messages.length === 0) body = <BubbleSkeleton />;
  else if (data.error && messages.length === 0) {
    body = (
      <p className="notice error teams-load-error" role="alert">
        <span>Couldn't load messages: {data.error}</span>
        <button type="button" className="btn text small" onClick={data.reload}>Retry</button>
      </p>
    );
  } else {
    body = (
      <>
        <OlderControl data={data} />
        {messages.length === 0 && pending.length === 0 && <p className="teams-sys">No messages yet. Say hello.</p>}
        {messages.map((m, i) => (
          <Fragment key={m.id}>
            {(i === 0 || !sameDay(messages[i - 1].at, m.at)) && <DaySeparator at={m.at} />}
            <Message m={m} first={startsGroup(messages[i - 1], m)} />
          </Fragment>
        ))}
        {pending.map((p) => <PendingMessage key={p.clientId} p={p} retry={data.retry} discard={data.discard} />)}
      </>
    );
  }
  return (
    <div className="teams-msgs-wrap">
      <div ref={listRef} className="teams-msgs" role="log" aria-live="polite" aria-label="Messages" tabIndex={0} onScroll={onScroll}>
        <div className="teams-msgs-inner">{body}</div>
      </div>
      {fresh && (
        <button type="button" className="btn tonal small teams-jump" onClick={() => {
          const el = listRef.current;
          if (el) el.scrollTop = el.scrollHeight;
          setFresh(false);
        }}>↓ New messages</button>
      )}
    </div>
  );
}

function OlderControl({ data }: { data: ReturnType<typeof useChat> }) {
  if (data.older === "failed") {
    return (
      <p className="notice error teams-older" role="alert">
        <span>Couldn't load older messages</span>
        <button type="button" className="btn text small" onClick={data.loadOlder}>Retry</button>
      </p>
    );
  }
  if (!data.hasOlder) return data.messages.length ? <p className="teams-sys">Start of conversation</p> : null;
  const busy = data.older === "busy";
  return (
    <div className="teams-older">
      <button type="button" className="btn text small" disabled={busy} aria-busy={busy} onClick={data.loadOlder}>
        {busy ? <><span className="teams-spinner" aria-hidden /> Loading…</> : "↑ Load older messages"}
      </button>
    </div>
  );
}

function DaySeparator({ at }: { at: string }) {
  return <div className="teams-day" role="separator"><span>{dayLabel(at)}</span></div>;
}

function Message({ m, first }: { m: TeamsMessage; first: boolean }) {
  if (m.kind === "system") return <p className="teams-sys">· {m.text || "Chat event"} ·</p>;
  const time = (
    <span className="teams-time" title={exactTime(m.at)}>
      {clock(m.at)}
      {m.editedAt && !m.deleted && <span className="teams-edited"> (edited)</span>}
    </span>
  );
  const name = m.from?.name ?? "Unknown";
  return (
    <div className={clsx("teams-msg", m.mine && "teams-msg-own", first && "teams-first")}>
      {!m.mine && (first ? <PersonAvatar name={name} toneKey={m.from?.id} className="teams-msg-avatar" /> : <span className="teams-msg-gutter" />)}
      <div className="teams-msg-main">
        {first && (
          <div className="teams-msg-head">
            {!m.mine && <span className="teams-sender">{name}</span>}
            {time}
            {m.importance !== "normal" && <span className="teams-importance">{m.importance === "urgent" ? "Urgent" : "Important"}</span>}
          </div>
        )}
        <div className="teams-bubble-row">
          {!first && <span className="teams-hover-time">{time}</span>}
          <div className={clsx("teams-bubble", m.deleted && "teams-deleted")}>
            {m.deleted ? "This message was deleted" : <Body m={m} />}
          </div>
        </div>
        {!m.deleted && m.attachments.length > 0 && <Attachments items={m.attachments} />}
        {m.agentSend && <AgentLabel send={m.agentSend} />}
      </div>
    </div>
  );
}

function Body({ m }: { m: TeamsMessage }) {
  const html = m.body.contentType === "html";
  const nodes = renderBody(m.body.content, html);
  const empty = Array.isArray(nodes) ? nodes.length === 0 : !nodes;
  if (empty) return <div className="teams-body teams-text">{m.text}</div>;
  return <div className={clsx("teams-body", !html && "teams-text")}>{nodes}</div>;
}

function Attachments({ items }: { items: MessageAttachment[] }) {
  const shown = items.filter((a) => a.contentType !== "messageReference" && (a.name || a.url));
  if (shown.length === 0) return null;
  return (
    <div className="teams-files">
      {shown.map((a) => {
        const href = safeHref(a.url);
        const label = <><span aria-hidden>📎</span> {a.name ?? "Attachment"}</>;
        return href ? (
          <ExternalLink key={a.id} href={href} className="chip teams-file" title={`Open ${a.name ?? "the attachment"}`}>{label}</ExternalLink>
        ) : (
          <span key={a.id} className="chip teams-file">{label}</span>
        );
      })}
    </div>
  );
}

/**
 * "sent by an agent · <session title> · approved by you": the title selects that session while it
 * is still there; "auto" when the setting let it send without asking.
 */
export function AgentLabel({ send }: { send: AgentSend }) {
  const session = useSessionName(send.sessionId);
  const how = send.approval === "user" ? "approved by you" : send.approval === "setting" ? "sent without asking (setting)" : null;
  return (
    <div className={clsx("teams-agent", session.provider && `teams-agent-${session.provider}`)}>
      <svg className="teams-agent-glyph" width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4z" />
      </svg>
      <span>sent by an agent ·</span>
      {session.known ? (
        <button type="button" className="teams-agent-session" title={`Select session “${session.title}”`} onClick={() => useStore.getState().select(send.sessionId)}>{session.title}</button>
      ) : (
        <span className="teams-agent-session teams-agent-gone" title={`Session ${send.sessionId}`}>{session.title}</span>
      )}
      {how && <span>· {how}</span>}
    </div>
  );
}

function PendingMessage({ p, retry, discard }: { p: Pending; retry: (id: string) => void; discard: (id: string) => void }) {
  const failed = p.state === "failed";
  return (
    <div className={clsx("teams-msg teams-msg-own teams-first teams-pending", failed && "teams-failed")}>
      <div className="teams-msg-main">
        <div className="teams-msg-head">
          {failed ? <span className="teams-time">Not sent</span> : <span className="teams-time"><span className="teams-spinner teams-spinner-s" aria-hidden /> Sending…</span>}
        </div>
        <div className="teams-bubble-row">
          <div className="teams-bubble"><div className="teams-body teams-text">{p.text}</div></div>
        </div>
        {failed && (
          <p className="teams-fail" role="alert">
            <span>Not sent — {p.error}</span>
            <button type="button" className="teams-link-btn" onClick={() => retry(p.clientId)}>Retry</button>
            <span aria-hidden>·</span>
            <button type="button" className="teams-link-btn" onClick={() => discard(p.clientId)}>Discard</button>
          </p>
        )}
      </div>
    </div>
  );
}

function BubbleSkeleton() {
  return (
    <div className="teams-msgs-skel" aria-hidden>
      {Array.from({ length: 6 }, (_, i) => <span key={i} className={clsx("teams-skel-bubble", i % 2 === 1 && "teams-skel-own")} />)}
    </div>
  );
}
