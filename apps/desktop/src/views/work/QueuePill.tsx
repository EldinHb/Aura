import { useEffect } from "react";
import { useStore } from "../../state/store";
import { QUEUE_LABEL, queuePosition } from "../../state/work";
import { goNext, selectWorkQueues, useQueueNav } from "../../state/workQueue";

/**
 * Where the user is in the review queue (spec §4.4): "Needs you · 2 of 5"
 * with ← → to step, or, just after acting, "Next: {title}" which Esc
 * cancels. Gone once the session shown leaves the queue it was opened from.
 */
export function QueuePill() {
  const pill = useQueueNav((s) => s.pill);
  const selectedId = useStore((s) => (s.modView ? null : s.selectedId));
  const queues = useStore((s) => selectWorkQueues(s));
  const sessions = useStore((s) => s.sessions);
  const pos = pill?.kind === "position" && pill.sessionId === selectedId ? queuePosition(queues, pill.sessionId) : null;
  const stale = pill?.kind === "position" && (!pos || pos.queue !== pill.queue);
  useEffect(() => {
    if (stale) useQueueNav.setState({ pill: null });
  }, [stale]);
  if (!pill) return null;
  if (pill.kind === "next") {
    return (
      <div className="queue-pill" role="status">
        <span>Next: {sessions[pill.to]?.title ?? "…"}</span>
        <span className="dim"><kbd>Esc</kbd> stay</span>
      </div>
    );
  }
  if (!pos) return null;
  return (
    <div className="queue-pill" role="group" aria-label={`${QUEUE_LABEL[pos.queue]}, ${pos.index + 1} of ${pos.total}`}>
      <button type="button" className="btn small text" data-command="work.queue-prev" aria-label="Previous in this queue" disabled={pos.total < 2} onClick={() => goNext(-1)}>←</button>
      <span>{QUEUE_LABEL[pos.queue]} · {pos.index + 1} of {pos.total}</span>
      <button type="button" className="btn small text" data-command="work.queue-next" aria-label="Next in this queue" disabled={pos.total < 2} onClick={() => goNext(1)}>→</button>
    </div>
  );
}
