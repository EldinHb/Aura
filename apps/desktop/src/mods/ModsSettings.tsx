/**
 * Settings → Mods: what is installed, whether it runs, what it may do, its
 * settings, and its log. Approving a mod that is not bundled is done here,
 * and letting paired computers use a mod (docs/design/remote-mods.md §3).
 * Below, the mods paired computers offer this window, and whether their
 * window code runs here (§6).
 */
import { useEffect, useState } from "react";
import clsx from "clsx";
import { LOCAL, selectLocalClient, useStore } from "../state/store";
import { useComputers } from "../state/computers";
import { modsApi, syncMods, untrustRemoteMod, useMods, type ModInfo, type RemoteMods, type RemoteSpec } from "./loader";
import { LOCAL_COMPUTER, slots, useSlot } from "./registry";
import { ModPiece } from "./Slots";
import { describePermissions, describeRemote, grownRemote } from "./permissions";
import { openApprovalPrompt, openRemoteModPrompt } from "./ApprovalDialog";
import { CannotGrant, isNeedsWindow, restartBackgroundService, windowCanGrant } from "./windowTrust";
import { isTauri } from "../lib/connection";

const STATE_LABEL: Record<string, string> = {
  running: "Running",
  stopped: "Stopped",
  disabled: "Disabled",
  needs_approval: "Needs your approval",
  starting: "Starting",
  failed: "Failed",
};

function Setting({ mod, s }: { mod: ModInfo; s: ModInfo["settings"][number] }) {
  const value = mod.settingValues?.[s.key];
  const toast = useStore((st) => st.toast);
  const save = (v: unknown) => modsApi.setSetting(mod.id, s.key, v).catch((e) => toast(String(e?.message ?? e), "error"));
  return (
    <label className="mod-setting">
      <span>{s.label}</span>
      {s.type === "boolean" ? (
        <input type="checkbox" checked={value === true} onChange={(e) => save(e.target.checked)} />
      ) : s.type === "select" ? (
        <select value={String(value ?? "")} onChange={(e) => save(e.target.value)}>
          {(s.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          type={s.type === "number" ? "number" : "text"}
          defaultValue={Array.isArray(value) ? value.join(", ") : value === undefined || value === null ? "" : String(value)}
          onBlur={(e) => {
            const raw = e.target.value;
            save(s.type === "number" ? Number(raw) : s.type === "string[]" ? raw.split(",").map((x) => x.trim()).filter(Boolean) : raw);
          }}
        />
      )}
      {s.description && <small className="dim">{s.description}</small>}
    </label>
  );
}

/** The host's switch: whether paired computers may use the mod, what exactly, and what an update also wants. */
function RemoteSwitch({ mod, remoteAccess }: { mod: ModInfo; remoteAccess: boolean | null }) {
  const toast = useStore((st) => st.toast);
  // Turning it on is granted only from the app's window: when this one is not that (the app was
  // reopened while the background service kept running), say so and offer the restart instead.
  const [cannot, setCannot] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const spec = mod.remote;
  if (!spec) return null;
  // What is turned on is what this card shows, for the revision of the mod it shows.
  const set = async (enabled: boolean, spec: RemoteSpec) => {
    if (enabled && !(await windowCanGrant())) return setCannot(true);
    try {
      await modsApi.setRemote(mod.id, enabled, enabled ? { spec, revision: mod.remoteRevision ?? "" } : undefined);
      setCannot(false);
      await syncMods();
    } catch (e) {
      if (isNeedsWindow(e)) setCannot(true);
      else toast(String((e as Error)?.message ?? e), "error");
    }
  };
  const restart = () => {
    setRestarting(true);
    restartBackgroundService().catch((e) => {
      setRestarting(false);
      toast(String((e as Error)?.message ?? e), "error");
    });
  };
  const shown = mod.remoteEnabled && mod.remoteGranted ? mod.remoteGranted : spec;
  const grown = mod.remoteEnabled && mod.remoteNeedsReview ? grownRemote(spec, mod.remoteGranted ?? null) : [];
  return (
    <div className="mod-remote">
      <label className="mod-setting mod-remote-switch">
        <span>
          <input type="checkbox" checked={!!mod.remoteEnabled} onChange={(e) => void set(e.target.checked, shown)} /> Allow paired computers to use this mod
        </span>
      </label>
      <ul className="mod-perms">
        {describeRemote(shown).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {grown.length > 0 && (
        <div className="mod-remote-review" role="note">
          <span>
            {mod.name} {mod.version} also wants paired computers to use: {grown.map((g, i) => (
              <span key={g}>
                {i > 0 && ", "}
                <code>{g}</code>
              </span>
            ))}
          </span>
          <button className="btn small" onClick={() => void set(true, spec)} data-hint>
            Allow
          </button>
        </div>
      )}
      {cannot && (
        <div className="mod-remote-cannot" role="alert">
          <CannotGrant action="let paired computers use this mod" />
          {isTauri() && (
            <button className="btn small" disabled={restarting} onClick={restart} data-hint>
              {restarting ? "Restarting…" : "Restart background service"}
            </button>
          )}
        </div>
      )}
      {mod.remoteEnabled && remoteAccess === false && (
        <small className="dim">Remote access is off (Settings → Remote access): no paired computer can reach this one until it is on.</small>
      )}
    </div>
  );
}

function ModCard({ mod, remoteAccess }: { mod: ModInfo; remoteAccess: boolean | null }) {
  const uiError = useMods((s) => s.uiErrors[mod.id]);
  const toast = useStore((st) => st.toast);
  const [logs, setLogs] = useState<string[] | null>(null);
  const act = (f: () => Promise<unknown>) => f().then(() => syncMods()).catch((e) => toast(String(e?.message ?? e), "error"));
  const state = mod.status?.state ?? "stopped";
  return (
    <div className="mod-card list-item">
      <div className="mod-card-head">
        <strong>{mod.name}</strong> <span className="dim">{mod.version}</span>
        <span className={clsx("chip", state === "running" ? "ok" : state === "failed" ? "err" : state === "needs_approval" ? "warn" : "")}>{STATE_LABEL[state] ?? state}</span>
        <span className="chip">{mod.source}</span>
      </div>
      {mod.description && <div className="dim">{mod.description}</div>}
      {mod.status?.error && <pre className="mod-error">{mod.status.error}</pre>}
      {uiError && <pre className="mod-error">Interface: {uiError}</pre>}
      {mod.uiError && mod.uiError !== uiError && <pre className="mod-error">ui error: {mod.uiError}</pre>}
      {mod.reloadError && <pre className="mod-error">{mod.reloadError}</pre>}
      {!mod.broken && (
        <>
          <ul className="mod-perms">
            {describePermissions(mod.permissions ?? {}).map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          {mod.settings?.length > 0 && <div className="mod-settings">{mod.settings.map((s) => <Setting key={s.key} mod={mod} s={s} />)}</div>}
          <RemoteSwitch mod={mod} remoteAccess={remoteAccess} />
          <div className="mod-actions">
            {state === "needs_approval" && (
              <button className="btn small" onClick={() => openApprovalPrompt("mod", mod.id)} data-hint>
                Review and approve…
              </button>
            )}
            {mod.enabled ? (
              <button className="btn small" onClick={() => act(() => modsApi.disable(mod.id))} data-hint>
                Disable
              </button>
            ) : (
              <button className="btn small" onClick={() => act(() => modsApi.enable(mod.id))} data-hint>
                Enable
              </button>
            )}
            <button className="btn small" onClick={() => act(() => modsApi.reload(mod.id))} data-hint>
              Reload
            </button>
            <button className="btn small" onClick={() => (logs ? setLogs(null) : modsApi.logs(mod.id).then(setLogs).catch(() => setLogs([])))} data-hint>
              {logs ? "Hide log" : "Log"}
            </button>
          </div>
          {logs && <pre className="mod-log">{logs.length ? logs.join("\n") : "Nothing logged yet."}</pre>}
        </>
      )}
      <div className="dim mod-dir">{mod.dir}</div>
    </div>
  );
}

export function ModsSettings() {
  const mods = useMods((s) => s.mods);
  const toast = useStore((st) => st.toast);
  const [dirs, setDirs] = useState<{ user: string | null; dev: string | null } | null>(null);
  const [remoteAccess, setRemoteAccess] = useState<boolean | null>(null);
  const remotes = useMods((s) => s.remotes);
  useEffect(() => {
    void syncMods();
    // An older daemon has no mods.dirs; the text then names the default folder.
    modsApi.dirs().then(setDirs, () => setDirs(null));
    selectLocalClient(useStore.getState())
      ?.remoteStatus()
      .then((r) => setRemoteAccess(r.enabled), () => setRemoteAccess(null));
  }, []);
  return (
    <div className="mods-settings">
      <p className="dim">
        Mods add features to Aura. Their background part runs inside Aura's daemon and can only do what is listed under each; their interface part runs in
        this window with Aura's own rights, so install mods only from people you trust. Put a mod's folder in <code className="mods-dir">{dirs?.user ?? "~/.aura/mods"}</code>: Aura finds it
        and asks you to approve it. For agents: <code>aura guide mods</code> explains how to make one, and <code>aura mods new &lt;id&gt;</code> starts one.
      </p>
      {dirs?.dev && (
        <p className="dim">
          Also loading development mods from <code>{dirs.dev}</code> (<code>AURA_MODS_DIR</code>).
        </p>
      )}
      <div className="mod-actions">
        <button className="btn small" onClick={() => modsApi.rescan().then(() => syncMods()).catch((e) => toast(String(e?.message ?? e), "error"))} data-hint>
          Rescan mod folders
        </button>
      </div>
      {mods.length === 0 ? <div className="empty">No mods installed.</div> : mods.map((m) => <ModCard key={m.dir} mod={m} remoteAccess={remoteAccess} />)}
      {Object.entries(remotes).map(([computer, r]) => (
        <OtherComputerMods key={computer} computer={computer} r={r} />
      ))}
    </div>
  );
}

/** The mods paired computer `computer` offers, and whether their window code runs here. */
function OtherComputerMods({ computer, r }: { computer: string; r: RemoteMods }) {
  const toast = useStore((st) => st.toast);
  const remote = useComputers((s) => s.remotes.find((x) => x.id === computer));
  const shown = r.mods.filter((m) => m.hasUi);
  if (!remote || (shown.length === 0 && r.untrusted.length === 0)) return null;
  const untrust = (modId: string) => untrustRemoteMod(computer, modId).catch((e) => toast(String(e?.message ?? e), "error"));
  return (
    <section className="mod-remote-computer" aria-label={`Mods from ${remote.name}`}>
      <h3 className="section-title">From {remote.name}</h3>
      {shown.map((m) => {
        const loaded = r.loaded.includes(m.id);
        const waiting = m.id in r.waiting;
        const trustedByYou = !!remote.modTrust?.[m.id];
        const error = r.uiErrors[m.id];
        return (
          <div key={m.id} className="mod-card list-item">
            <div className="mod-card-head">
              <strong>{m.name}</strong> <span className="dim">{m.version}</span>
              <span className={clsx("chip", loaded ? "ok" : waiting ? "warn" : error ? "err" : "")}>{loaded ? "Loaded" : waiting ? "Waiting for your approval" : error ? "Failed" : "Loading"}</span>
              <span className="chip">{m.source}</span>
            </div>
            {m.description && <div className="dim">{m.description}</div>}
            {error && <pre className="mod-error">{error}</pre>}
            <div className="mod-actions">
              {waiting && (
                <button className="btn small" onClick={() => openRemoteModPrompt(computer, m.id)} data-hint>
                  Review and load…
                </button>
              )}
              {trustedByYou && !waiting && (
                <button className="btn small" onClick={() => void untrust(m.id)} data-hint>
                  Stop loading it
                </button>
              )}
            </div>
          </div>
        );
      })}
      {r.untrusted.length > 0 && (
        <div className="mod-remote-review" role="note">
          <span>
            {r.untrusted.join(", ")} stopped. Reload the window to finish removing it: code that already ran may have left listeners behind.
          </span>
          <button className="btn small" onClick={() => location.reload()} data-hint>
            Reload window
          </button>
        </div>
      )}
    </section>
  );
}

/** Settings tabs that mods added, for the settings dialog. */
export function useModSettingsTabs() {
  // Settings are this computer's: a remote's instances add none.
  return useSlot(slots.settingsTab).filter((t) => t.computer === LOCAL_COMPUTER);
}

export function ModSettingsTab({ tabKey }: { tabKey: string }) {
  const tabs = useSlot(slots.settingsTab);
  const tab = tabs.find((t) => t.key === tabKey && t.computer === LOCAL);
  if (!tab) return null;
  return (
    <ModPiece entry={tab}>
      <tab.component />
    </ModPiece>
  );
}
