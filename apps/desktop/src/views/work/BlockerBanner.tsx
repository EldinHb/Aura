import type { Session } from "../../gen";
import { reasonText } from "../../state/work";
import { dismissBlocker } from "../../state/workQueue";
import { setFocus } from "../../commands/core";

/**
 * What stopped the agent and needs the user (a failed turn, a crash, a usage
 * limit, an envelope): at the end of the transcript, where a notification or
 * the queue opens it. Dismiss clears it; a message continues the work.
 */
export function BlockerBanner({ session }: { session: Session }) {
  if (!session.blocker) return null;
  const text = reasonText(session) || "The agent stopped";
  return (
    <div className="card blocker-banner" data-work-card="blocker" tabIndex={-1} role="group" aria-label={`Needs you: ${text}`}>
      <div className="card-head">
        <span className="work-icon err" role="img" aria-label="Failed, needs you">!</span>
        <span className="blocker-text">{text}</span>
      </div>
      <div className="row-controls">
        <button type="button" className="btn small" data-command="focus.composer" onClick={() => setFocus("composer")}>Send a message to continue</button>
        <button type="button" className="btn small" data-command="work.dismiss" onClick={() => void dismissBlocker(session.id)}>Dismiss</button>
      </div>
    </div>
  );
}
