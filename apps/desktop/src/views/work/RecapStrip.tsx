import type { Recap, RecapEntry } from "../../gen";
import { formatKeys } from "../../lib/keymap";
import { isMac } from "../../lib/platform";
import { runCommand } from "../../lib/commands";
import { dismissComeback, useRecap } from "../../state/recap";
import { useStore } from "../../state/store";
import { isFailure, whenText } from "../../state/work";

type Count = { key: string; n: number; word: string; ids: string[]; title?: string };

/** The strip's counts, each with the leaders it stands for. */
export function recapCounts(r: Recap): Count[] {
  const ids = (pick: (e: RecapEntry) => boolean) => r.entries.filter(pick).map((e) => e.session_id);
  const merged = r.entries.filter((e) => e.reason.kind === "merged");
  return [
    { key: "needs_you", n: r.needs_you, word: "need you", ids: ids((e) => e.to === "needs_you") },
    { key: "review", n: r.review, word: "ready", ids: ids((e) => e.to === "review") },
    { key: "merged", n: r.merged, word: "merged", ids: merged.map((e) => e.session_id), title: merged.map((e) => (e.reason.kind === "merged" ? `#${e.reason.pr.number}` : "")).join(", ") },
    { key: "done", n: r.done - r.merged, word: "done", ids: ids((e) => e.to === "done" && e.reason.kind !== "merged") },
    { key: "failed", n: r.failed, word: "failed", ids: ids((e) => e.to === "needs_you" && isFailure(e.reason)) },
  ].filter((c) => c.n > 0);
}

/** "2 on other computers: on the Desk", when some of a count's sessions are not on the computer shown. */
function elsewhereNote(ids: string[], computerOf: Record<string, string>): string {
  const n = ids.filter((id) => computerOf[id]).length;
  return n ? `${n} on ${n === 1 ? "another computer" : "other computers"}: on the Desk` : "";
}

/**
 * "Since 08:15 · 2 need you · 3 ready · 1 merged · 1 failed [Review ⌘J] [×]"
 * at the top of the session list after 30 minutes away (spec §4.6). Its counts
 * stay as they were when it opened; each one shows only its sessions in the
 * list. × or Esc dismisses it.
 */
export function RecapStrip() {
  const shown = useRecap((s) => s.shown);
  const only = useStore((s) => s.sidebarOnly);
  if (shown?.kind !== "strip") return null;
  const r = shown.recap;
  const counts = recapCounts(r);
  const close = () => {
    dismissComeback();
    if (useStore.getState().sidebarOnly) useStore.getState().setSidebarOnly(null);
  };
  return (
    <div
      className="recap-strip"
      role="status"
      aria-label={`Since ${whenText(r.since)}: ${counts.map((c) => `${c.n} ${c.word}`).join(", ")}`}
      data-keynav
      data-own-escape
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <span className="recap-since">Since {whenText(r.since)}</span>
      {counts.map((c) => {
        const on = only?.label === c.key;
        return (
          <button
            key={c.key}
            type="button"
            className="chip linkish"
            data-hint
            aria-pressed={on}
            title={[c.title ? `Merged: ${c.title}` : `Show only these in the list`, elsewhereNote(c.ids, shown.computerOf)].filter(Boolean).join(" · ")}
            onClick={() => useStore.getState().setSidebarOnly(on ? null : { label: c.key, ids: c.ids.filter((id) => !shown.computerOf[id]) })}
          >
            {c.n} {c.word}
          </button>
        );
      })}
      <span className="spacer" />
      <button type="button" className="btn small text" data-command="work.next" onClick={() => void runCommand("work.next")}>
        Review <kbd>{formatKeys(isMac ? "cmd+j" : "ctrl+shift+j", isMac)}</kbd>
      </button>
      <button type="button" className="btn small text" data-hint aria-label="Dismiss the recap" title="Dismiss (Esc)" onClick={close}>×</button>
    </div>
  );
}
