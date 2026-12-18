import { useEffect, useState } from "react";
import type { BaseStatus } from "../gen";
import { GIT_POLL } from "../state/branchStatus";
import { LOCAL, useStore } from "../state/store";

export function SessionBaseStatus({ id }: { id: string }) {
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
