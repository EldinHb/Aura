import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../Modal";
import { LOCAL, useStore } from "../../state/store";
import type { Autonomy, DirEntry, ModelInfo, Project, SessionMode } from "../../gen";
import { setFocus } from "../../commands/core";
import { basename } from "../../lib/platform";
import { physicalKey } from "../../lib/keymap";
import clsx from "clsx";
import { providerChoices } from "../../lib/acp";
import { useGroups } from "../../state/groups";
import { NewSessionModFields } from "../../mods/Slots";
import { folderOf } from "../../lib/sessionFolder";
import { AutonomyPicker } from "../AutonomyPicker";
import { describeAutonomy } from "../../lib/features";
import { DEFAULT_BRANCH_PATTERN, expandBranch, formOf, templateOf, templates as templateApi, useTemplates, type SessionForm } from "../../features/templates/state";
import type { SessionTemplate } from "../../gen";
import { NOT_ON_REMOTE } from "../../lib/remoteCapabilities";
import type { FixPreset } from "../../views/work/fix";
import { useComputers, computerName } from "../../state/computers";

const RECENT_DIRS_KEY = "aura.recentDirs";
/** Rows the directory browser renders; the arrow keys stay within them. */
const MAX_DIR_ROWS = 12;

function loadRecentDirs(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_DIRS_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}
function pushRecentDir(dir: string) {
  const next = [dir, ...loadRecentDirs().filter((d) => d !== dir)].slice(0, 8);
  try {
    localStorage.setItem(RECENT_DIRS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}
// Branch names cannot contain spaces: turn each into a hyphen in place, keeping the caret where it was.
function hyphenateSpaces(input: HTMLInputElement): string {
  const { selectionStart, selectionEnd } = input;
  const value = input.value.replace(/\s/g, "-");
  if (value !== input.value) {
    input.value = value;
    input.setSelectionRange(selectionStart, selectionEnd);
  }
  return value;
}
function caretAtEnd(input: HTMLInputElement): boolean {
  return input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
}
function parentDir(p: string): string {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  return i <= 0 ? "/" : t.slice(0, i);
}

export function NewSessionDialog({ preset, cwd: presetCwd, featureOwner: presetOwner, fix }: { preset?: string; cwd?: string; featureOwner?: boolean; fix?: FixPreset }) {
  // The computer the dialog was opened on: the session is made there or not at all.
  const [origin] = useState(() => useStore.getState().computer);
  // Its client while it is shown; none once another computer is.
  const client = useStore((s) => (s.computer === origin ? s.client : null));
  // On a remote computer: no terminals, no file browsing; folders come from its known projects.
  const remote = origin !== LOCAL;
  const computerLabel = useComputers((s) => (remote || s.remotes.length > 0 ? computerName(origin, s.remotes) : null));
  const allProviders = useStore((s) => s.providers);
  const providers = useMemo(() => (remote ? allProviders.filter((p) => p.kind !== "terminal") : allProviders), [remote, allProviders]);
  const settings = useStore((s) => s.settings);
  const selected = useStore((s) => (s.selectedId ? s.sessions[s.selectedId] : null));
  const closeDialog = useStore((s) => s.closeDialog);
  const toast = useStore((s) => s.toast);
  const select = useStore((s) => s.select);
  // New sessions go into the workspace the sidebar shows, unless a template names another.
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const workspace = useStore((s) => (s.workspaces.length ? s.workspaces.find((w) => w.id === (workspaceId ?? s.activeWorkspace)) ?? s.workspaces.find((w) => w.id === s.activeWorkspace) ?? null : null));
  const templateList = useTemplates((s) => s.templates);
  // The template picked last, and what it sets once its provider's options are known.
  const [template, setTemplate] = useState<SessionTemplate | null>(null);
  const pendingTemplate = useRef<SessionForm | null>(null);
  const [savingAs, setSavingAs] = useState<string | null>(null);

  const available = useMemo(() => providerChoices(providers), [providers]);
  // A choice key: a provider kind, or `acp:<agent>` for an ACP agent.
  const [choiceKey, setChoiceKey] = useState<string>(() => {
    const want = fix?.choiceKey ?? (preset === "worktree" ? settings.defaultProvider : preset ?? settings.defaultProvider);
    return available.some((c) => c.key === want) ? want : available[0]?.key ?? "terminal";
  });
  const choice = available.find((c) => c.key === choiceKey) ?? { key: "terminal", kind: "terminal" as const, agent: null, label: "Terminal", version: null };
  const provider = choice.kind;
  // ACP agents only report their models and modes once a session exists, and
  // have no terminal mode Aura could switch to.
  const isAcp = provider === "acp";
  // A session opened since the last provider refresh may have advertised
  // new modes. Refresh on entry without creating an agent just to probe it.
  const [acpAgents, setAcpAgents] = useState(allProviders.find((p) => p.kind === "acp")?.agents ?? []);
  useEffect(() => {
    if (!isAcp || !client) return;
    let active = true;
    client.providers().then((items) => {
      if (active) setAcpAgents(items.find((p) => p.kind === "acp")?.agents ?? []);
    }).catch(() => {});
    return () => { active = false; };
  }, [client, isAcp]);
  const acpModes = acpAgents.find((a) => a.id === choice.agent)?.permission_modes ?? [];
  const [dir, setDir] = useState(presetCwd ?? (selected && folderOf(selected)) ?? (remote ? "" : settings.defaultCwd) ?? "");
  // A remote computer's known projects (`orchestrator.projects`): where its sessions may work.
  const [projects, setProjects] = useState<Project[]>([]);
  const [home, setHome] = useState<string>("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [dirIndex, setDirIndex] = useState(0);
  const [title, setTitle] = useState(fix?.title ?? "");
  const [group, setGroup] = useState("");
  // Until the user edits the group, it follows the group linked to the directory's repository.
  const [groupTouched, setGroupTouched] = useState(false);
  const [groupFromRepo, setGroupFromRepo] = useState(false);
  const [mode, setMode] = useState<SessionMode>(provider === "terminal" ? "terminal" : "structured");
  const [command, setCommand] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [permission, setPermission] = useState("");
  const [sandbox, setSandbox] = useState("");
  const [repoRoot, setRepoRoot] = useState<string | null>(null);
  const [worktree, setWorktree] = useState(preset === "worktree");
  const [branch, setBranch] = useState("");
  const [prompt, setPrompt] = useState(fix?.brief ?? "");
  // An envelope for the new session (or feature), and its critic (addendum §2.4, §4.4).
  const [capUsd, setCapUsd] = useState("");
  const [capMinutes, setCapMinutes] = useState("");
  const [critic, setCritic] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [orchestrator, setOrchestrator] = useState(false);
  // A feature owner orchestrates too: it owns one feature and staffs a team for it.
  const [featureOwner, setFeatureOwner] = useState(!!presetOwner);
  const owns = provider !== "terminal" && featureOwner;
  const [goal, setGoal] = useState("");
  // The feature's own autonomy; null follows the setting for every feature owner.
  const [autonomy, setAutonomy] = useState<Autonomy | null>(null);
  const [globalAutonomy, setGlobalAutonomy] = useState<Autonomy | null>(null);
  // A terminal cannot orchestrate, whatever the box said before the provider changed.
  const orchestrates = provider !== "terminal" && (orchestrator || featureOwner);
  // An orchestrator belongs to no folder unless the user gives it one.
  const [orchestratorFolder, setOrchestratorFolder] = useState(false);
  // A fix of a merged session works where the daemon puts it: a new branch from the updated base.
  const noFolder = (orchestrates && !orchestratorFolder) || !!fix;
  // What mods' fields add (picked issues, say), by field: prompt text and data for the new session.
  const [contributions, setContributions] = useState<Record<string, { prompt?: string; data?: unknown }>>({});
  const onContribution = useCallback((key: string, c: { prompt?: string; data?: unknown } | null) => {
    setContributions((all) => {
      const { [key]: _, ...rest } = all;
      return c ? { ...rest, [key]: c } : rest;
    });
  }, []);
  const [busy, setBusy] = useState(false);
  const dirInput = useRef<HTMLInputElement>(null);
  const dirBrowser = useRef<HTMLDivElement>(null);

  const caps = providers.find((p) => p.kind === provider)?.capabilities;
  // The efforts of the model picked (or of the default one).
  const efforts = (models.find((m) => m.id === model) ?? models.find((m) => m.is_default))?.efforts ?? [];
  const { names: groups } = useGroups();

  useEffect(() => {
    if (owns && !remote) client?.autonomy().then(setGlobalAutonomy, () => {});
  }, [client, owns, remote]);

  useEffect(() => {
    if (!remote) return;
    client?.projects().then(
      (ps) => {
        setProjects(ps);
        // Start in its most recently used project.
        setDir((d) => d || ps[0]?.path || "");
      },
      () => setProjects([]),
    );
  }, [client, remote]);

  useEffect(() => {
    if (remote) return;
    client
      ?.home()
      .then((h) => {
        if (h) {
          setHome(h);
          setDir((d) => d || h);
        }
      })
      .catch(() => {});
  }, [client, remote]);

  useEffect(() => {
    // A template's options for this provider, or the provider's defaults.
    const t = pendingTemplate.current;
    pendingTemplate.current = null;
    setMode(t ? t.mode : provider === "terminal" ? "terminal" : "structured");
    setModel(t?.model ?? "");
    setEffort(t?.effort ?? "");
    setPermission(t?.permission ?? "");
    setSandbox(t?.sandbox ?? "");
    if (client && provider !== "terminal" && provider !== "acp") client.models(provider).then(setModels).catch(() => setModels([]));
    else setModels([]);
  }, [provider, choiceKey, client]);

  // Directory browser
  const expandedDir = useMemo(() => (dir === "~" ? home : dir.startsWith("~/") ? home + dir.slice(1) : dir), [dir, home]);
  const listBase = useMemo(() => {
    if (!expandedDir) return "";
    return expandedDir.endsWith("/") ? expandedDir : parentDir(expandedDir);
  }, [expandedDir]);
  const partial = useMemo(() => (expandedDir.endsWith("/") ? "" : basename(expandedDir)), [expandedDir]);

  useEffect(() => {
    if (!client || remote) return;
    if (!expandedDir) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    client
      .listDir(listBase || "/", partial.startsWith("."))
      .then((es) => {
        if (cancelled) return;
        setEntries(es.filter((e) => e.is_dir && e.name.toLowerCase().startsWith(partial.toLowerCase())));
        setDirIndex(0);
      })
      .catch(() => !cancelled && setEntries([]));
    return () => {
      cancelled = true;
    };
  }, [client, remote, listBase, partial, expandedDir]);

  useEffect(() => {
    if (!client || !expandedDir) return;
    if (remote) {
      // The project the folder is in, if it is a repository.
      const clean = expandedDir.replace(/\/+$/, "");
      const p = projects.find((x) => clean === x.path || clean.startsWith(`${x.path}/`));
      setRepoRoot(p?.repo ? p.path : null);
      return;
    }
    let cancelled = false;
    client
      .gitRepoRoot(expandedDir)
      .then((r) => !cancelled && setRepoRoot(r))
      .catch(() => !cancelled && setRepoRoot(null));
    return () => {
      cancelled = true;
    };
  }, [client, expandedDir, remote, projects]);

  useEffect(() => {
    if (!client || groupTouched || remote) return;
    if (!expandedDir || noFolder) {
      setGroup("");
      setGroupFromRepo(false);
      return;
    }
    let cancelled = false;
    client
      .groupForDir(expandedDir)
      .then((g) => {
        if (cancelled) return;
        setGroup(g ?? "");
        setGroupFromRepo(!!g);
      })
      .catch(() => {
        if (cancelled) return;
        setGroup("");
        setGroupFromRepo(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, remote, expandedDir, groupTouched, noFolder]);

  // Recent folders are this computer's.
  const recentDirs = useMemo(() => (remote ? [] : loadRecentDirs()), [remote]);
  const showRecent = !partial && recentDirs.length > 0 && (dir === "" || dir === home || dir === home + "/");
  type BrowserRow = { path: string; label: string; git: boolean; recent?: boolean };
  const browserRows = useMemo<BrowserRow[]>(() => {
    if (remote) {
      // The remote's projects matching what is typed (all of them while a project is picked as it
      // is); a folder inside one is typed out.
      const typed = dir.trim().replace(/\/+$/, "");
      const q = projects.some((p) => p.path === typed) ? "" : typed.toLowerCase();
      return projects
        .filter((p) => !q || p.path.toLowerCase().includes(q))
        .filter((p) => p.path !== typed)
        .map((p) => ({ path: p.path, label: p.path, git: p.repo }))
        .slice(0, MAX_DIR_ROWS);
    }
    const rows: BrowserRow[] = showRecent ? recentDirs.map((p) => ({ path: p, label: home ? p.replace(home, "~") : p, git: false, recent: true })) : [];
    return rows.concat(entries.map((e) => ({ path: e.path, label: e.name, git: e.is_git_repo }))).slice(0, MAX_DIR_ROWS);
  }, [remote, projects, dir, showRecent, recentDirs, entries, home]);

  useEffect(() => {
    dirBrowser.current?.querySelector<HTMLElement>(".list-item.active")?.scrollIntoView({ block: "nearest" });
  }, [dirIndex, browserRows]);

  useEffect(() => {
    if (!branch && (title || worktree)) setBranch(`aura/${slug(title) || new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`);
  }, [title, worktree]); // eslint-disable-line react-hooks/exhaustive-deps

  const descend = (path: string) => {
    // A remote's project is picked as it is: there is no browsing into it.
    setDir(remote ? path : path.replace(/\/+$/, "") + "/");
    setDirIndex(0);
  };

  // The first prompt with what mods' fields add to it.
  const withExtras = useCallback(
    (text: string) => [text, ...Object.values(contributions).map((c) => c.prompt?.trim()).filter(Boolean)].filter(Boolean).join("\n\n"),
    [contributions],
  );

  const submit = useCallback(async () => {
    if (busy) return;
    if (useStore.getState().computer !== origin) {
      toast(`Nothing was created: this dialog was for ${computerName(origin)}, and another computer is shown now.`, "error");
      closeDialog();
      return;
    }
    if (!client) return;
    // An empty directory gives an orchestrator none: the daemon makes it one of its own.
    const cwd = noFolder ? "" : expandedDir.replace(/\/+$/, "") || home || "/";
    setBusy(true);
    try {
      const argv = command.trim() ? command.trim().split(/\s+/) : null;
      const s = await client.createSession({
        provider,
        agent: choice.agent,
        cwd,
        title: title.trim() || null,
        group: group.trim() || null,
        mode: orchestrates ? "structured" : mode,
        command: provider === "terminal" && argv ? argv : null,
        model: model || null,
        effort: effort || null,
        permission_mode: permission || null,
        sandbox_mode: sandbox || null,
        worktree: !noFolder && worktree && repoRoot && branch.trim() ? { branch: branch.trim(), base: null, path: null } : null,
        // A feature owner starts on its goal.
        initial_prompt: owns ? goal.trim() || null : (mode === "structured" || orchestrates) && withExtras(prompt.trim()) ? withExtras(prompt.trim()) : null,
        system_prompt: provider !== "terminal" && systemPrompt.trim() ? systemPrompt : null,
        orchestrator: orchestrates,
        orchestrator_id: null,
        feature_owner: owns,
        feature_goal: owns ? goal.trim() || null : null,
        autonomy: owns ? autonomy : null,
        workspace: workspace?.id ?? null,
        follows: fix?.follows ?? null,
        follow_mode: fix ? "new_branch" : null,
      });
      if (cwd && !remote) pushRecentDir(cwd);
      // Each key of a field's `data` becomes that mod's data on the new session (mods are this computer's).
      for (const [key, c] of remote ? [] : Object.entries(contributions)) {
        if (noFolder || !c.data || typeof c.data !== "object") continue;
        const modId = key.slice(0, key.indexOf(":"));
        for (const [k, value] of Object.entries(c.data as Record<string, unknown>)) {
          await client.call("mods.session_data.set", { id: modId, sessionId: s.id, key: k, value }).catch((e) =>
            toast(`Session created, but ${modId} could not store ${k}: ${e instanceof Error ? e.message : e}`, "error"));
        }
      }
      // A cap and the critic are set on the session once it exists; a failure leaves the session.
      const capOf = (v: string) => (v.trim() && Number(v) > 0 ? Number(v) : null);
      if (provider !== "terminal" && (capOf(capUsd) !== null || capOf(capMinutes) !== null)) {
        const scope = owns ? { kind: "feature" as const, owner_id: s.id } : { kind: "session" as const, session_id: s.id };
        await client.envelopeSet(scope, { cap_usd: capOf(capUsd), cap_minutes: capOf(capMinutes) }).catch((e) => toast(`Session created, but its envelope was not set: ${e instanceof Error ? e.message : e}`, "error"));
      }
      if (critic && provider !== "terminal") {
        await client.workSetCritic(s.id, true).catch((e) => toast(`Session created, but its critic is off: ${e instanceof Error ? e.message : e}`, "error"));
      }
      select(s.id);
      closeDialog();
      setFocus("main");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  }, [client, origin, remote, busy, expandedDir, home, noFolder, command, provider, choice.agent, title, group, mode, model, effort, permission, sandbox, worktree, repoRoot, branch, prompt, systemPrompt, orchestrates, owns, goal, autonomy, contributions, withExtras, select, closeDialog, toast, workspace, fix, capUsd, capMinutes, critic]);

  // What the dialog holds, as a template sees it.
  const form = (): SessionForm => ({
    choiceKey, kind: owns ? "feature_owner" : orchestrates ? "orchestrator" : "agent", dir: noFolder ? "" : expandedDir, ownFolder: orchestrates && !noFolder,
    title, group, mode, command, model, effort, permission, sandbox, worktree: worktree && !!repoRoot,
    branchPattern: template?.branch_pattern ?? DEFAULT_BRANCH_PATTERN, autonomy: owns ? autonomy : null, systemPrompt,
    prompt: owns ? goal : prompt, workspace: workspaceId,
  });
  /** Fill the dialog from a template; the user can still change anything before creating. */
  const applyTemplate = (t: SessionTemplate) => {
    const f = formOf(t, form());
    if (remote && f.mode === "terminal") {
      // A remote computer makes no terminal sessions; the template's other options still apply.
      toast(`${t.name}: terminal sessions: ${NOT_ON_REMOTE.toLowerCase()}; using structured`, "warn");
      f.mode = "structured";
    }
    setTemplate(t);
    const sameProvider = f.choiceKey === choiceKey && available.some((c) => c.key === f.choiceKey);
    if (!available.some((c) => c.key === f.choiceKey)) toast(`${t.name}: ${f.choiceKey} is not available here; keeping ${choice.label}`, "warn");
    else if (sameProvider) {
      setMode(f.mode); setModel(f.model); setEffort(f.effort); setPermission(f.permission); setSandbox(f.sandbox);
    } else {
      pendingTemplate.current = f;
      setChoiceKey(f.choiceKey);
    }
    setOrchestrator(f.kind === "orchestrator");
    setFeatureOwner(f.kind === "feature_owner");
    setOrchestratorFolder(f.ownFolder);
    if (t.cwd) setDir(f.dir);
    setGroupTouched(!!t.group);
    if (t.group) setGroup(f.group);
    setCommand(f.command);
    setWorktree(f.worktree);
    setBranch(f.worktree ? expandBranch(t.branch_pattern, title, t.name) : "");
    setAutonomy(f.autonomy);
    setSystemPrompt(f.systemPrompt);
    if (f.kind === "feature_owner") setGoal(f.prompt);
    else setPrompt(f.prompt);
    setWorkspaceId(t.workspace && useStore.getState().workspaces.some((w) => w.id === t.workspace) ? t.workspace : null);
  };
  const saveTemplate = async () => {
    const name = savingAs?.trim();
    if (!name) return;
    try {
      const saved = await templateApi.create(templateOf(name, form()));
      setTemplate(saved);
      setSavingAs(null);
      toast(`Saved template ${saved.name}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), "error");
    }
  };

  const onDirKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setDirIndex((i) => Math.min(browserRows.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setDirIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && !(e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const row = browserRows[dirIndex];
      if (row) descend(row.path);
    } else if (e.key === "Tab" && !e.shiftKey && browserRows[dirIndex] && partial) {
      e.preventDefault();
      descend(browserRows[dirIndex].path);
    } else if (e.key === "ArrowRight" && browserRows[dirIndex] && caretAtEnd(e.currentTarget)) {
      e.preventDefault();
      descend(browserRows[dirIndex].path);
    } else if (e.key === "Backspace" && !remote && !partial && expandedDir && expandedDir !== "/") {
      e.preventDefault();
      setDir(parentDir(expandedDir) === "/" ? "/" : parentDir(expandedDir) + "/");
    }
  };

  return (
    <Modal
      title={
        <>
          <span>New session</span>
          {workspace && <span className="dim" style={{ fontWeight: 400 }} title={workspace.name}>in {workspace.name}</span>}
          {computerLabel && <span className="chip new-session-computer" title="The computer the session runs on">on {computerLabel}</span>}
          <span className="dim" style={{ marginLeft: "auto", fontWeight: 400 }}>
            <kbd>⌘↩</kbd> create
          </span>
        </>
      }
      width={720}
      className="new-session"
      onSubmit={() => void submit()}
      onKeyDown={(e) => {
        if (e.altKey && /^[1-9]$/.test(physicalKey(e))) {
          const c = available[Number(physicalKey(e)) - 1];
          if (c) {
            e.preventDefault();
            setChoiceKey(c.key);
          }
        }
      }}
      footer={
        <>
          {savingAs === null ? (
            <button type="button" className="btn" data-command="new-session.save-template" style={{ marginRight: "auto" }} onClick={() => setSavingAs(template?.name ?? "")}
              title="Keep these options as a template, here and on paired phones">Save as template…</button>
          ) : (
            <span className="template-save" style={{ marginRight: "auto" }}>
              <input type="text" aria-label="Template name" placeholder="Template name" value={savingAs} autoFocus maxLength={60}
                onChange={(e) => setSavingAs(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); void saveTemplate(); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setSavingAs(null); }
                }} />
              <button data-hint type="button" className="btn" disabled={!savingAs.trim()} onClick={() => void saveTemplate()}>Save</button>
            </span>
          )}
          <button type="button" className="btn" data-command="dialog.cancel" onClick={closeDialog}>Cancel <kbd>Esc</kbd></button>
          <button type="button" className="btn primary" data-command="dialog.confirm" disabled={busy} onClick={() => void submit()}>
            {busy ? "Creating…" : "Create"} <kbd>⌘↩</kbd>
          </button>
        </>
      }
    >
      {client && templateList.length > 0 && (
        <div className="field">
          <label>Template</label>
          <div className="radio-row template-row" role="radiogroup" aria-label="Template">
            {templateList.map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={template?.id === t.id} className={clsx("btn small", template?.id === t.id && "primary")} data-command="new-session.template" onClick={() => applyTemplate(t)}>
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="field">
        <label>Provider {available.length > 1 && <span className="dim">(⌥1–{Math.min(9, available.length)})</span>}</label>
        <div className="radio-row" role="radiogroup">
          {available.map((c, i) => (
            <button key={c.key} type="button" role="radio" aria-checked={choiceKey === c.key} className={clsx("btn", choiceKey === c.key && "primary")} data-command="new-session.provider" data-autofocus={i === 0 ? true : undefined} onClick={() => setChoiceKey(c.key)}>
              {c.label} {i < 9 && <kbd>{i + 1}</kbd>}
              {c.version && <span className="dim">{c.version}</span>}
              {c.kind === "acp" && <span className="dim">ACP</span>}
            </button>
          ))}
          {available.length === 0 && <span className="dim">No providers detected.</span>}
        </div>
      </div>

      {provider !== "terminal" && (
        <div className="field">
          <label>
            <input type="checkbox" checked={orchestrator || featureOwner} disabled={featureOwner} onChange={(e) => setOrchestrator(e.target.checked)} style={{ marginRight: 6 }} />
            Orchestrator: starts and directs other sessions
          </label>
          {orchestrator && !featureOwner && <span className="dim" style={{ fontSize: 11 }}>You talk to this agent like in a chat; it hands work to worker sessions of any agent, in any folder or repository, which show up under it.</span>}
          <label>
            <input type="checkbox" checked={featureOwner} onChange={(e) => setFeatureOwner(e.target.checked)} style={{ marginRight: 6 }} />
            Feature owner: owns one feature end to end with a team of specialists
          </label>
          {featureOwner && <span className="dim" style={{ fontSize: 11 }}>An orchestrator that decides, staffs specialists (designers, engineers, a tester, reviewers) and comes back to you only for decisions that are yours. It ends with a delivery report: what was done, why, and how and where to test it.</span>}
        </div>
      )}

      {owns && (
        <>
          <div className="field">
            <label htmlFor="feature-goal">Goal</label>
            <textarea id="feature-goal" rows={4} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="What should the feature do, for whom, and why? (⌘↩ to create)" />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={!!autonomy} onChange={(e) => setAutonomy(e.target.checked ? (globalAutonomy ?? { level: "blocking_decisions", checkpoints: ["after_design", "before_implementation", "before_delivery"] }) : null)} style={{ marginRight: 6 }} />
              Own autonomy for this feature {!autonomy && globalAutonomy && <span className="dim">· otherwise {describeAutonomy(globalAutonomy)}, from Settings → Orchestrators</span>}
              {!autonomy && remote && <span className="dim">· otherwise the remote computer's setting</span>}
            </label>
            {autonomy && <AutonomyPicker name="new-feature-autonomy" value={autonomy} onChange={setAutonomy} />}
          </div>
        </>
      )}

      {fix ? (
        <div className="field">
          <label>Directory</label>
          <span className="dim fix-hint">The PR is merged, so the fix starts on a new branch from {fix.base}.</span>
        </div>
      ) : noFolder ? (
        <div className="field">
          <label>Directory</label>
          <div className="no-folder">
            <span className="dim">None: the {owns ? "feature owner" : "orchestrator"} names a folder for each worker.</span>
            <button type="button" className="btn small" data-command="new-session.folder" onClick={() => setOrchestratorFolder(true)}>Use a folder</button>
          </div>
        </div>
      ) : (
      <div className="field">
        <label>
          Directory {repoRoot && <span className="chip">⎇ git repo</span>}
          {orchestrates && <button type="button" className="btn small folder-toggle" data-command="new-session.folder" onClick={() => setOrchestratorFolder(false)}>No folder</button>}
        </label>
        <input ref={dirInput} type="text" value={dir} onChange={(e) => setDir(e.target.value)} onKeyDown={onDirKey} placeholder={remote ? "A folder in one of its projects" : "~/projects/…"} spellCheck={false} autoComplete="off" />
        {remote && <span className="dim" style={{ fontSize: 11 }}>On a remote computer, sessions work in its known projects (or a folder inside one). Browsing its files: {NOT_ON_REMOTE.toLowerCase()}.</span>}
        {browserRows.length > 0 && (
          <div className="dir-browser" ref={dirBrowser}>
            {browserRows.map((row, i) => (
              <button key={row.path} type="button" className={clsx("list-item", i === dirIndex && "active")} data-hint data-command="new-session.dir" tabIndex={-1} onMouseEnter={() => setDirIndex(i)} onClick={() => descend(row.path)}>
                <span className="grow">{row.recent ? "⟲ " : ""}{row.label}/</span>
                {row.git && <span className="dim">⎇</span>}
              </button>
            ))}
            <div className="dim" style={{ padding: "4px 10px", fontSize: 11 }}>
              {remote ? <><kbd>↑↓</kbd> pick <kbd>↩</kbd> use</> : <><kbd>↑↓</kbd> pick <kbd>↩</kbd>/<kbd>⇥</kbd>/<kbd>→</kbd> descend <kbd>⌫</kbd> up</>}
            </div>
          </div>
        )}
      </div>
      )}

      <div className="two-col">
        <div className="field">
          <label>Title (optional)</label>
          <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`${choice.agent ?? provider} · ${noFolder ? (owns ? "feature owner" : "orchestrator") : basename(expandedDir || "")}`} />
        </div>
        <div className="field">
          <label>Group (optional) {groupFromRepo && !groupTouched && <span className="dim">· from this repository</span>}</label>
          <input
            type="text"
            list="aura-groups-new"
            value={group}
            onChange={(e) => {
              setGroupTouched(true);
              setGroup(e.target.value);
            }}
          />
          <datalist id="aura-groups-new">
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </div>
      </div>

      {!noFolder && !remote && <NewSessionModFields cwd={expandedDir.replace(/\/+$/, "") || null} onChange={onContribution} />}

      {isAcp ? (
        <div className="field">
          {acpModes.length > 0 && (
            <label>Permission mode
              <select value={permission} onChange={(e) => setPermission(e.target.value)}>
                <option value="">Agent default</option>
                {acpModes.map((mode) => (
                  <option key={mode} value={mode}>{mode === "auto-approve" ? "Auto-approve single-use requests, including shell commands" : mode}</option>
                ))}
              </select>
            </label>
          )}
          <span className="dim">Model and mode can be changed once the session has started, if the agent offers them (⌘K → Model, Permission mode).</span>
        </div>
      ) : provider !== "terminal" ? (
        <>
          {!orchestrates && !remote && (
          <div className="field">
            <label>Mode</label>
            <div className="radio-row" role="radiogroup">
              {(["structured", "terminal"] as SessionMode[]).map((m) => (
                <button key={m} type="button" role="radio" aria-checked={mode === m} className={clsx("btn", mode === m && "primary")} data-command="new-session.mode" onClick={() => setMode(m)}>
                  {m === "structured" ? "Structured view" : "Native TUI in terminal"}
                </button>
              ))}
            </div>
          </div>
          )}
          <div className="two-col">
            <div className="field">
              <label>Model</label>
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">provider default</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>{m.display_name || m.id}{m.is_default ? " (default)" : ""}</option>
                ))}
              </select>
            </div>
            {caps?.effort && (efforts.length > 0 || effort) && (
              <div className="field">
                <label>Effort</label>
                <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                  <option value="">model default</option>
                  {[...new Set([...efforts, ...(effort ? [effort] : [])])].map((x) => (
                    <option key={x} value={x}>{x}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="field">
              <label>Permission mode</label>
              <select value={permission} onChange={(e) => setPermission(e.target.value)}>
                <option value="">provider default</option>
                {(caps?.permission_modes ?? []).map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
            {(caps?.sandbox_modes.length ?? 0) > 0 && (
              <div className="field">
                <label>Sandbox</label>
                <select value={sandbox} onChange={(e) => setSandbox(e.target.value)}>
                  <option value="">provider default</option>
                  {caps!.sandbox_modes.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="field">
          <label>Command (empty = login shell)</label>
          <input type="text" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="/bin/zsh -l" spellCheck={false} />
        </div>
      )}

      {repoRoot && !noFolder && (
        <div className="field">
          <label>
            <input type="checkbox" checked={worktree} onChange={(e) => setWorktree(e.target.checked)} style={{ marginRight: 6 }} />
            Create a git worktree for this session
          </label>
          {worktree && <input type="text" value={branch} onChange={(e) => setBranch(hyphenateSpaces(e.target))} placeholder="branch name" spellCheck={false} />}
          {worktree && <span className="dim" style={{ fontSize: 11 }}>Worktree under {repoRoot}/.aura-worktrees/</span>}
        </div>
      )}

      {(mode === "structured" || orchestrates) && provider !== "terminal" && !owns && (
        <div className="field">
          <label>Initial prompt (optional)</label>
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="First message to the agent… (⌘↩ to create)" />
        </div>
      )}

      {provider !== "terminal" && (
        <div className="field new-session-work">
          <label>Cap {owns ? "for the feature" : "(optional)"}</label>
          <div className="row-controls">
            <label>$ <input type="number" min={0} step={0.5} value={capUsd} onChange={(e) => setCapUsd(e.target.value)} placeholder="none" aria-label="Cap in dollars" /></label>
            <label><input type="number" min={0} step={5} value={capMinutes} onChange={(e) => setCapMinutes(e.target.value)} placeholder="none" aria-label="Cap in active minutes" /> min</label>
          </div>
          <span className="dim" style={{ fontSize: 11 }}>At 80 % the agent is asked to wrap up; at 100 % it is stopped and you decide.</span>
          <label className="check-row">
            <input type="checkbox" checked={critic} onChange={(e) => setCritic(e.target.checked)} /> Review results with a critic (read-only; costs tokens)
          </label>
        </div>
      )}

      {provider !== "terminal" && (
        <details className="field prompt-effective" open={!!systemPrompt}>
          <summary>System prompt for this session (optional)</summary>
          <textarea
            className="prompt-input"
            rows={4}
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            placeholder="Added after the global and agent prompts from Settings → Prompts"
          />
        </details>
      )}
    </Modal>
  );
}
