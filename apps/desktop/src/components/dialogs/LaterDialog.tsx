import { useMemo, useState } from "react";
import { KeyList, Modal, useListNav } from "../Modal";
import { useStore } from "../../state/store";
import { whenText } from "../../state/work";
import { bringBackWork, laterWork } from "../../state/workQueue";

/** A Later choice: a time, or null for "until I bring it back". */
export type LaterChoice = { id: string; label: string; until: Date | null };

const at = (d: Date, days: number, hour: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, hour, 0, 0, 0);

/**
 * The Later menu's times from `now` (spec §4.7): in an hour, this evening
 * (until 17:00), tomorrow and next Monday at 09:00, and until brought back.
 */
export function laterChoices(now: Date): LaterChoice[] {
  const out: LaterChoice[] = [{ id: "hour", label: "In 1 hour", until: new Date(now.getTime() + 3_600_000) }];
  if (now.getHours() < 17) out.push({ id: "evening", label: "This evening (18:00)", until: at(now, 0, 18) });
  out.push({ id: "tomorrow", label: "Tomorrow 09:00", until: at(now, 1, 9) });
  // Monday after today: 1–7 days ahead.
  out.push({ id: "monday", label: "Next Monday 09:00", until: at(now, ((8 - now.getDay()) % 7) || 7, 9) });
  out.push({ id: "forever", label: "Until I bring it back", until: null });
  return out;
}

/** A `datetime-local` value for `d`, in local time. */
function localInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Later ▾ (z): park the session until a time, or bring a parked one back.
 * The list is keyboard-first (↑↓, 1–9, Enter); "Pick…" shows a date and time
 * field that refuses a time in the past.
 */
export function LaterDialog({ sessionId }: { sessionId: string }) {
  const session = useStore((s) => s.sessions[sessionId]);
  const closeDialog = useStore((s) => s.closeDialog);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState(() => localInput(new Date(Date.now() + 2 * 3_600_000)));
  const [error, setError] = useState<string | null>(null);
  const choices = useMemo(() => laterChoices(new Date()), []);
  const parked = !!session?.later;
  const items = [
    ...(parked ? [{ id: "back", label: "Bring back now" }] : []),
    ...choices.map((c) => ({ id: c.id, label: c.label })),
    { id: "pick", label: "Pick…" },
  ];
  const run = (i: number) => {
    const it = items[i];
    if (!it) return;
    if (it.id === "pick") {
      setPicking(true);
      return;
    }
    closeDialog();
    if (it.id === "back") void bringBackWork(sessionId);
    else void laterWork(sessionId, choices.find((c) => c.id === it.id)!.until);
  };
  const nav = useListNav(items.length, run);
  const pick = () => {
    const d = new Date(picked);
    if (Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) {
      setError("Pick a time in the future.");
      return;
    }
    closeDialog();
    void laterWork(sessionId, d);
  };
  if (!session) return null;
  return (
    <Modal title={`Later · ${session.title}`} width={420} onKeyDown={(e) => (picking ? undefined : nav.onKeyDown(e))} onSubmit={picking ? pick : undefined}>
      {session.later && <p className="dim later-now">{session.later.until ? `Back ${whenText(session.later.until)}.` : "Parked until you bring it back."}</p>}
      {picking ? (
        <form
          className="later-pick"
          onSubmit={(e) => {
            e.preventDefault();
            pick();
          }}
        >
          <label htmlFor="later-pick">Back at</label>
          <input id="later-pick" type="datetime-local" data-autofocus value={picked} onChange={(e) => (setPicked(e.target.value), setError(null))} aria-invalid={!!error} aria-describedby={error ? "later-pick-error" : undefined} />
          {error && <span id="later-pick-error" className="err-text" role="alert">{error}</span>}
          <div className="row-controls">
            <button type="submit" className="btn small primary" data-hint>Park</button>
            <button type="button" className="btn small" data-hint onClick={() => setPicking(false)}>Back</button>
          </div>
        </form>
      ) : (
        <KeyList
          items={items.map((it) => {
            const c = choices.find((x) => x.id === it.id);
            return { id: it.id, command: "work.later", render: <><span className="grow">{it.label}</span>{c?.until && <span className="dim">{whenText(c.until.toISOString())}</span>}</> };
          })}
          index={nav.index}
          onSelect={nav.setIndex}
          onActivate={run}
        />
      )}
    </Modal>
  );
}
