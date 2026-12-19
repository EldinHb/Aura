import { useEffect, useState } from "react";
import { SOUND_CHOICES, playSound } from "../../lib/sound";
import { useStore, type WaitingSound } from "../../state/store";
import { TEST_PATTERNS_DEFAULT, saveWorkSetting, useWorkSettings, type WorkSettings } from "../../state/workSettings";

const ARCHIVE_DAYS = [1, 3, 7, 14, 30];

/**
 * Settings › General › Work and notifications (spec §4.10, addendum §8):
 * when done work is archived, which work changes notify, the ready sound, how
 * j/k move, which commands count as tests, the Desk and the Handover screen.
 * Kept on this computer's daemon, except the Desk, which is this window's.
 */
export function WorkSettingsSection() {
  const w = useWorkSettings();
  const toast = useStore((s) => s.toast);
  const settings = useStore((s) => s.settings);
  const setSettings = useStore((s) => s.setSettings);
  const [patterns, setPatterns] = useState(w["work.test_patterns"].join("\n"));
  useEffect(() => setPatterns(w["work.test_patterns"].join("\n")), [w]);
  const save = <K extends keyof WorkSettings>(key: K, value: WorkSettings[K]) =>
    saveWorkSetting(key, value).catch((e: unknown) => toast(`Could not save: ${e instanceof Error ? e.message : String(e)}`, "error"));
  const check = (key: "notify.needs_you" | "notify.review" | "notify.failed" | "notify.merged" | "notify.airlock" | "sidebar.jk_opens" | "collision.enabled", label: string) => (
    <label className="check-row">
      <input type="checkbox" checked={w[key]} disabled={!w.loaded} onChange={(e) => void save(key, e.target.checked)} /> {label}
    </label>
  );
  const savePatterns = () => {
    const list = patterns.split("\n").map((p) => p.trim()).filter(Boolean);
    void save("work.test_patterns", list.length ? list : TEST_PATTERNS_DEFAULT);
  };
  return (
    <div className="field wide work-settings" role="group" aria-labelledby="work-settings-head">
      <h4 className="section-head" id="work-settings-head">Work and notifications</h4>
      <div className="field">
        <label htmlFor="done-archive">Archive done work after</label>
        <select id="done-archive" value={w["work.done_archive_days"]} disabled={!w.loaded} onChange={(e) => void save("work.done_archive_days", Number(e.target.value))}>
          {[...new Set([...ARCHIVE_DAYS, w["work.done_archive_days"] || 7])].sort((a, b) => a - b).map((d) => (
            <option key={d} value={d}>{d} {d === 1 ? "day" : "days"}</option>
          ))}
          <option value={0}>Never</option>
        </select>
      </div>
      {check("notify.needs_you", "Notify me when a session needs me")}
      {check("notify.review", "…when work is ready for review")}
      {check("notify.failed", "…when a turn fails or an agent stops")}
      {check("notify.merged", "…when a pull request merges")}
      {check("notify.airlock", "…when an agent's push, pull request or comment waits for my confirmation")}
      <div className="field">
        <label htmlFor="ready-sound">Sound when work is ready</label>
        <div className="row-controls">
          <select
            id="ready-sound"
            value={w["sound.ready"]}
            disabled={!w.loaded}
            onChange={(e) => {
              const sound = e.target.value as WaitingSound;
              void save("sound.ready", sound);
              playSound(sound, settings.waitingSoundVolume, settings.waitingSoundFile);
            }}
          >
            {SOUND_CHOICES.filter((c) => c.value !== "custom" || settings.waitingSoundFile).map((c) => (
              <option key={c.value} value={c.value}>{c.label}</option>
            ))}
          </select>
          <button type="button" className="btn small" data-hint disabled={w["sound.ready"] === "none"} onClick={() => playSound(w["sound.ready"], settings.waitingSoundVolume, settings.waitingSoundFile)}>Play</button>
        </div>
      </div>
      {check("sidebar.jk_opens", "Moving through the sidebar opens sessions")}
      <span className="dim hint-line">Off: j/k move a cursor; press Enter to open.</span>
      {check("collision.enabled", "Warn when worktrees of one repository change the same files")}
      <label className="check-row">
        <input type="checkbox" checked={settings.deskHome} onChange={(e) => setSettings({ deskHome: e.target.checked })} /> Start at the Desk when something needs me
      </label>
      <div className="field">
        <label htmlFor="handover-hours">Show the Handover screen after (hours away, 0 never)</label>
        <input
          id="handover-hours"
          type="number"
          min={0}
          step={0.5}
          defaultValue={w["handover.after_hours"]}
          key={`handover-${w["handover.after_hours"]}-${w.loaded}`}
          disabled={!w.loaded}
          onBlur={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n) && n >= 0) void save("handover.after_hours", n);
          }}
        />
      </div>
      <div className="field wide">
        <label htmlFor="test-patterns">Commands that count as tests</label>
        <textarea id="test-patterns" rows={5} value={patterns} disabled={!w.loaded} onChange={(e) => setPatterns(e.target.value)} onBlur={savePatterns} spellCheck={false} />
        <span className="dim hint-line">One per line. A command that starts with one of these, also after <code>&&</code>, <code>;</code> or <code>|</code>, counts as a test run on the Result card.</span>
      </div>
    </div>
  );
}
