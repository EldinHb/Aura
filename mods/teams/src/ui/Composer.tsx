// The message box under a chat: Enter sends, Shift+Enter starts a new line, the box grows up to
// 200px. The text leaves the box as soon as it is handed to `onSend`; a failed message stays
// in the list with Retry, so nothing typed is lost.
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { sentLength } from "./format";

/** The daemon half's limit on a message's HTML (MAX_TEXT in daemon/teams.ts). */
export const MAX_SEND = 20_000;

export function Composer({ title, onSend }: { title: string; onSend: (text: string) => void }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const length = sentLength(text);
  const over = length > MAX_SEND;
  const can = text.trim().length > 0 && !over;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const send = () => {
    if (!can) return;
    onSend(text.trim());
    setText("");
    ref.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.altKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    send();
  };
  return (
    <form className="teams-composer" onSubmit={(e) => {
      e.preventDefault();
      send();
    }}>
      <div className="teams-composer-row">
        <textarea ref={ref} rows={1} value={text} placeholder={`Message ${title}…`} aria-label={`Message ${title}`} aria-describedby={hintId}
          aria-invalid={over} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} />
        <button type="submit" className="btn primary teams-send" aria-label="Send" title="Send" disabled={!can}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M2 2.5 14.5 8 2 13.5l1.6-4.7L10 8 3.6 7.2z" />
          </svg>
        </button>
      </div>
      <div id={hintId} className="teams-composer-foot">
        <span className="teams-hint">Enter to send · Shift+Enter for a new line</span>
        {length >= MAX_SEND * 0.9 && (
          <span className={clsx("teams-count", over && "teams-count-over")} role={over ? "alert" : undefined}>
            {over ? `Too long: ${length.toLocaleString()} / ${MAX_SEND.toLocaleString()}` : `${length.toLocaleString()} / ${MAX_SEND.toLocaleString()}`}
          </span>
        )}
      </div>
    </form>
  );
}
