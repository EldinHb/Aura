import { useEffect, useMemo, useRef, useState } from "react";
import { ModalC } from "../ModalC";
import { useStore, defaultSettings, type UiSettings, selectLocalClient } from "../../state/store";
import { allCommands } from "../../lib/commands";
import { chordFromEvent, formatKeys, type Binding } from "../../lib/keymap";
import { buildBindings } from "../../hooks/useKeyboard";
import { isMac } from "../../lib/platform";
import { findConflicts, isConflicting } from "./keymapUtils";
import type { Autonomy, CapabilitySet, LoadBalancer, LoadBalancerUpdate, MeetingSettings, SystemPrompts } from "../../gen";
import clsx from "clsx";
import { providerChoices } from "../../lib/acp";
import { useGroups } from "../../state/groups";
import { ModSettingsTab, ModsSettings, useModSettingsTabs } from "../../mods/ModsSettings";
import { MAX_SOUND_FILE, SOUND_CHOICES, playSound } from "../../lib/sound";
import { AcpApprovals } from "./AcpApprovals";
import { WorkSettingsSection } from "./WorkSettingsSection";
import { AirlockSettingsTab, ReviewSettingsTab } from "./WorkSettingsTabs";
import { SpecialistsTab } from "./SpecialistsTab";
import { RemoteTab } from "./RemoteTab";
import { AutonomyPicker } from "../AutonomyPicker";
import { PREVIEW_CONTEXTS } from "../PromptConditions";
import { PromptEditor } from "./PromptEditor";
import { BehavioursSection } from "./BehavioursSection";
import { AgentFilesSection } from "./AgentFilesSection";
import { checkForUpdates, useUpdates } from "../../features/updates/updates";
import { cssLayersSupported, isBuiltinTheme, NO_LAYERS_NOTE, resolveTheme, useThemes } from "../../state/themes";
import { openApprovalPrompt } from "../../mods/ApprovalDialog";
import { UsageSettingsTab } from "../../features/usage/UsageSettingsTab";
import { TemplatesTab } from "../../features/templates/TemplatesTab";

type CoreTab = "general" | "keymap" | "providers" | "prompts" | "orchestrators" | "specialists" | "groups" | "templates" | "review" | "airlock" | "usage" | "remote" | "mods";
const CORE_TABS: CoreTab[] = ["general", "keymap", "providers", "prompts", "orchestrators", "specialists", "groups", "templates", "review", "airlock", "usage", "remote", "mods"];
/** A core tab, or a mod's ("<modId>:<id>"). */
type Tab = string;

export function SettingsDialog({ tab: initial }: { tab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initial ?? "general");
  const modTabs = useModSettingsTabs();
  const TABS: Tab[] = [...CORE_TABS, ...modTabs.map((t) => t.key)];
  const label = (t: Tab) => modTabs.find((m) => m.key === t)?.title ?? (t === "remote" ? "Remote access" : t[0].toUpperCase() + t.slice(1));
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const t = (e.target as HTMLElement).tagName;
    const inField = t === "INPUT" || t === "TEXTAREA" || t === "SELECT";
    if ((e.target as HTMLElement).dataset.recording) return;
    if (e.key === "ArrowLeft" && !inField) setTab(TABS[(TABS.indexOf(tab) + TABS.length - 1) % TABS.length]);
    else if (e.key === "ArrowRight" && !inField) setTab(TABS[(TABS.indexOf(tab) + 1) % TABS.length]);
    else if (!inField && /^[1-9]$/.test(e.key) && Number(e.key) <= TABS.length) setTab(TABS[Number(e.key) - 1]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return (
    <ModalC
      title={
        <>
          <span>Settings</span>
          <span style={{ flex: 1 }} />
          <span className="dim" style={{ fontWeight: 400, color: "var(--fg-dim)", fontSize: 11 }}>
            <kbd>←</kbd> <kbd>→</kbd> or <kbd>1-{Math.min(9, TABS.length)}</kbd> switch tab
          </span>
        </>
      }
      width="min(900px, 92vw)"
      height="80vh"
      onKeyDown={onKeyDown}
      className="settings-modal"
    >
      <div className="tabs" role="tablist">
        {TABS.map((t, i) => (
          <button key={t} type="button" role="tab" data-hint className={clsx("tab", tab === t && "active")} onClick={() => setTab(t)}>
            {i < 9 ? `${i + 1} ` : ""}{label(t)}
          </button>
        ))}
      </div>
      <div className="settings-body">
        {tab === "general" && <GeneralTab />}
        {tab === "keymap" && <KeymapTab />}
        {tab === "providers" && <ProvidersTab />}
        {tab === "prompts" && <PromptsTab />}
        {tab === "orchestrators" && <OrchestratorsTab />}
        {tab === "specialists" && <SpecialistsTab />}
        {tab === "groups" && <GroupsTab />}
        {tab === "templates" && <TemplatesTab />}
        {tab === "review" && <ReviewSettingsTab />}
        {tab === "airlock" && <AirlockSettingsTab />}
        {tab === "usage" && <UsageSettingsTab />}
        {tab === "remote" && <RemoteTab />}
        {tab === "mods" && <ModsSettings />}
        {modTabs.some((m) => m.key === tab) && <ModSettingsTab tabKey={tab} />}
      </div>
    </ModalC>
  );
}

// ------------------------------------------------------------------ general

/** Daemon setting: hours after which an idle session's agent process is stopped (aura-core `IDLE_STOP_KEY`). */
export const IDLE_STOP_KEY = "agents.idle_stop_hours";
export const IDLE_STOP_DEFAULT_HOURS = 6;

/**
 * When the daemon stops the agent of a session nobody uses: the session and
 * its history stay, and the next message starts the agent again. Finished
 * runs of scheduled tasks stop a minute after they end, whatever this says.
 */
function IdleAgentsField() {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const [hours, setHours] = useState<string>("");
  useEffect(() => {
    client?.getSetting(IDLE_STOP_KEY).then((v) => setHours(v ?? String(IDLE_STOP_DEFAULT_HOURS)), () => setHours(String(IDLE_STOP_DEFAULT_HOURS)));
  }, [client]);
  const save = (value: string) => {
    const n = Math.max(0, Math.min(24 * 30, Math.floor(Number(value))));
    if (!client || !Number.isFinite(n)) return;
    setHours(String(n));
    client.setSetting(IDLE_STOP_KEY, String(n)).catch((e: unknown) => toast(`Could not save: ${e instanceof Error ? e.message : String(e)}`, "error"));
  };
  return (
    <div className="field">
      <label htmlFor="idle-agents">Stop idle agents after (hours, 0 never)</label>
      <input id="idle-agents" type="number" min={0} max={720} value={hours} onChange={(e) => setHours(e.target.value)} onBlur={(e) => save(e.target.value)} />
      <span className="dim" style={{ fontSize: 11 }}>An idle session's agent process is stopped after this long; the session stays and your next message starts it again. Nothing that works or waits on you is stopped. Finished runs of scheduled tasks stop a minute after they end.</span>
    </div>
  );
}

/** The sound played when a session goes from working to waiting for you. */
function WaitingSoundField() {
  const settings = useStore((s) => s.settings);
  const setSettings = useStore((s) => s.setSettings);
  const toast = useStore((s) => s.toast);
  const fileInput = useRef<HTMLInputElement>(null);
  const test = (patch: Partial<UiSettings> = {}) => {
    const s = { ...settings, ...patch };
    playSound(s.waitingSound, s.waitingSoundVolume, s.waitingSoundFile);
  };
  const pick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_SOUND_FILE) {
      toast(`${file.name} is larger than ${MAX_SOUND_FILE / 1024 / 1024} MB; pick a shorter sound`, "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const patch = { waitingSound: "custom" as const, waitingSoundFile: String(reader.result) };
      setSettings(patch);
      test(patch);
    };
    reader.onerror = () => toast(`Could not read ${file.name}`, "error");
    reader.readAsDataURL(file);
  };
  return (
    <div className="field wide">
      <label htmlFor="waiting-sound">Sound when a session starts waiting for you</label>
      <div className="row-controls">
        <select
          id="waiting-sound"
          value={settings.waitingSound}
          onChange={(e) => {
            const waitingSound = e.target.value as UiSettings["waitingSound"];
            if (waitingSound === "custom" && !settings.waitingSoundFile) {
              fileInput.current?.click();
              return;
            }
            setSettings({ waitingSound });
            test({ waitingSound });
          }}
        >
          {SOUND_CHOICES.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          aria-label="Volume"
          title={`Volume ${Math.round(settings.waitingSoundVolume * 100)}%`}
          value={settings.waitingSoundVolume}
          disabled={settings.waitingSound === "none"}
          onChange={(e) => setSettings({ waitingSoundVolume: Number(e.target.value) })}
          onPointerUp={() => test()}
        />
        <button type="button" className="btn small" data-hint disabled={settings.waitingSound === "none"} onClick={() => test()}>
          Play
        </button>
        <button type="button" className="btn small" data-hint onClick={() => fileInput.current?.click()}>
          {settings.waitingSoundFile ? "Other file…" : "Choose file…"}
        </button>
        <input ref={fileInput} type="file" accept="audio/*" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      <label className="check-row">
        <input type="checkbox" checked={settings.waitingSoundWhenViewing} onChange={(e) => setSettings({ waitingSoundWhenViewing: e.target.checked })} /> Also for the session
        on screen while Aura is in front
      </label>
    </div>
  );
}

/** Updates: the toggle for automatic checks, this version and when Aura last checked. */
function UpdatesField() {
  const auto = useStore((s) => s.settings.autoCheckUpdates);
  const setSettings = useStore((s) => s.setSettings);
  const config = useUpdates((s) => s.config);
  const lastCheck = useUpdates((s) => s.state.lastCheck);
  const checking = useUpdates((s) => s.state.phase.kind === "checking");
  const devBuild = config !== null && !config.autoCheck;
  return (
    <div className="field wide updates-field">
      <label className="check-row">
        <input type="checkbox" checked={auto} onChange={(e) => setSettings({ autoCheckUpdates: e.target.checked })} /> Automatically check for updates
      </label>
      <div className="row-controls">
        <span>Aura {config?.currentVersion ?? "(version unknown outside the app)"}</span>
        <span className="dim">Last checked: {lastCheck ? new Date(lastCheck).toLocaleString() : "never"}</span>
        <button type="button" className="btn small" data-command="updates.check" disabled={checking} onClick={() => void checkForUpdates(true)}>
          {checking ? "Checking…" : "Check now"}
        </button>
      </div>
      <span className="dim" style={{ fontSize: 11 }}>
        {devBuild
          ? "This is a development build: it only checks when you ask."
          : "Aura checks shortly after it starts and every 6 hours, downloads a new version in the background and asks you to restart. Sessions resume after the restart."}
        {config?.support.kind === "manual" && ` ${config.support.reason}`}
      </span>
    </div>
  );
}

/** Dark, Light, System and the user's own themes, with why a theme is not shown when it cannot be. */
function ThemeField() {
  const choice = useStore((s) => s.settings.theme);
  const setSettings = useStore((s) => s.setSettings);
  const { loaded, dir, themes } = useThemes();
  const prefersLight = typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches;
  const resolved = resolveTheme(choice, loaded ? themes : null, prefersLight);
  const current = themes.find((t) => t.id === choice);
  const known = isBuiltinTheme(choice) || current || !loaded;
  return (
    <div className="field theme-field">
      <label>Theme</label>
      <select data-autofocus value={choice} onChange={(e) => setSettings({ theme: e.target.value })}>
        <option value="dark">Dark</option>
        <option value="light">Light</option>
        <option value="system">System</option>
        {!known && <option value={choice}>{choice} (not installed)</option>}
        {themes.length > 0 && (
          <optgroup label="Your themes">
            {themes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {t.source.startsWith("mod:") ? ` (${t.source.slice(4)})` : ""}
                {t.error ? " (invalid)" : t.approval === "needs_approval" ? " (CSS waits for approval)" : ""}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      {resolved.problem && <small className="theme-problem">{resolved.problem}</small>}
      {current && !current.error && (current.approval === "approved" || current.approval === "needs_approval") && !cssLayersSupported() && (
        <small className="theme-problem">{NO_LAYERS_NOTE}</small>
      )}
      {current && !current.error && current.approval === "needs_approval" && cssLayersSupported() && (
        <small className="theme-problem">
          Its CSS ({current.cssBytes ?? 0} bytes) waits for your approval; only its colours and other tokens apply until then.{" "}
          <button type="button" className="btn small" data-hint onClick={() => openApprovalPrompt("theme", current.id)}>
            Review and approve…
          </button>
        </small>
      )}
      {current && !current.error && current.warnings.length > 0 && (
        <small className="dim">
          {current.warnings.length === 1 ? "1 warning" : `${current.warnings.length} warnings`}: {current.warnings.join("; ")}
        </small>
      )}
      <small className="dim">
        Add a theme as a JSON file in <code>{dir ?? "~/.aura/themes"}</code>; it applies as you save it. For agents: <code>aura guide themes</code>.
      </small>
    </div>
  );
}

function GeneralTab() {
  const settings = useStore((s) => s.settings);
  const setSettings = useStore((s) => s.setSettings);
  const providers = useStore((s) => s.providers);
  const set = <K extends keyof UiSettings>(k: K, v: UiSettings[K]) => setSettings({ [k]: v } as Partial<UiSettings>);
  return (
    <div className="settings-grid">
      <ThemeField />
      <div className="field">
        <label>Font size</label>
        <input type="number" min={10} max={20} value={settings.fontSize} onChange={(e) => set("fontSize", Math.max(10, Math.min(20, Number(e.target.value) || 13)))} />
      </div>
      <div className="field">
        <label>Leader key</label>
        <ChordRecorder value={settings.leader} onChange={(v) => set("leader", v)} />
      </div>
      <div className="field">
        <label>Keymap preset</label>
        <select value={settings.keymapPreset} onChange={(e) => set("keymapPreset", e.target.value as UiSettings["keymapPreset"])}>
          <option value="default">Default</option>
          <option value="vim">Vim</option>
        </select>
      </div>
      <label className="check-row">
        <input type="checkbox" checked={settings.notifications} onChange={(e) => set("notifications", e.target.checked)} /> Desktop notifications
      </label>
      <label className="check-row">
        <input type="checkbox" checked={settings.confirmDelete} onChange={(e) => set("confirmDelete", e.target.checked)} /> Confirm before deleting a session
      </label>
      <label className="check-row">
        <input type="checkbox" checked={settings.showReasoning} onChange={(e) => set("showReasoning", e.target.checked)} /> Include reasoning in each reply's steps
      </label>
      <label className="check-row">
        <input type="checkbox" checked={settings.composerRich} onChange={(e) => set("composerRich", e.target.checked)} /> Rich text in the message box: markdown formats as you type (off: a plain markdown textbox)
      </label>
      <div className="field">
        <label>Default provider</label>
        <select value={settings.defaultProvider} onChange={(e) => set("defaultProvider", e.target.value)}>
          {!providerChoices(providers).some((c) => c.key === settings.defaultProvider) && <option value={settings.defaultProvider}>{settings.defaultProvider}</option>}
          {providerChoices(providers).map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
              {c.kind === "acp" ? " (ACP)" : ""}
            </option>
          ))}
        </select>
      </div>
      <IdleAgentsField />
      <WaitingSoundField />
      <WorkSettingsSection />
      <div className="field">
        <label>Default directory</label>
        <input type="text" value={settings.defaultCwd} placeholder="~/Projects" onChange={(e) => set("defaultCwd", e.target.value)} />
      </div>
      <div className="field">
        <label>Summon shortcut (global, restart required)</label>
        <input type="text" value={settings.summonShortcut} onChange={(e) => set("summonShortcut", e.target.value)} />
      </div>
      <UpdatesField />
      <div>
        <button type="button" className="btn" data-hint onClick={() => setSettings(defaultSettings)}>
          Reset to defaults
        </button>
      </div>
    </div>
  );
}

/** Text field that records the next chord pressed while "recording". */
function ChordRecorder({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [recording, setRecording] = useState(false);
  return (
    <input
      type="text"
      readOnly
      data-recording={recording ? "1" : undefined}
      value={recording ? "press a chord…" : `${formatKeys(value, isMac)}  (${value})`}
      className={clsx(recording && "recording")}
      onFocus={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={(e) => {
        if (!recording) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") {
          setRecording(false);
          (e.target as HTMLInputElement).blur();
          return;
        }
        const chord = chordFromEvent(e.nativeEvent, isMac);
        if (!chord) return;
        onChange(chord);
        setRecording(false);
        (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

// ------------------------------------------------------------------- keymap

type RowT = { binding: Binding; title: string; group: string; overridden: boolean };

function KeymapTab() {
  const settings = useStore((s) => s.settings);
  const setSettings = useStore((s) => s.setSettings);
  const [filter, setFilter] = useState("");
  const [idx, setIdx] = useState(0);
  const [recordingFor, setRecordingFor] = useState<string | null>(null);
  const [recorded, setRecorded] = useState<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const bindings = useMemo(() => buildBindings(settings.keymapPreset, settings.keymapOverrides), [settings.keymapPreset, settings.keymapOverrides]);
  const conflicts = useMemo(() => findConflicts(bindings, isMac, settings.leader), [bindings, settings.leader]);
  const cmds = useMemo(() => new Map(allCommands().map((c) => [c.id, c])), []);

  const rows: RowT[] = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const r = bindings.map((b) => {
      const c = cmds.get(b.command);
      return { binding: b, title: c?.title ?? b.command, group: c?.group ?? "Other", overridden: settings.keymapOverrides.some((o) => o.keys === b.keys && o.command === b.command) };
    });
    // unbound commands (no binding at all) appear too so they can be given one
    const bound = new Set(bindings.map((b) => b.command));
    for (const c of cmds.values()) if (!bound.has(c.id) && !c.hidden) r.push({ binding: { keys: "", command: c.id }, title: c.title, group: c.group, overridden: false });
    r.sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title));
    return q ? r.filter((x) => `${x.group} ${x.title} ${x.binding.command} ${formatKeys(x.binding.keys, isMac)}`.toLowerCase().includes(q)) : r;
  }, [bindings, cmds, filter, settings.keymapOverrides]);

  useEffect(() => {
    if (idx >= rows.length) setIdx(Math.max(0, rows.length - 1));
    listRef.current?.querySelector<HTMLElement>(`[data-km-row="${idx}"]`)?.scrollIntoView({ block: "nearest" });
  }, [idx, rows.length]);

  const setOverride = (command: string, keys: string) => {
    const rest = settings.keymapOverrides.filter((o) => o.command !== command);
    setSettings({ keymapOverrides: [...rest, { keys, command }] });
  };
  const unbind = (row: RowT) => {
    if (!row.binding.keys) return;
    const rest = settings.keymapOverrides.filter((o) => !(o.keys === row.binding.keys && o.command === row.binding.command));
    setSettings({ keymapOverrides: [...rest, { keys: row.binding.keys, command: "" }] });
  };
  const resetRow = (row: RowT) => {
    setSettings({ keymapOverrides: settings.keymapOverrides.filter((o) => o.command !== row.binding.command && o.keys !== row.binding.keys) });
  };
  const finishRecording = () => {
    if (recordingFor && recorded.length > 0) setOverride(recordingFor, recorded.join(" "));
    setRecordingFor(null);
    setRecorded([]);
    if (timer.current) clearTimeout(timer.current);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (recordingFor) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingFor(null);
        setRecorded([]);
        if (timer.current) clearTimeout(timer.current);
        return;
      }
      if (e.key === "Enter") {
        finishRecording();
        return;
      }
      const chord = chordFromEvent(e.nativeEvent, isMac);
      if (!chord) return;
      setRecorded((r) => [...r, chord]);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(finishRecordingRef.current, 1000);
      return;
    }
    if ((e.target as HTMLElement).tagName === "INPUT") {
      if (e.key === "ArrowDown" || e.key === "Enter") {
        (listRef.current as HTMLElement | null)?.focus();
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    const row = rows[idx];
    if (e.key === "j" || e.key === "ArrowDown") setIdx((i) => Math.min(rows.length - 1, i + 1));
    else if (e.key === "k" || e.key === "ArrowUp") setIdx((i) => Math.max(0, i - 1));
    else if (e.key === "Enter" && row) {
      setRecordingFor(row.binding.command);
      setRecorded([]);
    } else if ((e.key === "Backspace" || e.key === "x") && row) unbind(row);
    else if (e.key === "r" && row) resetRow(row);
    else if (e.key === "/") document.querySelector<HTMLInputElement>("[data-km-filter]")?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const finishRecordingRef = useRef(finishRecording);
  finishRecordingRef.current = finishRecording;

  let lastGroup = "";
  return (
    <div className="keymap-tab" onKeyDown={onKeyDown}>
      <div className="keymap-head">
        <input type="text" data-autofocus data-km-filter placeholder="Filter commands or keys… (/)" value={filter} onChange={(e) => (setFilter(e.target.value), setIdx(0))} />
        <button type="button" className="btn small" data-hint onClick={() => setSettings({ keymapOverrides: [] })}>
          Reset all
        </button>
      </div>
      <div className="dim" style={{ fontSize: 11, padding: "4px 0" }}>
        <kbd>↩</kbd> record new keys <kbd>x</kbd> unbind <kbd>r</kbd> reset row · {conflicts.length > 0 ? <span style={{ color: "var(--warn)" }}>{conflicts.length} conflict{conflicts.length === 1 ? "" : "s"}</span> : "no conflicts"}
      </div>
      <div className="list keymap-list" ref={listRef} tabIndex={0}>
        {rows.map((row, i) => {
          const header = row.group !== lastGroup ? row.group : null;
          lastGroup = row.group;
          const conflict = row.binding.keys ? isConflicting(row.binding, conflicts, isMac, settings.leader) : false;
          const recording = recordingFor === row.binding.command && i === idx;
          return (
            <div key={`${row.binding.command}|${row.binding.keys}`}>
              {header && <div className="section-title">{header}</div>}
              <button type="button" data-hint data-km-row={i} className={clsx("list-item keymap-row", i === idx && "active", conflict && "conflict")} onClick={() => setIdx(i)}>
                <span className="grow">
                  {row.title}
                  <span className="dim mono" style={{ marginLeft: 8 }}>{row.binding.command}</span>
                  {row.binding.when && <span className="dim" style={{ marginLeft: 8 }}>when {row.binding.when}</span>}
                </span>
                <span className={clsx("keys", row.overridden && "overridden")}>
                  {recording ? <span className="recording">{recorded.length ? formatKeys(recorded.join(" "), isMac) : "press keys…"}</span> : row.binding.keys ? <kbd>{formatKeys(row.binding.keys, isMac)}</kbd> : <span className="dim">unbound</span>}
                </span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- providers

const CAPS: (keyof CapabilitySet)[] = ["structured", "models", "effort", "fork", "steer", "interrupt", "review", "compact", "mcp_status", "skills_list", "slash_commands", "images", "diff_stream", "plan_stream", "native_sessions", "rename", "terminal_mode"];

function ProvidersTab() {
  const providers = useStore((s) => s.providers);
  const client = useStore(selectLocalClient);
  const setProviders = useStore((s) => s.setProviders);
  const toast = useStore((s) => s.toast);
  const [busy, setBusy] = useState(false);
  const redetect = async () => {
    if (!client) return;
    setBusy(true);
    try {
      setProviders(await client.providers());
      toast("Providers refreshed");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 8 }}>
        <button type="button" className="btn small" data-autofocus data-hint disabled={busy} onClick={() => void redetect()}>
          {busy ? "Detecting…" : "Re-detect"}
        </button>
      </div>
      {providers.map((p) => (
        <div key={p.kind} className="provider-card">
          <div className="provider-head">
            <span className={clsx("dot", p.available ? "ok" : "err")} />
            <span className={clsx("chip", p.kind)}>{p.kind}</span>
            <strong>{p.display_name}</strong>
            <span className="dim">{p.kind === "acp" ? `${p.agents.filter((a) => a.available).length} of ${p.agents.length} found` : p.version ?? "not found"}</span>
            <span className="dim mono" style={{ marginLeft: "auto" }}>{p.binary ?? ""}</span>
          </div>
          <div className="cap-grid">
            {CAPS.map((c) => (
              <span key={c} className="cap">
                <span className={clsx("dot", p.capabilities[c] ? "ok" : "")} /> {c.replace(/_/g, " ")}
              </span>
            ))}
            {p.capabilities.permission_modes.length > 0 && (
              <span className="cap wide">
                <span className="dot ok" /> permission modes: {p.capabilities.permission_modes.join(", ")}
              </span>
            )}
            {p.capabilities.sandbox_modes.length > 0 && (
              <span className="cap wide">
                <span className="dot ok" /> sandbox modes: {p.capabilities.sandbox_modes.join(", ")}
              </span>
            )}
          </div>
          {p.kind === "acp" && (
            <div className="acp-agents">
              {p.agents.map((a) => (
                <div key={a.id} className="acp-agent">
                  <span className={clsx("dot", a.available ? "ok" : "")} />
                  <span>{a.display_name}</span>
                  {a.source === "custom" && <span className="chip">custom</span>}
                  <span className="dim mono grow" title={a.binary ?? undefined}>{a.command.join(" ")}</span>
                  <span className="dim">{a.available ? "found" : "not installed"}</span>
                </div>
              ))}
              {client && p.agents.length > 0 && <AcpApprovals client={client} agents={p.agents} />}
              <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>
                Add other agents, or ACP bridges for CLIs that do not speak ACP themselves, in <span className="mono">acp-agents.json</span> in Aura's data directory (<span className="mono">~/.aura</span>). See the README.
              </div>
            </div>
          )}
        </div>
      ))}
      {providers.length === 0 && <div className="empty" style={{ height: "auto", padding: 20 }}>No providers reported by the daemon.</div>}
    </div>
  );
}

// ------------------------------------------------------------------ prompts

function PromptsTab() {
  const client = useStore(selectLocalClient);
  const providers = useStore((s) => s.providers);
  const toast = useStore((s) => s.toast);
  const [prompts, setPrompts] = useState<SystemPrompts | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client?.systemPrompts().then(setPrompts, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client]);
  // Agents a per-agent prompt can target: Claude Code, Codex, then the installed ACP agents.
  const agents = useMemo(() => {
    const out: { key: string; name: string }[] = [];
    for (const kind of ["claude", "codex"]) {
      const p = providers.find((x) => x.kind === kind);
      if (p) out.push({ key: kind, name: p.display_name });
    }
    for (const a of providers.find((x) => x.kind === "acp")?.agents ?? []) if (a.available) out.push({ key: `acp:${a.id}`, name: a.display_name });
    // Prompts saved for agents that are no longer listed stay editable.
    for (const key of Object.keys(prompts?.agents ?? {})) if (!out.some((a) => a.key === key)) out.push({ key, name: key });
    return out;
  }, [providers, prompts]);
  const [contextId, setContextId] = useState(PREVIEW_CONTEXTS[0].id);
  const preview = PREVIEW_CONTEXTS.find((c) => c.id === contextId) ?? PREVIEW_CONTEXTS[0];
  const [agentPick, setPreviewAgent] = useState<string | null>(null);
  const previewAgent = agentPick ?? agents[0]?.key ?? "claude";
  /** Whether it saved; a failure is toasted. */
  const run = async (f: () => Promise<SystemPrompts>, done: string) => {
    try {
      setPrompts(await f());
      toast(done);
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
      return false;
    }
  };
  if (error) return <div className="err-text">{error}</div>;
  if (!prompts || !client) return <div className="dim">Loading…</div>;
  return (
    <div className="prompts-tab">
      <p className="dim prompt-help">
        Every agent Aura starts gets the global prompt, then a short note asking for markdown replies (so links, file paths and images work), then its agent's prompt, then the session's own (set from the inspector or <span className="mono">⌘K</span> → Session system prompt). <span className="mono">{"{{agent}}"}</span>, <span className="mono">{"{{model}}"}</span> and <span className="mono">{"{{effort}}"}</span> are filled in when the agent starts. Idle agents restart with a changed prompt on their next message.
      </p>
      <details className="prompt-syntax" data-hint>
        <summary>Conditional sections</summary>
        <p className="dim prompt-help">
          Wrap text in <span className="mono">{"{{#if orchestrator}}…{{/if}}"}</span> to add it only for such sessions, or in <span className="mono">{"{{#unless load_balancer}}…{{/unless}}"}</span> to leave it out for them. Put <span className="mono">{"{{else}}"}</span> inside a block for the text to use otherwise: <span className="mono">{"{{#if worker}}…{{else}}…{{/if}}"}</span>. Blocks nest, and a tag alone on its line takes the line with it. Conditions: <span className="mono">orchestrator</span> (feature owners too), <span className="mono">worker</span>, <span className="mono">feature_owner</span>, <span className="mono">load_balancer</span> (the load balancer is on) and <span className="mono">agent=&lt;key&gt;</span> (<span className="mono">claude</span>, <span className="mono">codex</span> or an ACP agent's id). A block with a condition Aura does not know stays in the prompt as written. Conditions are evaluated before the placeholders are filled in.
        </p>
        <pre className="prompt-example">{"{{#if orchestrator}}\n{{#unless load_balancer}}\nAsk me which model and effort each worker uses.\n{{else}}\nLet the load balancer pick models.\n{{/unless}}\n{{/if}}"}</pre>
      </details>
      <div className="prompt-preview-as">
        <label htmlFor="prompt-preview-context">Preview as</label>
        <select id="prompt-preview-context" value={preview.id} onChange={(e) => setContextId(e.target.value)}>
          {PREVIEW_CONTEXTS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
        <label htmlFor="prompt-preview-agent">on</label>
        <select id="prompt-preview-agent" value={previewAgent} onChange={(e) => setPreviewAgent(e.target.value)}>
          {agents.map((a) => <option key={a.key} value={a.key}>{a.name}</option>)}
        </select>
        <span className="dim">Prompts with conditional sections show a preview below them.</span>
      </div>
      <PromptEditor
        key={`global:${prompts.global}`}
        label={prompts.global_is_default ? "Global · Aura's default" : "Global"}
        initial={prompts.global}
        autofocus
        context={{ ...preview.context, agent: previewAgent }}
        previewLabel={`${preview.label} on ${agents.find((a) => a.key === previewAgent)?.name ?? previewAgent}`}
        onSave={(v) => run(() => client.setGlobalPrompt(v), "Global prompt saved")}
        extra={!prompts.global_is_default && (
          <button type="button" className="btn small" data-hint onClick={() => void run(() => client.setGlobalPrompt(null), "Global prompt reset to Aura's default")}>Reset to default</button>
        )}
      />
      {agents.map((a) => (
        <PromptEditor
          key={`${a.key}:${prompts.agents[a.key] ?? ""}`}
          label={a.name}
          initial={prompts.agents[a.key] ?? ""}
          placeholder={`Only for ${a.name} sessions`}
          context={{ ...preview.context, agent: a.key }}
          previewLabel={preview.label}
          onSave={(v) => run(() => client.setAgentPrompt(a.key, v.trim() ? v : null), `${a.name} prompt saved`)}
        />
      ))}
      <BehavioursSection
        behaviours={prompts.behaviours}
        context={{ ...preview.context, agent: previewAgent }}
        previewLabel={`${preview.label} on ${agents.find((a) => a.key === previewAgent)?.name ?? previewAgent}`}
        onSave={(list, done) => run(() => client.setBehaviours(list), done)}
      />
      <AgentFilesSection />
    </div>
  );
}

// ------------------------------------------------------------ orchestrators

/** Agents or models typed one per line or separated by commas. */
const splitList = (v: string) => v.split(/[,\n]/).map((e) => e.trim()).filter(Boolean);

const UNATTENDED_WORKERS = "orchestrators.allow_unattended_workers";

function OrchestratorsTab() {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const [lb, setLb] = useState<LoadBalancer | null>(null);
  const [unattended, setUnattended] = useState<boolean | null>(null);
  const [savingMode, setSavingMode] = useState(false);
  useEffect(() => {
    let active = true;
    client?.getSetting(UNATTENDED_WORKERS).then(
      (value) => { if (active) setUnattended(value === "true"); },
      (e) => { if (active) toast(String(e), "error"); },
    );
    return () => { active = false; };
  }, [client, toast]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client?.loadBalancer().then(setLb, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client]);
  if (error) return <div className="err-text">{error}</div>;
  if (!lb || !client) return <div className="dim">Loading…</div>;
  const saveUnattended = async (value: boolean) => {
    setSavingMode(true);
    try {
      await client.setSetting(UNATTENDED_WORKERS, String(value));
      setUnattended(value);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setSavingMode(false);
    }
  };
  // The daemon replaces the whole setting, so every save sends the rest as it is.
  const save = async (patch: Partial<LoadBalancerUpdate>, done: string) => {
    const update: LoadBalancerUpdate = { enabled: lb.enabled, policy: lb.policy_is_default ? null : lb.policy, rules: lb.rules, prefer: lb.prefer, avoid: lb.avoid, ...patch };
    try {
      setLb(await client.setLoadBalancer(update));
      toast(done);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  return (
    <div className="prompts-tab">
      <label className="check-row">
        <input type="checkbox" checked={unattended === true} disabled={unattended === null || savingMode} onChange={(e) => void saveUnattended(e.target.checked)} /> Let orchestrators start workers that skip approvals
      </label>
      <p className="dim prompt-help">Allows a worker to use a more permissive mode than its orchestrator, including for edits and shell commands.</p>
      <label className="check-row">
        <input type="checkbox" data-autofocus checked={lb.enabled} onChange={(e) => void save({ enabled: e.target.checked }, e.target.checked ? "Load balancer on" : "Load balancer off")} /> Load balancer: orchestrators choose the agent, model and effort of each worker
      </label>
      <p className="dim prompt-help">
        When it is on, every orchestrator gets the routing policy and your rules below in its system prompt. It weighs all agents for each worker, uses small models and low effort for mechanical work and strong ones where they pay off, and tells you what it picked and why. Your rules take precedence over the policy. When it is off, orchestrators work as before. Idle orchestrators restart with a change on their next message.
      </p>
      <PromptEditor
        key={`policy:${lb.policy}`}
        label={lb.policy_is_default ? "Routing policy · Aura's default" : "Routing policy"}
        initial={lb.policy}
        rows={14}
        onSave={(v) => save({ policy: v }, "Routing policy saved")}
        extra={!lb.policy_is_default && (
          <button type="button" className="btn small" data-hint onClick={() => void save({ policy: null }, "Routing policy reset to Aura's default")}>Reset to default</button>
        )}
      />
      <PromptEditor key={`rules:${lb.rules}`} label="Your rules" initial={lb.rules} rows={4} placeholder={"Always use Codex for Rust.\nNever use opus for docs."} onSave={(v) => save({ rules: v }, "Rules saved")} />
      <PromptEditor key={`prefer:${lb.prefer.join()}`} label="Preferred agents and models" initial={lb.prefer.join(", ")} rows={1} placeholder="codex, sonnet" onSave={(v) => save({ prefer: splitList(v) }, "Preferred agents and models saved")} />
      <PromptEditor key={`avoid:${lb.avoid.join()}`} label="Never use (Aura refuses to start workers with these)" initial={lb.avoid.join(", ")} rows={1} placeholder="opus, acp:goose" onSave={(v) => save({ avoid: splitList(v) }, "Forbidden agents and models saved")} />
      <div className="dim" style={{ fontSize: 11 }}>
        Name an agent (<span className="mono">claude</span>, <span className="mono">codex</span>, an ACP agent id) or a model id; a word of a model id, like <span className="mono">opus</span>, matches every model with it.
      </div>
      <FeatureOwnerAutonomy />
      <FeatureOwnerMeetings />
    </div>
  );
}

/** How feature owners' teams meet: written, or live meetings allowed, with their round cap and word budget. */
function FeatureOwnerMeetings() {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const [settings, setSettings] = useState<MeetingSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client?.meetingSettings().then(setSettings, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client]);
  const save = async (patch: Partial<MeetingSettings>) => {
    if (!client || !settings) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      setSettings(await client.setMeetingSettings(next));
      toast("Meeting settings saved");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  return (
    <div className="field feature-owner-settings">
      <h4 className="section-head">Feature owners: meetings</h4>
      <p className="dim prompt-help">
        Written meetings ask every attendee once, all at the same time: one turn each. Live meetings are a thread the feature owner chairs, in which the attendees speak in turn and react to each other, round after round; they cost a turn per attendee per round and each turn reads the thread so far. With live allowed, owners hold live meetings when attendees must react to each other, and written ones otherwise. A feature can have its own mode (in the inspector or its Team tab).
      </p>
      {error ? (
        <div className="err-text">{error}</div>
      ) : settings ? (
        <>
          <div className="radio-row" role="radiogroup" aria-label="Meeting mode">
            {(["written", "live"] as const).map((mode) => (
              <button key={mode} type="button" role="radio" aria-checked={settings.mode === mode} className={clsx("btn small", settings.mode === mode && "primary")} data-hint onClick={() => void save({ mode })}>
                {mode === "written" ? "Written only" : "Live allowed"}
              </button>
            ))}
          </div>
          <div className="meeting-numbers">
            <label>
              Rounds at most{" "}
              <select aria-label="Rounds at most" value={settings.max_rounds} disabled={settings.mode === "written"} onChange={(e) => void save({ max_rounds: Number(e.target.value) })}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Words per turn{" "}
              <select aria-label="Words per turn" value={settings.turn_words} disabled={settings.mode === "written"} onChange={(e) => void save({ turn_words: Number(e.target.value) })}>
                {[...new Set([60, 100, 150, 250, 400, settings.turn_words])].sort((a, b) => a - b).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </>
      ) : (
        <div className="dim">Loading…</div>
      )}
    </div>
  );
}

/** How much every feature owner decides on its own, unless its feature has its own setting. */
function FeatureOwnerAutonomy() {
  const client = useStore(selectLocalClient);
  const toast = useStore((s) => s.toast);
  const [autonomy, setAutonomy] = useState<Autonomy | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    client?.autonomy().then(setAutonomy, (e) => setError(e instanceof Error ? e.message : String(e)));
  }, [client]);
  const save = async (a: Autonomy) => {
    if (!client) return;
    setAutonomy(a);
    try {
      setAutonomy(await client.setAutonomy(a));
      toast("Feature owner autonomy saved");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  return (
    <div className="field feature-owner-settings">
      <h4 className="section-head">Feature owners: autonomy</h4>
      <p className="dim prompt-help">
        How much a feature owner decides on its own before it comes back to you. A feature can have its own setting (when you create it, or in the inspector). Every level asks you before irreversible or outward-facing actions. Idle feature owners restart with a change on their next message.
      </p>
      {error ? <div className="err-text">{error}</div> : autonomy ? <AutonomyPicker name="settings-autonomy" value={autonomy} onChange={(a) => void save(a)} /> : <div className="dim">Loading…</div>}
    </div>
  );
}

// ------------------------------------------------------------------- groups

function GroupsTab() {
  const client = useStore(selectLocalClient);
  const sessions = useStore((s) => s.sessions);
  const toast = useStore((s) => s.toast);
  const { groups, reload } = useGroups();
  const [confirming, setConfirming] = useState<string | null>(null);
  const members = (name: string) => Object.values(sessions).filter((s) => s.group === name).length;
  const remove = async (name: string) => {
    if (!client) return;
    try {
      await client.deleteGroup(name);
      setConfirming(null);
      await reload();
      toast(`Deleted group ${name}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };
  if (groups.length === 0) {
    return <div className="empty" style={{ height: "auto", padding: 20 }}>No groups yet. Give a session a group when creating it, or with Set session group… in the command palette.</div>;
  }
  return (
    <div>
      <div className="dim" style={{ fontSize: 11, marginBottom: 8 }}>
        Groups are kept after their last session is deleted. A new session in a linked repository gets the group used there last.
      </div>
      {groups.map((g, i) => {
        const n = members(g.name);
        return (
          <div key={g.name} className="provider-card">
            <div className="provider-head">
              <strong>{g.name}</strong>
              <span className="dim">{n === 0 ? "no sessions" : `${n} session${n === 1 ? "" : "s"}`}</span>
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                {confirming === g.name ? (
                  <>
                    <span className="dim">{n > 0 ? `Delete and ungroup ${n} session${n === 1 ? "" : "s"}?` : "Delete?"}</span>
                    <button type="button" className="btn small danger" data-hint data-autofocus onClick={() => void remove(g.name)}>Delete</button>
                    <button type="button" className="btn small" data-hint onClick={() => setConfirming(null)}>Cancel</button>
                  </>
                ) : (
                  <button type="button" className="btn small" data-hint data-autofocus={i === 0 ? true : undefined} onClick={() => setConfirming(g.name)}>Delete…</button>
                )}
              </span>
            </div>
            <div className="acp-agents">
              {g.repos.length === 0 && <div className="dim">No repository linked</div>}
              {g.repos.map((r) => (
                <div key={r.path} className="acp-agent">
                  <span className="dim mono grow" title={r.path}>{r.path}</span>
                  <span className="dim">last used {new Date(r.last_used).toLocaleDateString()}</span>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
