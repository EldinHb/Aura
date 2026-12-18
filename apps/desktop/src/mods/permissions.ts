/** What a mod's permissions mean, in plain words (Settings › Mods and the approval prompt). */
export function describePermissions(p: Record<string, unknown>): string[] {
  const out: string[] = [];
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  if (list(p.process).length) out.push(`Run programs: ${list(p.process).join(", ")}`);
  if (list(p.net).length) out.push(`Reach: ${list(p.net).join(", ")}`);
  if (p.sessions === "read") out.push("Read your sessions and their events");
  if (p.sessions === "write") out.push("Read your sessions, start them and send them messages");
  if (p.git) out.push("Use git in your repositories");
  if (p.agents) out.push("Run agents (read-only) on files");
  if (p.orchestratorTools) out.push("Add tools to orchestrator sessions");
  if (list(p.mods).length) out.push(`Use the mods: ${list(p.mods).join(", ")}`);
  if (list(p.work).includes("pr")) out.push("Report the state of your sessions' pull requests (which moves them between Waiting, Needs you and Done)");
  return out.length ? out : ["Nothing beyond its own storage"];
}

type Remote = { rpc: string[]; events: string[]; settings: string[]; inbox: boolean; notify: boolean };

/** What a mod's `remote` section lets paired computers do, in plain words (Settings › Mods). */
export function describeRemote(r: Remote): string[] {
  const out: string[] = [];
  if (r.rpc.length) out.push(`Paired computers may call: ${r.rpc.join(", ")}`);
  if (r.events.length) out.push(`and receive: ${r.events.join(", ")}`);
  if (r.settings?.length) out.push(`and read the settings: ${r.settings.join(", ")}`);
  if (r.inbox) out.push("Its inbox items show on them");
  if (r.notify) out.push("Its notifications show on them");
  return out.length ? out : ["Nothing: its remote section is empty"];
}

/** The names the manifest's `remote` section has that the user did not allow yet. */
export function grownRemote(manifest: Remote, granted: Remote | null): string[] {
  const has = (list: string[] | undefined, n: string) => !!list?.includes(n);
  const out = [
    ...manifest.rpc.filter((n) => !has(granted?.rpc, n)),
    ...manifest.events.filter((n) => !has(granted?.events, n)),
    ...(manifest.settings ?? []).filter((n) => !has(granted?.settings, n)),
  ];
  if (manifest.inbox && !granted?.inbox) out.push("inbox");
  if (manifest.notify && !granted?.notify) out.push("notifications");
  return [...new Set(out)];
}
