// "Teams" in the sidebar: the sign-in while signed out, then the chats, newest activity first,
// unread ones with a dot and a bold title. Aura draws the heading (the section's `title`); the
// unread count is the first line under it, as the heading has no place for a badge.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import type { SidebarSectionProps } from "@aura/mod-sdk/ui";
import { ExternalLink, exactTime, relTime, timeAgo, useListNav } from "@aura/host";
import type { ChatSummary } from "../shared/types";
import { ChatAvatar } from "./Avatar";
import { getCtx } from "./ctx";
import { useComputer } from "./computer";
import { previewOf } from "./format";
import { cancelSignIn, completeSignIn, load, message, openChat, refresh, signIn, toggleRead, unreadChats, useTeams } from "./store";

/** Rows shown while the list is folded. */
export const FOLDED_ROWS = 8;
/** `ctx.storage` key: whether the list shows every chat. */
export const EXPANDED_KEY = "expanded";

export function TeamsSection({ focused }: Partial<SidebarSectionProps>) {
  const status = useTeams((s) => s.status);
  const loadError = useTeams((s) => s.loadError);
  const authError = useTeams((s) => s.authError);
  const computer = useComputer();
  if (!status) {
    if (loadError) return <section className="teams-section" aria-label="Teams"><LoadFailed reason={loadError} retry={() => void load()} /></section>;
    return <section className="teams-section" aria-label="Teams" aria-busy><Skeleton /></section>;
  }
  let body;
  // Teams on a paired computer: its set-up and sign-in are there.
  if (computer.remote && (status.state === "unconfigured" || status.state === "signedOut" || status.state === "signingIn")) {
    return (
      <section className="teams-section" aria-label="Teams">
        <OnHost name={computer.name} state={status.state} reason={status.state === "unconfigured" ? status.error : authError ?? (status.errorKind === "auth" ? status.error : null)} />
      </section>
    );
  }
  switch (status.state) {
    case "unconfigured":
      body = (
        <div className="teams-pad">
          <p className="notice error teams-note" role="alert">{status.error ?? "Teams is not set up."}</p>
          {!/README/.test(status.error ?? "") && <p className="teams-hint">Set it up as the Teams mod's README describes (Setup), then restart Aura's background service.</p>}
        </div>
      );
      break;
    case "signedOut":
      body = <SignedOut reason={authError ?? (status.errorKind === "auth" ? status.error : null)} />;
      break;
    case "signingIn":
      body = <SigningIn />;
      break;
    case "connecting":
    case "signedIn":
      body = <Chats focused={!!focused} />;
      break;
  }
  return <section className="teams-section" aria-label="Teams">{body}</section>;
}

/** Teams on a paired computer that is not signed in: say where to do it. */
function OnHost({ name, state, reason }: { name: string; state: "unconfigured" | "signedOut" | "signingIn"; reason: string | null }) {
  const what =
    state === "unconfigured"
      ? `Teams is not set up on ${name}. Set it up there, as the Teams mod's README describes.`
      : state === "signingIn"
        ? `Signing in to Teams on ${name}… finish it there.`
        : `Sign in to Teams on ${name}. Its chats then show here.`;
  return (
    <div className="teams-pad">
      <p className="teams-desc" role="status">{what}</p>
      {reason && <p className="teams-reason">{reason}</p>}
    </div>
  );
}

function LoadFailed({ reason, retry }: { reason: string; retry: () => void }) {
  return (
    <div className="teams-pad">
      <p className="notice error teams-note" role="alert">
        <span className="teams-grow">Couldn't load chats</span>
        <button type="button" className="btn text small" onClick={retry}>Retry</button>
      </p>
      <p className="teams-reason">{reason}</p>
    </div>
  );
}

function SignedOut({ reason }: { reason: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await signIn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="teams-pad">
      <p className="teams-desc">See and answer your Teams chats here.</p>
      {(error ?? reason) && <p className="err-text teams-reason-err" role="alert">{error ?? reason}</p>}
      <button type="button" className="btn tonal small" data-command="teams.signIn" disabled={busy} onClick={() => void start()}>Sign in to Teams</button>
    </div>
  );
}

function SigningIn() {
  const start = useTeams((s) => s.signIn);
  // Without a listener the browser cannot come back by itself: the address has to be pasted.
  const [pasting, setPasting] = useState(start ? !start.listening : false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const errorId = useId();
  useEffect(() => {
    if (start && !start.listening) setPasting(true);
  }, [start]);
  const submit = async () => {
    const value = url.trim();
    if (!value) return;
    // Not an address the browser came back to at all: say so without asking the daemon half.
    if (!looksLikeRedirect(value)) {
      setError("That is not the redirect URL from the browser.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await completeSignIn(value);
    } catch (e) {
      // The daemon half says what is wrong with it (another sign-in attempt's, expired, refused …).
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const cancel = () => void cancelSignIn().catch((e) => getCtx()?.toast(`Could not cancel the sign-in: ${message(e)}`, "warn"));
  return (
    <div className="teams-pad">
      <p className="teams-signing" role="status">
        <span className="dot info pulse" aria-hidden />
        <span>{start && !start.listening ? "Sign in in your browser, then paste the address it ends on" : "Signing in… finish in your browser"}</span>
      </p>
      {pasting ? (
        <form className="teams-paste" onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}>
          <label htmlFor={inputId}>Address the browser ended on</label>
          <input id={inputId} className="teams-input" value={url} placeholder={`${start?.redirectUri ?? "http://localhost:…"}/?code=…`} autoComplete="off" spellCheck={false}
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined} onChange={(e) => setUrl(e.target.value)} />
          {error && <p id={errorId} className="err-text teams-reason-err" role="alert">{error}</p>}
          <div className="teams-actions">
            <button type="submit" className="btn primary small" disabled={busy || !url.trim()}>Continue</button>
            <button type="button" className="btn text small" onClick={cancel}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="teams-actions">
          <button type="button" className="btn text small" onClick={() => setPasting(true)}>Paste redirect URL instead</button>
          <button type="button" className="btn text small" onClick={cancel}>Cancel</button>
        </div>
      )}
    </div>
  );
}

/** An http(s) address with the `code` or `error` Microsoft sends the browser back with. */
export function looksLikeRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && (url.searchParams.has("code") || url.searchParams.has("error"));
  } catch {
    return false;
  }
}

function Skeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="teams-list" aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="teams-skel">
          <span className="teams-skel-avatar" />
          <span className="teams-skel-lines"><span className="teams-skel-bar" /><span className="teams-skel-bar teams-skel-short" /></span>
        </div>
      ))}
    </div>
  );
}

/** Title and member names hold every word of the filter, case-insensitive. */
export function matches(chat: ChatSummary, filter: string): boolean {
  const hay = `${chat.title} ${chat.members.map((m) => m.displayName).join(" ")}`.toLowerCase();
  return filter.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function Chats({ focused }: { focused: boolean }) {
  const status = useTeams((s) => s.status)!;
  const chats = useTeams((s) => s.chats);
  const loaded = useTeams((s) => s.loaded);
  const loadError = useTeams((s) => s.loadError);
  const activeChatId = useTeams((s) => s.activeChatId);
  const [expanded, setExpandedRaw] = useState(() => getCtx()?.storage.get<boolean>(EXPANDED_KEY) === true);
  const [filter, setFilter] = useState("");
  const [listFocused, setListFocused] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const setExpanded = (v: boolean) => {
    setExpandedRaw(v);
    getCtx()?.storage.set(EXPANDED_KEY, v);
    if (!v) setFilter("");
  };
  const rows = useMemo(() => (expanded ? chats.filter((c) => matches(c, filter)) : chats.slice(0, FOLDED_ROWS)), [chats, expanded, filter]);
  const open = (i: number, own = false) => {
    const chat = rows[i];
    if (chat) openChat(chat.id, own);
  };
  const nav = useListNav(rows.length, (i: number) => open(i));
  const unread = unreadChats(chats).length;
  const flashes = useFlashes(chats);

  if (!loaded && loadError) return <LoadFailed reason={loadError} retry={() => void refresh()} />;
  if (!loaded) return <><StatusNotice /><Skeleton /></>;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey) return;
    const chat = rows[nav.index];
    if (e.key === "Enter" && (e.shiftKey || e.metaKey || e.ctrlKey)) {
      if (chat) openChat(chat.id, true);
    } else if (e.metaKey || e.ctrlKey) {
      return;
    } else if (e.key === "/") {
      if (!expanded) setExpanded(true);
      requestAnimationFrame(() => filterRef.current?.focus());
    } else if (e.key === "r") {
      void refresh();
    } else if (e.key === "m") {
      if (chat) toggleRead(chat.id);
    } else {
      nav.onKeyDown(e);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const optionId = (i: number) => `${listId}-${i}`;
  return (
    <>
      <StatusNotice />
      <WaitingLine />
      {unread > 0 && <p className="teams-summary">{unread} unread</p>}
      {expanded && chats.length > 0 && (
        <div className="teams-filter">
          <input ref={filterRef} className="teams-input" type="search" value={filter} placeholder="Filter chats…" aria-label="Filter chats" aria-controls={listId}
            onChange={(e) => {
              setFilter(e.target.value);
              nav.setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                if (filter) setFilter("");
                else listRef.current?.focus();
              } else if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                listRef.current?.focus();
                if (e.key === "Enter" && rows.length) open(nav.index);
              }
            }} />
        </div>
      )}
      {chats.length === 0 ? (
        <p className="notice teams-empty">
          No chats yet. Start one in <ExternalLink href="https://teams.microsoft.com/">Teams</ExternalLink>.
        </p>
      ) : rows.length === 0 ? (
        <p className="notice teams-empty" role="status">No chats match “{filter}”</p>
      ) : (
        <div ref={listRef} id={listId} className={clsx("teams-list", expanded && "teams-list-all")} role="listbox" aria-label="Teams chats" tabIndex={0} data-keynav
          aria-activedescendant={rows.length ? optionId(nav.index) : undefined}
          onFocus={() => setListFocused(true)} onBlur={() => setListFocused(false)} onKeyDown={onKeyDown}>
          {rows.map((chat, i) => (
            <ChatRow key={chat.id} id={optionId(i)} chat={chat} meId={status.user?.id ?? null} selected={chat.id === activeChatId}
              cursor={focused && listFocused && i === nav.index} flash={flashes.has(chat.id) ? chat.lastMessage?.id ?? null : null}
              onOpen={(own) => {
                nav.setIndex(i);
                open(i, own);
              }} />
          ))}
        </div>
      )}
      {chats.length > FOLDED_ROWS && (
        <button type="button" className="teams-more" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `Show all (${chats.length})`}
        </button>
      )}
    </>
  );
}

/** "2 agent messages waiting for approval": opens the chat of the oldest. */
function WaitingLine() {
  const requests = useTeams((s) => s.requests);
  if (requests.length === 0) return null;
  const first = requests[0];
  const n = requests.length;
  return (
    <button type="button" className="teams-waiting" title={`Open “${first.chatTitle}” to approve or reject`} onClick={() => openChat(first.chatId)}>
      <span className="dot warn" aria-hidden />
      {n} agent message{n === 1 ? "" : "s"} waiting for approval
    </button>
  );
}

/** A line under the heading when the list is not up to date: throttled, offline, signed out elsewhere. */
function StatusNotice() {
  const status = useTeams((s) => s.status)!;
  const lastSync = useTeams((s) => s.lastSync);
  const loadError = useTeams((s) => s.loadError);
  const refreshing = useTeams((s) => s.refreshing);
  const retry = useRetryIn(status.retryAt);
  const computer = useComputer();
  if (status.state === "connecting") return <p className="notice teams-note teams-pad" role="status"><span className="dot info pulse" aria-hidden /> Connecting to Teams…</p>;
  if (status.errorKind === "rateLimited") {
    return <p className="notice warn teams-note teams-pad" role="status">Teams is slowing us down — {retry}</p>;
  }
  if (status.errorKind === "network" || status.errorKind === "system") {
    return (
      <div className="teams-pad">
        <p className="notice warn teams-note" role="status">
          <span className="teams-grow">{status.errorKind === "network" ? "Offline" : "Not updating"}{lastSync ? ` — showing chats from ${timeAgo(lastSync)}` : ""} · {retry}</span>
          <button type="button" className="btn text small" disabled={refreshing} onClick={() => void refresh()}>Retry</button>
        </p>
        {status.error && <p className="teams-reason">{status.error}</p>}
      </div>
    );
  }
  if (status.errorKind === "auth") {
    return (
      <div className="teams-pad">
        <p className="notice error teams-note" role="alert">{status.error ?? "The sign-in expired."}</p>
        {computer.remote ? <p className="teams-hint">Sign in again on {computer.name}.</p> : <button type="button" className="btn tonal small" onClick={() => void signIn().catch((e) => getCtx()?.toast(message(e), "error"))}>Sign in again</button>}
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="teams-pad">
        <p className="notice error teams-note" role="alert">
          <span className="teams-grow">Couldn't load chats</span>
          <button type="button" className="btn text small" disabled={refreshing} onClick={() => void refresh()}>Retry</button>
        </p>
        <p className="teams-reason">{loadError}</p>
      </div>
    );
  }
  return null;
}

/** "retrying in 23 s", counting down to `retryAt`; "retrying now" once it is due or unknown. */
export function useRetryIn(retryAt: string | null): string {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!retryAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  const at = retryAt ? Date.parse(retryAt) : NaN;
  if (Number.isNaN(at)) return "retrying by itself";
  const s = Math.ceil((at - now) / 1000);
  if (s <= 0) return "retrying now";
  return s < 120 ? `retrying in ${s} s` : `retrying in ${Math.ceil(s / 60)} min`;
}

/** Chats whose last message changed since the list was first drawn (a short highlight). */
function useFlashes(chats: ChatSummary[]): Set<string> {
  const seen = useRef<Map<string, string | null> | null>(null);
  const flashed = useRef(new Set<string>());
  if (seen.current === null) {
    seen.current = new Map(chats.map((c) => [c.id, c.lastMessage?.id ?? null]));
  } else {
    for (const c of chats) {
      const id = c.lastMessage?.id ?? null;
      if (seen.current.has(c.id) && seen.current.get(c.id) !== id) flashed.current.add(c.id);
      seen.current.set(c.id, id);
    }
  }
  return flashed.current;
}

function ChatRow({ id, chat, meId, selected, cursor, flash, onOpen }: {
  id: string; chat: ChatSummary; meId: string | null; selected: boolean; cursor: boolean; flash: string | null; onOpen: (own: boolean) => void;
}) {
  const p = previewOf(chat, meId);
  const preview = `${p.who ? `${p.who}: ` : ""}${p.text}`;
  const at = chat.lastMessage?.at;
  return (
    <div id={id} role="option" aria-selected={selected} className={clsx("teams-row", chat.unread && "teams-unread", selected && "selected", cursor && "cursor")}
      aria-label={`${chat.title}${chat.unread ? ", unread" : ""}, ${preview}`}
      onClick={(e) => onOpen(e.metaKey || e.ctrlKey || e.shiftKey)}>
      {flash && <span key={flash} className="teams-flash" aria-hidden />}
      <ChatAvatar chat={chat} />
      <div className="teams-row-body">
        <div className="teams-title-line">
          {chat.unread && <span className="teams-unread-dot" aria-hidden />}
          <span className="teams-title">{chat.title}</span>
          {at && <span className="teams-age" title={exactTime(at)}>{relTime(at)}</span>}
        </div>
        <div className="teams-preview">
          {p.who && <span className="teams-who">{p.who}: </span>}
          <span className={clsx(p.placeholder && "teams-placeholder")}>{p.text}</span>
        </div>
      </div>
    </div>
  );
}
