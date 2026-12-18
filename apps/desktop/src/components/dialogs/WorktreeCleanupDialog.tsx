import { useEffect, useState } from "react";
import type { WorktreeCleanupEntry, WorktreeCleanupListing } from "../../gen";
import { useStore } from "../../state/store";
import { Modal } from "../Modal";

type Choice = { discard: boolean; deleteBranch: boolean };

function dirty({ tree }: WorktreeCleanupEntry) {
  return (tree.changed ?? 0) > 0 || (tree.untracked ?? 0) > 0;
}

function defaultPicks(entries: WorktreeCleanupEntry[]) {
  return Object.fromEntries(entries
    .filter(({ tree, live_session }) => tree.merged && tree.changed === 0 && tree.untracked === 0 && tree.ignored === 0 && !tree.blocker && !live_session)
    .map(({ tree }) => [tree.path, { discard: false, deleteBranch: false }]));
}

function branchName({ tree }: WorktreeCleanupEntry) {
  return tree.branch ?? (tree.head ? `Detached HEAD · ${tree.head.slice(0, 7)}` : "Detached HEAD");
}

export function WorktreeCleanupDialog({ cwd }: { cwd?: string }) {
  const client = useStore((s) => s.client);
  const close = useStore((s) => s.closeDialog);
  const toast = useStore((s) => s.toast);
  const [repos, setRepos] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const [root, setRoot] = useState("");
  const [path, setPath] = useState("");
  const [report, setReport] = useState<WorktreeCleanupListing | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!client) return;
    let active = true;
    const known = client.projects().then((projects) => projects.filter((p) => p.repo).map((p) => p.path)).catch(() => []);
    const preferred = cwd ? client.gitMainRepoRoot(cwd).catch(() => null) : Promise.resolve(null);
    void Promise.all([known, preferred]).then(([projects, selected]) => {
      if (!active) return;
      const paths = [...new Set(selected ? [selected, ...projects] : projects)];
      setRepos(paths);
      setRoot(paths[0] ?? "");
      setReady(true);
    });
    return () => { active = false; };
  }, [client, cwd]);

  useEffect(() => {
    if (!client || !root) return;
    let active = true;
    void client.gitListWorktreeCleanup(root).then((listing) => {
      if (!active) return;
      setReport(listing);
      setChoices(defaultPicks(listing.entries));
    }).catch((err) => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [client, root]);

  const openRepo = (next: string) => {
    if (!next || next === root) return;
    setError("");
    setReport(null);
    setChoices({});
    setRoot(next);
    setRepos((current) => current.includes(next) ? current : [...current, next]);
  };

  const toggle = (path: string, checked: boolean) => {
    setChoices((current) => {
      const next = { ...current };
      if (checked) next[path] = { discard: false, deleteBranch: false };
      else delete next[path];
      return next;
    });
  };

  const selected = report?.entries.filter(({ tree }) => choices[tree.path]) ?? [];
  const discarding = selected.some(({ tree }) => choices[tree.path].discard);
  const ignored = selected.reduce((total, { tree }) => total + (tree.ignored ?? 0), 0);
  const toConfirm = selected.filter(({ tree }) => choices[tree.path].discard || (tree.ignored ?? 0) > 0);
  const canRemove = selected.length > 0 && selected.every((entry) => !dirty(entry) || choices[entry.tree.path].discard);

  const remove = async () => {
    if (!client || !report || busy || !canRemove) return;
    setBusy(true);
    setConfirm(false);
    setError("");
    const errors: string[] = [];
    const removed = new Set<string>();
    for (const entry of selected) {
      const { tree } = entry;
      const choice = choices[tree.path];
      try {
        const result = await client.gitRemoveWorktree(report.root, {
          path: tree.path, branch: tree.branch, head: tree.head,
          discard_changes: choice.discard, delete_branch: choice.deleteBranch,
          changed: tree.changed, untracked: tree.untracked, ignored: tree.ignored,
        });
        removed.add(tree.path);
        if (result.branch_error) errors.push(`${branchName(entry)} was removed. Could not delete its local branch. ${result.branch_error}`);
      } catch (err) {
        errors.push(`${branchName(entry)} · ${String(err)}`);
      }
    }
    try {
      setReport(await client.gitListWorktreeCleanup(report.root));
    } catch (err) {
      setReport({ ...report, entries: report.entries.filter(({ tree }) => !removed.has(tree.path)) });
      errors.push(String(err));
    }
    setChoices({});
    setBusy(false);
    setError(errors.join("\n"));
    if (removed.size) toast(`Removed ${removed.size} worktree${removed.size === 1 ? "" : "s"}`);
  };

  if (confirm) {
    return (
      <Modal key="confirm" title={discarding ? "Discard worktree changes?" : "Remove ignored files?"} onClose={() => setConfirm(false)} footer={
        <>
          <button type="button" className="btn" data-hint data-autofocus onClick={() => setConfirm(false)}>Back</button>
          <button type="button" className="btn danger" data-hint onClick={() => void remove()}>{discarding ? "Discard changes and remove" : "Remove worktrees and ignored files"}</button>
        </>
      }>
        {discarding && <p>Uncommitted changes and untracked files in these worktrees will be permanently deleted.</p>}
        {ignored > 0 && <p>Removal will also permanently delete {ignored} ignored {ignored === 1 ? "entry" : "entries"}, including the contents of ignored directories.</p>}
        <ul>{toConfirm.map((entry) => <li key={entry.tree.path}>{branchName(entry)} <span className="dim">{entry.tree.path}</span></li>)}</ul>
      </Modal>
    );
  }

  return (
    <Modal key="list" title="Clean up worktrees" width={780} className="worktree-cleanup"
      onClose={busy ? () => {} : close} footer={
        <>
          <button type="button" className="btn" data-hint onClick={close} disabled={busy}>Close</button>
          <button type="button" className="btn danger" data-hint disabled={busy || !canRemove}
            onClick={() => toConfirm.length ? setConfirm(true) : void remove()}>
            {busy ? "Removing…" : `Remove ${selected.length} worktree${selected.length === 1 ? "" : "s"}${ignored ? ` · ${ignored} ignored` : ""}`}
          </button>
        </>
      }>
      {repos.length > 0 && (
        <label className="field">
          <span>Repository</span>
          <select value={root} onChange={(e) => openRepo(e.target.value)} disabled={busy}>
            {repos.map((repo) => <option key={repo} value={repo}>{repo}</option>)}
          </select>
        </label>
      )}
      <form className="worktree-repo-form" onSubmit={(e) => { e.preventDefault(); openRepo(path.trim()); }}>
        <label className="field">
          <span>Open a repository by path</span>
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/path/to/repository" disabled={busy || !ready} />
        </label>
        <button type="submit" className="btn" disabled={busy || !ready || !path.trim()}>Open</button>
      </form>
      {(!ready || (root && !report && !error)) && <p role="status" className="dim">Loading worktrees…</p>}
      {error && <p role="alert" className="err-text worktree-cleanup-error">{error}</p>}
      {report?.base && <p className="dim">Merge status against <span className="mono">{report.base}</span></p>}
      {report?.entries.length === 0 && <p className="dim">No Aura worktrees in this repository.</p>}
      <div className="cleanup-list" role="group" aria-label="Worktrees">
        {report?.entries.map((entry) => {
          const { tree, sessions, live_session } = entry;
          const choice = choices[tree.path];
          const blocker = tree.blocker ?? (live_session ? "In use by a session" : null);
          return (
            <div className="worktree-cleanup-row" key={tree.path}>
              <label className="worktree-cleanup-name">
                <input type="checkbox" checked={!!choice} disabled={busy || !!blocker}
                  onChange={(e) => toggle(tree.path, e.target.checked)} />
                <span className="mono" title={tree.path}>{branchName(entry)}</span>
              </label>
              <span className="dim">{sessions.join(", ") || "No session"}</span>
              <div className="worktree-cleanup-details">
                <span className="chip">{tree.merged === null ? "Merge status unknown" : tree.merged ? (tree.squash_merged ? "Merged (squash)" : "Merged") : "Unmerged"}</span>
                <span className="dim">{tree.changed === null ? "Files unavailable" : `${tree.changed} changed · ${tree.untracked} untracked · ${tree.ignored} ignored`}</span>
                <span className="dim">{tree.unpushed === null ? "Unpushed unknown" : `${tree.unpushed} unpushed`}</span>
                {tree.last_commit && <time className="dim" dateTime={tree.last_commit} title={new Date(tree.last_commit).toLocaleString()}>
                  Last commit {new Date(tree.last_commit).toLocaleDateString()}
                </time>}
              </div>
              {blocker && <span className="dim">{blocker}</span>}
              {choice && !blocker && (
                <div className="worktree-cleanup-details">
                  {dirty(entry) && <label className="err-text">
                    <input type="checkbox" checked={choice.discard} disabled={busy}
                      onChange={(e) => setChoices({ ...choices, [tree.path]: { ...choice, discard: e.target.checked } })} /> Discard changes
                  </label>}
                  {tree.can_delete_branch && <label>
                    <input type="checkbox" checked={choice.deleteBranch} disabled={busy}
                      onChange={(e) => setChoices({ ...choices, [tree.path]: { ...choice, deleteBranch: e.target.checked } })} /> Delete local branch
                  </label>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
