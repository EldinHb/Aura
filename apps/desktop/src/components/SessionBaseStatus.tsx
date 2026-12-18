import { useEffect, useState } from "react";
import type { BaseStatus } from "../gen";
import { GIT_POLL } from "../state/branchStatus";
import { LOCAL, useStore } from "../state/store";

/** How often the chip fetches the session's base remote while it is shown; the daemon also keeps to this per repository. */
export const BASE_FETCH_INTERVAL = 10 * 60_000;

/** `opened`: set while the Inspector has just opened; the first chip to mount clears it and fetches right away. */
export function SessionBaseStatus({ id, opened }: { id: string; opened?: { current: boolean } }) {
  const client = useStore((s) => s.computer === LOCAL && s.connection === "open" ? s.client : null);
  const toast = useStore((s) => s.toast);
  const [status, setStatus] = useState<BaseStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client || busy) return;
    let active = true;
    let pending = false;
    const read = () => {
      if (pending) return;
      pending = true;
      void client.gitSessionBaseStatus(id)
        .then((next) => { if (active) setStatus(next); })
        .catch(() => { if (active) setStatus(null); })
        .finally(() => { pending = false; });
    };
    read();
    const timer = setInterval(read, GIT_POLL.selected);
    window.addEventListener("focus", read);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [client, id, busy]);

  // Fetch the base remote now and then, so the chip notices new commits by itself.
  useEffect(() => {
    if (!client) return;
    let active = true;
    const fetchBase = (justOpened: boolean) => {
      void client.gitFetchSessionBase(id, justOpened)
        .then((next) => { if (active) setStatus(next); })
        .catch(() => {});
    };
    const justOpened = !!opened?.current;
    if (opened) opened.current = false;
    fetchBase(justOpened);
    const timer = setInterval(() => fetchBase(false), BASE_FETCH_INTERVAL);
    return () => { active = false; clearInterval(timer); };
  }, [client, id, opened]);

  if (!client || !status?.behind) return null;
  const update = async () => {
    setBusy(true);
    try {
      setStatus(await client.gitUpdateSessionBase(id));
      toast("Session branch is up to date");
    } catch (err) {
      toast(String(err), "warn");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="session-base-status">
      <span className="chip warn">{status.behind} {status.behind === 1 ? "commit" : "commits"} behind {status.upstream}</span>
      <button type="button" className="btn small" data-hint disabled={busy} onClick={() => void update()}>
        {busy ? "Updating…" : "Update"}
      </button>
    </div>
  );
}
