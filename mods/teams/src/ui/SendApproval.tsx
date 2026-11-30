// Agents' messages waiting for the user (setting `agentSending` "ask"): a card above the chat's
// composer per request, with the exact text as plain text, the session that asked, and how long
// it still waits. Approve and Reject only act on a click or on their own key press: nothing in
// the composer (Enter included) reaches them.
import { useEffect, useState } from "react";
import { shortId, useStore } from "@aura/host";
import type { SendRequest, TeamsMessage } from "../shared/types";
import { approveSend, message, rejectSend, useTeams } from "./store";

/** The session's title while it is still in Aura, else a short id. */
export function useSessionName(sessionId: string): { title: string; provider: string | null; known: boolean } {
  const session = useStore((s: { sessions: Record<string, { title: string; provider?: string }> }) => s.sessions[sessionId]);
  return session ? { title: session.title, provider: session.provider ?? null, known: true } : { title: `session ${shortId(sessionId)}`, provider: null, known: false };
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** "4:32" until `expiresAt`; null once it has passed. */
export function timeLeft(expiresAt: string, now: number): string | null {
  const s = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  if (!(s > 0)) return null;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** `locked`: shown, but not answerable until the user chose this computer's Teams (a fallback view). */
export function ApprovalCards({ chatId, onSent, locked = false }: { chatId: string; onSent: (m: TeamsMessage) => void; locked?: boolean }) {
  const requests = useTeams((s) => s.requests).filter((r) => r.chatId === chatId);
  if (requests.length === 0) return null;
  return (
    <div className="teams-approvals" role="region" aria-label="Agent messages waiting for your approval">
      {requests.map((r) => <ApprovalCard key={r.id} request={r} onSent={onSent} locked={locked} />)}
    </div>
  );
}

function ApprovalCard({ request, onSent, locked }: { request: SendRequest; onSent: (m: TeamsMessage) => void; locked: boolean }) {
  const session = useSessionName(request.sessionId);
  const now = useNow(true);
  const left = timeLeft(request.expiresAt, now);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (what: "approve" | "reject") => {
    setBusy(what);
    setError(null);
    try {
      if (what === "approve") {
        const sent = await approveSend(request.id);
        if (sent) onSent(sent);
      } else await rejectSend(request.id);
    } catch (e) {
      setError(message(e));
      setBusy(null);
    }
  };
  return (
    <article className="teams-approval" aria-label={`${session.title} wants to send a message`}>
      <p className="teams-approval-head">
        {session.known ? (
          <button type="button" className="teams-agent-session" title={`Select session “${session.title}”`} onClick={() => useStore.getState().select(request.sessionId)}>{session.title}</button>
        ) : (
          <span className="teams-approval-who" title={`Session ${request.sessionId}`}>{session.title}</span>
        )}
        <span> wants to send:</span>
        <span className="teams-approval-left" role="timer" aria-live="off">{left ? `expires in ${left}` : "expired"}</span>
      </p>
      <div className="teams-approval-text teams-text">{request.text}</div>
      {error && <p className="teams-fail" role="alert">Not sent — {error}</p>}
      <div className="teams-approval-actions">
        <button type="button" className="btn primary small" disabled={busy !== null || !left || locked} onClick={() => void act("approve")}>
          {busy === "approve" ? "Sending…" : "Approve and send"}
        </button>
        <button type="button" className="btn text small" disabled={busy !== null || locked} onClick={() => void act("reject")}>
          {busy === "reject" ? "Rejecting…" : "Reject"}
        </button>
      </div>
    </article>
  );
}
