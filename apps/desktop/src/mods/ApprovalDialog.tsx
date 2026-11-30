/**
 * The one place a mod, a theme's CSS or a paired computer's mod window code is approved: a modal <dialog> in the
 * browser's top layer, attached to <body> and styled only by the protected
 * layer of protected.css, so no theme or mod stylesheet can hide, move or
 * relabel it. `aura mods approve` / `aura themes approve` (and the buttons in
 * Settings) only open it; a click on its Approve button grants.
 */
import { useEffect, useRef, useState } from "react";
import { isTauri } from "../lib/connection";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { selectLocalClient, useStore } from "../state/store";
import { refreshThemes, useThemes } from "../state/themes";
import { modsApi, syncMods, syncRemoteMods, useMods } from "./loader";
import { computerName, localName } from "../state/computers";
import { remotesApi } from "../lib/remoteComputers";
import { describePermissions } from "./permissions";

/**
 * `remote-mod`: let `computer`'s mod `id` run its window code here (docs/design/remote-mods.md §6).
 * It holds what the prompt shows, as it was when it opened: approving trusts exactly that hash.
 */
export type RemoteModOffer = { computer: string; id: string; sha256: string; name: string; version: string; source: string };
export type ApprovalPrompt = { kind: "mod" | "theme"; id: string } | ({ kind: "remote-mod" } & RemoteModOffer);

export const useApproval = create<{ prompt: ApprovalPrompt | null }>(() => ({ prompt: null }));

export function openApprovalPrompt(kind: "mod" | "theme", id: string) {
  useApproval.setState({ prompt: { kind, id } });
  if (kind === "mod") void syncMods();
  else void refreshThemes();
}

/** What computer `computer` offers of mod `id` while it waits for the user's trust, as the prompt shows it; null when it does not wait. */
function currentOffer(computer: string, id: string, remotes = useMods.getState().remotes): RemoteModOffer | null {
  const r = remotes[computer];
  const m = r?.mods.find((x) => x.id === id);
  const sha256 = r?.waiting[id];
  if (!m || !sha256) return null;
  return { computer, id, sha256, name: m.name, version: m.version, source: m.source };
}

function sameOffer(a: RemoteModOffer, b: RemoteModOffer | null): boolean {
  return !!b && a.computer === b.computer && a.id === b.id && a.sha256 === b.sha256 && a.name === b.name && a.version === b.version && a.source === b.source;
}

/** Ask whether computer `computer`'s mod `id` may run its window code in this window, as offered now. */
export function openRemoteModPrompt(computer: string, id: string) {
  const offer = currentOffer(computer, id);
  if (offer) useApproval.setState({ prompt: { kind: "remote-mod", ...offer } });
}

const SOURCE_LABEL: Record<string, string> = { bundled: "bundled mod", user: "user mod", dev: "development mod" };

const close = () => useApproval.setState({ prompt: null });

export function ApprovalDialog() {
  const prompt = useApproval((s) => s.prompt);
  const mod = useMods((s) => (prompt?.kind === "mod" ? s.mods.find((m) => m.id === prompt.id && !m.broken) : undefined));
  const theme = useThemes((s) => (prompt?.kind === "theme" ? s.themes.find((t) => t.id === prompt.id) : undefined));
  const remoteMod = prompt?.kind === "remote-mod" ? prompt : null;
  // The offer may change while the prompt is open (an update there, another hash): then the
  // prompt closes rather than trust code the user was not shown.
  const offerChanged = useMods((s) => (remoteMod ? !sameOffer(remoteMod, currentOffer(remoteMod.computer, remoteMod.id, s.remotes)) : false));
  const toast = useStore((s) => s.toast);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!remoteMod || !offerChanged) return;
    close();
    toast(`${computerName(remoteMod.computer)} changed what it offers of ${remoteMod.name}: review it again`, "warn");
  }, [remoteMod, offerChanged, toast]);
  const show = !!prompt && (!!mod || !!theme || (!!remoteMod && !offerChanged));
  // Whether this window may grant: it must have presented the window secret
  // its desktop shell gave the daemon (see lib/connection.ts). Not so when the
  // daemon was started by `aura` or by an earlier run of the app.
  const [isWindow, setIsWindow] = useState<boolean | null>(null);
  const [restarting, setRestarting] = useState(false);
  useEffect(() => {
    if (!show) return;
    // Trusting a remote's code is kept by this app's shell, not granted by the daemon.
    if (prompt?.kind === "remote-mod") return setIsWindow(true);
    setIsWindow(null);
    selectLocalClient(useStore.getState())
      ?.call<{ window: boolean }>("daemon.window_status", {})
      .then((s) => setIsWindow(!!s?.window))
      .catch(() => setIsWindow(false));
  }, [show, prompt?.kind, prompt?.id]);

  const restartService = async () => {
    setRestarting(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("restart_daemon");
      location.reload();
    } catch (e) {
      setRestarting(false);
      toast(String((e as Error)?.message ?? e), "error");
    }
  };

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (show && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    } else if (!show && d.open) {
      if (typeof d.close === "function") d.close();
      else d.removeAttribute("open");
    }
  }, [show]);

  const approve = async () => {
    if (!prompt) return;
    try {
      if (prompt.kind === "mod") {
        await modsApi.approve(prompt.id);
        await syncMods();
      } else if (prompt.kind === "remote-mod") {
        // Exactly the code shown, and only while it is still what is offered.
        if (!sameOffer(prompt, currentOffer(prompt.computer, prompt.id))) return close();
        await remotesApi.trustMod(prompt.computer, prompt.id, prompt.sha256);
        await syncRemoteMods(prompt.computer);
      } else {
        await selectLocalClient(useStore.getState())?.call("themes.approve", { id: prompt.id });
        await refreshThemes();
      }
      close();
    } catch (e) {
      toast(String((e as Error)?.message ?? e), "error");
    }
  };

  let body: React.ReactNode = null;
  if (show && mod) {
    body = (
      <>
        <h2>Approve the mod {mod.name}?</h2>
        <p>
          <strong>{mod.name}</strong> {mod.version}, from <code>{mod.dir}</code>, asks to:
        </p>
        <ul>
          {describePermissions(mod.permissions ?? {}).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
        {mod.hasUi && (
          <p>
            Its interface part runs inside Aura's window with Aura's own rights: it can see and change anything this window can. Approve only mods from
            people you trust.
          </p>
        )}
      </>
    );
  } else if (show && remoteMod) {
    const where = computerName(remoteMod.computer);
    body = (
      <>
        <h2>
          Load {remoteMod.name} from {where}?
        </h2>
        <p>
          {where} offers <strong>{remoteMod.name}</strong> {remoteMod.version} ({SOURCE_LABEL[remoteMod.source] ?? remoteMod.source}). Its window code will run in
          this app with this app's full rights, on {localName().replace(/^This/, "this")} too: it can see and change anything this window can, here and on
          your other computers.
        </p>
        <p>
          Its background part, sign-ins and data stay on {where}. If its code changes, Aura asks again. Load it only if you trust {where} and this mod.
        </p>
        <p>
          Code <code>{remoteMod.sha256.slice(0, 16)}…</code>
        </p>
      </>
    );
  } else if (show && theme) {
    body = (
      <>
        <h2>Approve the CSS of the theme {theme.name}?</h2>
        <p>
          <code>{theme.path.replace(/\.json$/, ".css")}</code> ({theme.cssBytes ?? 0} bytes) can restyle every screen in Aura, including the cards where you
          approve what agents run: it can hide, move or reword what you see. Only Aura's approval prompts for mods and themes, like this
          one, stay out of its reach.
        </p>
        <p>Its colour tokens apply without approval. If the CSS changes, Aura asks again.</p>
      </>
    );
  }

  return createPortal(
    <dialog
      ref={ref}
      className="aura-protected"
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {body}
      {body && isWindow === false && (
        <p className="aura-protected-cannot">
          This window can't approve: Aura's background service was not started by this app (the <code>aura</code> command started it, or Aura was
          restarted since). {isTauri() ? "Restart the background service to approve; running agents stop, and your sessions resume afterwards." : "Start Aura's app to approve."}
        </p>
      )}
      {body && (
        <div className="aura-protected-actions">
          <button type="button" data-hint onClick={close}>
            Cancel
          </button>
          {isWindow === false ? (
            isTauri() && (
              <button type="button" data-hint className="aura-protected-approve" disabled={restarting} onClick={() => void restartService()}>
                {restarting ? "Restarting…" : "Restart background service"}
              </button>
            )
          ) : (
            <button type="button" data-hint className="aura-protected-approve" disabled={isWindow === null} onClick={() => void approve()}>
              {prompt?.kind === "mod" ? "Approve and start" : prompt?.kind === "remote-mod" ? "Load it" : "Approve CSS"}
            </button>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  );
}
