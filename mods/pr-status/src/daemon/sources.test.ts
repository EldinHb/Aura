import { describe, expect, it } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import { NO_GH, type Github } from "@aura/github-client";
import { NOT_SIGNED_IN } from "./ghcli";
import { activate } from "../daemon";
import type { SessionView } from "../shared/types";
import { fakeGithub, prNode, session } from "../test/fixtures";
import { ghReply, rate } from "../test/gh";
import { branchPull, branchQuestion, githubRepo, parseRemotes, parseStatus } from "./branch";
import { MAX_DOC, MAX_LIST, MAX_OPENED, MAX_URL, prCreatedByAirlock, prsCreatedBy, Sources } from "./sources";

const PR = (n: number, repo = "acme/api") => `https://github.com/${repo}/pull/${n}`;
const command = (cmd: string, output: string, kind = "command_exec") => ({ kind, data: { command: cmd, output, exit_code: 0 } });

describe("the PR Aura's Airlock opened for a session", () => {
  it("takes the receipt's URL of a confirmed pr_create, and nothing else", () => {
    const action = (over: object) => ({ kind: "pr_create", status: "done", receipt: { url: "https://github.com/ACME/api/pull/7/" }, ...over });
    expect(prCreatedByAirlock(action({}))).toEqual("https://github.com/ACME/api/pull/7");
    expect(prCreatedByAirlock(action({ status: "staged", receipt: null }))).toBeNull();
    expect(prCreatedByAirlock(action({ status: "failed" }))).toBeNull();
    expect(prCreatedByAirlock(action({ kind: "comment" }))).toBeNull();
    expect(prCreatedByAirlock(action({ receipt: { url: "https://github.com/acme/api/issues/3" } }))).toBeNull();
    expect(prCreatedByAirlock(null)).toBeNull();
  });
});

describe("the PRs a session opened with gh pr create", () => {
  it("takes the URL gh pr create printed, canonical", () => {
    const out = "\nCreating pull request for feat/x into main in acme/api\n\nhttps://github.com/acme/api/pull/42\n";
    expect(prsCreatedBy(command('gh pr create --title "Rate limits" --body-file /tmp/b.md', out))).toEqual([PR(42)]);
    expect(prsCreatedBy(command("git push -u origin HEAD && gh pr create --fill", "https://github.com/ACME/api/pull/7/\n"))).toEqual(["https://github.com/ACME/api/pull/7"]);
    // A shell wrapper, as Codex runs commands.
    expect(prsCreatedBy(command(`bash -lc 'gh pr create --fill'`, `${PR(8)}\n`))).toEqual([PR(8)]);
    expect(prsCreatedBy(command("gh  pr  create", `  ${PR(9)}  `))).toEqual([PR(9)]);
  });

  it("takes nothing from messages, other commands, or URLs inside other output", () => {
    // A URL in the agent's or the user's text, however it is worded.
    for (const kind of ["agent_message", "user_message", "reasoning", "tool_call", "mcp_call"]) {
      expect(prsCreatedBy({ kind, data: { command: "gh pr create", output: PR(1) } })).toEqual([]);
    }
    expect(prsCreatedBy({ kind: "agent_message", text: `I ran gh pr create: ${PR(1)}`, data: {} } as any)).toEqual([]);
    // Other gh commands print PR URLs too.
    expect(prsCreatedBy(command("gh pr view 12 --json url -q .url", `${PR(12)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr list", `${PR(12)}\tFix\tfeat/x\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr checkout 12", `${PR(12)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("echo gh pr creates", `${PR(12)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("ghx pr create", `${PR(12)}\n`))).toEqual([]);
    // A URL that is not alone on its line (a body, a log line) is not the created PR.
    expect(prsCreatedBy(command("gh pr create --fill", `Follows up ${PR(3)}\nsee ${PR(4)} too\n${PR(5, "acme/api")}/files extra\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr create --fill", "https://github.com/acme/api/issues/3\n"))).toEqual([]);
    expect(prsCreatedBy(command("gh pr create --fill", `https://github.com/acme/${"r".repeat(MAX_URL)}/pull/1\n`))).toEqual([]);
    // Odd shapes.
    expect(prsCreatedBy(null)).toEqual([]);
    expect(prsCreatedBy({ kind: "command_exec", data: { command: ["gh", "pr", "create"], output: PR(1) } })).toEqual([]);
    expect(prsCreatedBy({ kind: "command_exec", data: { command: "gh pr create", output: null } })).toEqual([]);
  });

  it("finds gh pr create with gh's flags, by a path, or behind a comment-free shell wrapper", () => {
    expect(prsCreatedBy(command("gh --repo acme/api pr create --fill", `${PR(10)}\n`))).toEqual([PR(10)]);
    expect(prsCreatedBy(command("gh -R acme/api pr create --fill", `${PR(10)}\n`))).toEqual([PR(10)]);
    expect(prsCreatedBy(command("/opt/homebrew/bin/gh pr create --fill", `${PR(11)}\n`))).toEqual([PR(11)]);
    expect(prsCreatedBy(command("git push -u origin HEAD 2>&1 && gh pr create --fill # opens the PR", `To github.com:acme/api\n${PR(12)}\n`))).toEqual([PR(12)]);
    const body = "gh pr create --title T --body-file - <<'EOF'\nFollows up on the review; see gh pr view 3.\nEOF";
    expect(prsCreatedBy(command(body, `${PR(13)}\n`))).toEqual([PR(13)]);
    // gh prints one PR: the last standalone URL is it.
    expect(prsCreatedBy(command("gh pr create --fill", `${PR(1)}\nWarning: 2 uncommitted changes\n${PR(14)}\n`))).toEqual([PR(14)]);
  });

  it("takes the output only when gh pr create is the line's last command, not piped on, nothing in the background", () => {
    expect(prsCreatedBy(command("git push -u origin HEAD && gh pr create --fill", `branch 'x' set up\n${PR(15)}\n`))).toEqual([PR(15)]);
    expect(prsCreatedBy(command("cd /code/api && gh pr create --fill;", `${PR(15)}\n`))).toEqual([PR(15)]);
    expect(prsCreatedBy(command("(cd /code/api && gh pr create --fill)", `${PR(15)}\n`))).toEqual([PR(15)]);
    expect(prsCreatedBy(command("git push && gh pr create --fill\n# done\n", `${PR(15)}\n`))).toEqual([PR(15)]);
    for (const line of [
      "gh pr create --fill && echo https://github.com/acme/api/pull/42",
      "gh pr create --fill; ls",
      "gh pr create --fill | tee /tmp/pr.txt",
      "gh pr create --fill\ncat notes.txt",
      "bash -c 'gh pr create --fill' | tee /tmp/pr.txt",
      "sleep 1 & gh pr create --fill",
      "gh pr create --fill &",
      "gh pr create --fill &> /tmp/log",
      "watch-ci $(printer &) && gh pr create --fill",
    ]) {
      expect(prsCreatedBy(command(line, `${PR(15)}\n${PR(42)}\n`)), line).toEqual([]);
    }
  });

  it("takes nothing from a command line that also runs other gh commands, or only mentions gh pr create", () => {
    expect(prsCreatedBy(command("gh pr create --fill && gh pr view 42 --json url --jq .url", `${PR(41)}\n${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command('gh pr create --fill; echo "$(gh pr view --json url -q .url)"', `${PR(41)}\n${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr create --fill || gh pr list", `${PR(41)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr create -t a && gh pr create -t b", `${PR(41)}\n${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr view 42 --json url --jq .url # gh pr create", `${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("# gh pr create\ngh pr view 42", `${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("echo 'gh pr create' && gh pr view 42", `${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command('git commit -m "gh pr create next"', `${PR(42)}\n`))).toEqual([]);
    expect(prsCreatedBy(command("gh pr create --fill 'unterminated", `${PR(42)}\n`))).toEqual([]);
  });

  it("keeps the opened, linked and unlinked PRs of a session in its own storage", async () => {
    const host = createTestHost({ id: "pr-status" });
    const sources = new Sources(host.api);
    expect(await sources.opened("s1", [PR(1)])).toBe(true);
    expect(await sources.opened("s1", [PR(1)])).toBe(false);
    expect(await sources.opened("s1", [])).toBe(false);
    await sources.link("s1", PR(2));
    expect(sources.linkedOf("s1")).toEqual([PR(2), PR(1)]);
    await sources.unlink("s1", PR(1));
    // Unlinked: gone, and staying gone when gh pr create prints it again.
    await sources.opened("s1", [PR(1)]);
    expect(sources.linkedOf("s1")).toEqual([PR(2)]);
    expect(sources.sessionsOf(PR(2))).toEqual(["s1"]);
    await expect(sources.link("s1", "https://example.com/x")).rejects.toMatchObject({ code: "invalid" });
    // Bounded, and read back after a restart; a session that no longer exists is forgotten.
    for (let i = 10; i < 10 + MAX_OPENED + 5; i++) await sources.opened("s1", [PR(i)]);
    await sources.opened("gone", [PR(5)]);
    host.state.sessions = [session("s1")];
    const again = new Sources(host.api);
    await again.ready;
    expect(again.linkedOf("s1")).toHaveLength(1 + MAX_OPENED);
    expect(again.linkedOf("gone")).toEqual([]);
    expect(host.collections.get("sessions")?.has("gone")).toBe(false);
  });
});

describe("the add_pull_request tool's store", () => {
  it("adds a PR once, validated like a link the user types", async () => {
    const host = createTestHost({ id: "pr-status" });
    const sources = new Sources(host.api);
    expect(await sources.add("s1", `${PR(3)}/files`)).toEqual({ url: PR(3), result: "added" });
    expect(await sources.add("s1", PR(3))).toEqual({ url: PR(3), result: "already" });
    await sources.link("s1", PR(4));
    expect(await sources.add("s1", PR(4))).toEqual({ url: PR(4), result: "already" });
    expect(sources.linkedOf("s1")).toEqual([PR(4), PR(3)]);
    for (const bad of [undefined, 42, "", "  ", "https://github.com/acme/api/issues/3", "https://gitlab.com/acme/api/pull/3"]) {
      await expect(sources.add("s1", bad)).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(sources.add("s1", `https://github.com/acme/${"r".repeat(MAX_URL)}/pull/1`)).rejects.toMatchObject({ message: expect.stringContaining(`${MAX_URL} characters`) });
    expect(sources.linkedOf("s1")).toEqual([PR(4), PR(3)]);
  });

  it("shows a PR the user unlinked again: the agent asked for it", async () => {
    const host = createTestHost({ id: "pr-status" });
    host.state.sessions = [session("s1")];
    const sources = new Sources(host.api);
    await sources.add("s1", PR(3));
    await sources.unlink("s1", PR(3));
    expect(sources.linkedOf("s1")).toEqual([]);
    expect(await sources.add("s1", PR(3))).toEqual({ url: PR(3), result: "shown" });
    expect(sources.linkedOf("s1")).toEqual([PR(3)]);
    expect(sources.isHidden("s1", PR(3))).toBe(false);
    const again = new Sources(host.api);
    await again.ready;
    expect(again.linkedOf("s1")).toEqual([PR(3)]);
  });

  it("keeps an added PR when the list is full: the oldest give way", async () => {
    const host = createTestHost({ id: "pr-status" });
    const sources = new Sources(host.api);
    await sources.add("s1", PR(1));
    for (let i = 10; i < 10 + MAX_OPENED; i++) await sources.opened("s1", [PR(i)]);
    expect(sources.linkedOf("s1")).not.toContain(PR(1));
    // Added again: newest, so it stays.
    expect(await sources.add("s1", PR(1))).toEqual({ url: PR(1), result: "added" });
    expect(sources.linkedOf("s1")).toHaveLength(MAX_OPENED);
    expect(sources.linkedOf("s1").at(-1)).toBe(PR(1));
  });
});

describe("stored PRs from before 1.1", () => {
  it("drops what the old scan of every PR URL in the conversation found, and keeps the user's links and unlinks", async () => {
    const host = createTestHost({ id: "pr-status" });
    host.state.sessions = [session("s1"), session("s2")];
    const store = host.api.storage.collection<any>("sessions");
    await store.put("s1", { detected: [PR(1), PR(2)], linked: [PR(3)], hidden: [PR(4)] });
    // Only old detections: nothing is left to keep.
    await store.put("s2", { detected: [PR(5)], linked: [], hidden: [] });
    const sources = new Sources(host.api);
    await sources.ready;
    expect(sources.linkedOf("s1")).toEqual([PR(3)]);
    expect(sources.isHidden("s1", PR(4))).toBe(true);
    expect(sources.sessionsOf(PR(1))).toEqual([]);
    expect(sources.linkedOf("s2")).toEqual([]);
    expect(host.collections.get("sessions")!.get("s1")).toEqual({ opened: [], linked: [PR(3)], hidden: [PR(4)] });
    expect(host.collections.get("sessions")!.has("s2")).toBe(false);
    // Odd stored values do not break the read.
    await store.put("s1", { opened: "x", linked: [PR(3), 7], hidden: null });
    const again = new Sources(host.api);
    await again.ready;
    expect(again.linkedOf("s1")).toEqual([PR(3)]);
  });
});

describe("Sources: start-up and bounds (review items 4 and 6)", () => {
  it("loses nothing changed while what was kept is still being read", async () => {
    const host = createTestHost({ id: "pr-status" });
    host.state.sessions = [session("s1")];
    await host.api.storage.collection("sessions").put("s1", { opened: [], linked: [PR(1)], hidden: [] });
    // The session list arrives late: the read of what was kept is still running.
    let release!: () => void;
    const list = host.api.sessions.list;
    host.api.sessions.list = () => new Promise((r) => (release = () => r(list())));
    const sources = new Sources(host.api);
    const changes = Promise.all([
      sources.opened("s1", [PR(2)]),
      sources.link("s1", PR(3)),
      sources.link("s1", PR(4)),
      sources.unlink("s1", PR(9)),
      sources.add("s1", PR(5)),
    ]);
    release();
    await changes;
    const urls = [PR(1), PR(3), PR(4), PR(2), PR(5)];
    expect(sources.linkedOf("s1")).toEqual(urls);
    host.api.sessions.list = list;
    const again = new Sources(host.api);
    await again.ready;
    expect(again.linkedOf("s1")).toEqual(urls);
    expect(again.isHidden("s1", PR(9))).toBe(true);
  });

  it("refuses long URLs and links or unlinks past the caps, and keeps the stored document small", async () => {
    const host = createTestHost({ id: "pr-status" });
    const sources = new Sources(host.api);
    const long = `https://github.com/acme/${"r".repeat(MAX_URL)}/pull/1`;
    await expect(sources.link("s1", long)).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining(`${MAX_URL} characters`) });
    for (let i = 1; i <= MAX_LIST; i++) await sources.link("s1", PR(i));
    await expect(sources.link("s1", PR(999))).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining(`At most ${MAX_LIST}`) });
    for (let i = 1; i <= MAX_LIST; i++) await sources.unlink("s1", PR(i, "acme/web"));
    await expect(sources.unlink("s1", PR(999, "acme/web"))).rejects.toMatchObject({ code: "invalid" });
    // Opened PRs still fit: the oldest give way.
    const repo = "acme/a-very-long-repository-name-for-the-test";
    for (let i = 0; i < 80; i++) await sources.opened("s1", [PR(10_000 + i, repo)]);
    await sources.add("s1", PR(20_000, repo));
    const stored = host.collections.get("sessions")!.get("s1");
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(MAX_DOC);
    expect(sources.linkedOf("s1")).toContain(PR(10_079, repo));
    expect(sources.linkedOf("s1")).toContain(PR(20_000, repo));
  });
});

describe("the PR of a session's branch", () => {
  it("reads git's branch, upstream and remotes", () => {
    expect(parseStatus("# branch.oid abc\n# branch.head feature/x\n# branch.upstream fork/feature/x\n# branch.ab +2 -0\n1 .M N... x"))
      .toEqual({ branch: "feature/x", head: "abc", upstream: "fork/feature/x", ahead: 2 });
    expect(parseStatus("# branch.oid abc\n# branch.head (detached)\n").branch).toBeNull();
    expect(githubRepo("git@github.com:acme/api.git")).toBe("acme/api");
    expect(githubRepo("https://github.com/acme/api")).toBe("acme/api");
    expect(githubRepo("ssh://git@github.com/acme/api.git")).toBe("acme/api");
    expect(githubRepo("https://gitlab.com/acme/api.git")).toBeNull();
    const remotes = parseRemotes("origin\tgit@github.com:acme/api.git (fetch)\nfork\thttps://github.com/sam/api.git (fetch)\nlab\thttps://gitlab.com/x/y (fetch)");
    expect(remotes).toEqual({ origin: "acme/api", fork: "sam/api" });
    // A fork's branch: the PR is in origin's repository, from the fork owner's branch.
    expect(branchQuestion({ branch: "local", head: "abc", upstream: "fork/feature/x", ahead: 0 }, remotes))
      .toEqual({ repo: "acme/api", branch: "feature/x", headOwner: "sam", stamp: "acme/api|sam:feature/x|abc|0" });
    expect(branchQuestion({ branch: "local", head: "abc", upstream: null, ahead: 1 }, { upstream: "acme/api", origin: "sam/api" }))
      .toMatchObject({ repo: "acme/api", branch: "local", headOwner: "sam" });
  });

  it("asks GitHub for the branch's PRs, page by page, keeping the head owner's (review item 7)", async () => {
    const asked: any[] = [];
    // 150 PRs of other forks with the same branch name, newest first; the owner's open one is on page 2.
    const others = Array.from({ length: 150 }, (_, i) => ({ url: `https://github.com/acme/api/pull/${1000 - i}`, state: "OPEN", headRepositoryOwner: { login: `fork${i}` } }));
    const all = [...others.slice(0, 120), { url: "https://github.com/acme/api/pull/4", state: "OPEN", headRepositoryOwner: { login: "Sam" } }, { url: "https://github.com/acme/api/pull/2", state: "MERGED", headRepositoryOwner: { login: "sam" } }];
    const gh = { request: async (_m: string, _p: string, body: any) => {
      asked.push(body.variables);
      const start = body.variables.after ? Number(body.variables.after) : 0;
      const nodes = all.slice(start, start + 100);
      return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: start + 100 < all.length, endCursor: String(start + 100) }, nodes } } } };
    } } as unknown as Github;
    expect(await branchPull(gh, { repo: "acme/api", branch: "feature/x", headOwner: "sam", stamp: "" })).toBe("https://github.com/acme/api/pull/4");
    expect(asked).toEqual([
      { owner: "acme", name: "api", head: "feature/x", after: null },
      { owner: "acme", name: "api", head: "feature/x", after: "100" },
    ]);
    // Only other forks' PRs: every page read, then none.
    all.splice(120);
    asked.length = 0;
    expect(await branchPull(gh, { repo: "acme/api", branch: "feature/x", headOwner: "sam", stamp: "" })).toBeNull();
    expect(asked).toHaveLength(2);
  });
});

/** A host where everything goes through aura.process: gh's answers from `fake`, git from canned output. */
function selfContained(opts: { gh?: "missing"; auth?: { code: number; stderr?: string } } = {}) {
  const host = createTestHost({ id: "pr-status" });
  const fake = fakeGithub({ 9: prNode({ number: 9, title: "From the worker" }) });
  const calls: string[] = [];
  host.state.sessions = [session("lead", { cwd: "/code/lead" }), session("worker", { orchestrator_id: "lead", cwd: "/code/worker" })];
  host.process.route(async (bin, args, o) => {
    calls.push(`${bin} ${[args[0], ...args.slice(3, 5)].join(" ")}`);
    if (bin === "git") return { code: 128, stderr: "not a git repository" };
    if (opts.gh === "missing") throw new Error("gh: not found");
    if (args[0] === "auth" && args[1] === "status") return opts.auth ?? { code: 0, stdout: "✓ Logged in to github.com account sam" };
    if (args[0] === "api" && args[4] === "graphql") return ghReply({ headers: rate("graphql", 4990), body: await fake.gh.request("POST", "graphql", JSON.parse(o.stdin!)) });
    if (args[0] === "api" && args[4] === "user") return ghReply({ headers: rate("core", 4990), body: { login: "sam" } });
    if (args[0] === "api" && args[4].startsWith("notifications")) return ghReply({ headers: rate("core", 4990), body: [] });
    return undefined;
  });
  return { host, fake, calls };
}

describe("self-contained: no other mod, only aura.process", () => {
  it("finds a PR a worker's gh pr create opened, reads it with gh, and keeps it across a restart", async () => {
    const t = selfContained();
    let { dispose } = activate(t.host.api, { loop: false });
    // Mentioned, not opened: no card.
    t.host.fire({ type: "item_completed", session_id: "worker", item: { kind: "agent_message", text: "Reviewed https://github.com/acme/api/pull/8", data: {} } } as any);
    t.host.fire({ type: "item_completed", session_id: "worker", item: command("gh pr view 8", "https://github.com/acme/api/pull/8\n") } as any);
    await new Promise((r) => setTimeout(r, 0));
    expect((await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true })).pulls).toEqual([]);
    t.host.fire({ type: "item_completed", session_id: "worker", item: command("gh pr create --fill", "https://github.com/acme/api/pull/9\n") } as any);
    await new Promise((r) => setTimeout(r, 0));
    const view = await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true });
    expect(view.pulls.map((p) => [p.ref.url, p.ref.sources.map((s) => s.sessionId), p.status?.title])).toEqual([["https://github.com/acme/api/pull/9", ["worker"], "From the worker"]]);
    expect(t.calls.filter((c) => c.startsWith("gh api -i graphql"))).toHaveLength(1);
    expect(await t.host.call("pulls.sessions", { url: "https://github.com/acme/api/pull/9" })).toEqual(["worker"]);
    dispose();

    // A restart: the card is there at once, from storage, before GitHub is asked anything.
    const before = t.calls.filter((c) => c.startsWith("gh")).length;
    ({ dispose } = activate(t.host.api, { loop: false }));
    const cached = await t.host.call<SessionView>("view", { sessionId: "lead" });
    expect(cached.pulls[0]).toMatchObject({ status: { title: "From the worker" }, readAt: expect.any(String) });
    expect(t.calls.filter((c) => c.startsWith("gh")).length).toBe(before);

    // The worker is deleted: what it found goes.
    t.host.state.sessions = t.host.state.sessions.filter((s) => s.id !== "worker");
    t.host.fire({ type: "session_removed", session_id: "worker" } as any);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.host.collections.get("sessions")?.has("worker")).toBe(false);
    expect((await t.host.call<SessionView>("view", { sessionId: "lead" })).pulls).toEqual([]);
    dispose();
  });

  it("offers agents add_pull_request, which puts the PR on the calling session's list and rolls up to its orchestrator", async () => {
    const t = selfContained();
    const { dispose } = activate(t.host.api, { loop: false });
    expect(t.host.tools()).toEqual([expect.objectContaining({ name: "add_pull_request", audience: "all", inputSchema: expect.objectContaining({ required: ["url"] }) })]);
    expect(t.host.tools()[0].description).toMatch(/right after you open a pull request/);
    expect(await t.host.tool("add_pull_request", { url: "https://github.com/acme/api/pull/9" }, "worker")).toBe("Added https://github.com/acme/api/pull/9 to this session's pull request list.");
    const view = await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true });
    expect(view.pulls.map((p) => [p.ref.url, p.ref.sources.map((s) => [s.sessionId, s.worker]), p.status?.title])).toEqual([["https://github.com/acme/api/pull/9", [["worker", true]], "From the worker"]]);
    // The worker's own view has it too; the lead did not add it.
    expect(await t.host.call("pulls.sessions", { url: "https://github.com/acme/api/pull/9" })).toEqual(["worker"]);
    expect(await t.host.tool("add_pull_request", { url: "https://github.com/acme/api/pull/9" }, "worker")).toMatch(/already/);
    // What the pull-requests mod follows: the session's own PRs, not its orchestrator's.
    expect(await t.host.call("sessions.prs", {})).toEqual({ worker: { prs: ["https://github.com/acme/api/pull/9"], hidden: [] } });
    // The user unlinks it at the worker; the agent adding it again shows it again.
    await t.host.call("links.remove", { sessionId: "worker", url: "https://github.com/acme/api/pull/9" });
    expect((await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true })).pulls).toEqual([]);
    expect(await t.host.call("sessions.prs", {})).toEqual({ worker: { prs: [], hidden: ["https://github.com/acme/api/pull/9"] } });
    expect(await t.host.tool("add_pull_request", { url: "https://github.com/acme/api/pull/9" }, "worker")).toMatch(/again \(the user had removed it\)/);
    expect((await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true })).pulls.map((p) => p.ref.url)).toEqual(["https://github.com/acme/api/pull/9"]);
    // Clear errors for what is not a PR URL.
    await expect(t.host.tool("add_pull_request", {}, "lead")).rejects.toThrow(/url is required/);
    await expect(t.host.tool("add_pull_request", { url: "https://github.com/acme/api/issues/9" }, "lead")).rejects.toThrow(/Not a GitHub pull request URL/);
    dispose();
    expect(t.host.tools()).toEqual([]);
  });

  it("says on the very first answer why it is not updating, without per-card errors (QA item 3)", async () => {
    for (const [opts, reason] of [[{ gh: "missing" as const }, NO_GH], [{ auth: { code: 1, stderr: "You are not logged into any GitHub hosts." } }, NOT_SIGNED_IN]] as const) {
      const t = selfContained(opts);
      const { dispose } = activate(t.host.api, { loop: false });
      await t.host.call("links.add", { sessionId: "lead", url: "https://github.com/acme/api/pull/9" });
      const first = await t.host.call<SessionView>("watch", { viewer: "v", sessionId: "lead", refresh: true });
      expect(first.blocked).toBe(reason);
      expect(first.pulls.map((p) => p.error)).toEqual([null]);
      expect(t.calls.filter((c) => c.startsWith("gh api"))).toEqual([]);
      dispose();
    }
  });

  it("spawns no gh while nothing is watched, nor for a watched session without PRs (QA item 2)", async () => {
    const t = selfContained();
    const { poller, dispose } = activate(t.host.api, { loop: false });
    for (let i = 0; i < 5; i++) await poller.tick();
    // A session without PRs (and outside git) is watched: still nothing.
    await t.host.call("watch", { viewer: "v", sessionId: "lead", refresh: true });
    for (let i = 0; i < 5; i++) await poller.tick();
    expect(t.calls.filter((c) => c.startsWith("gh"))).toEqual([]);
    // A PR to show: now gh is used.
    await t.host.call("links.add", { sessionId: "lead", url: "https://github.com/acme/api/pull/9" });
    await t.host.call("watch", { viewer: "v", sessionId: "lead", refresh: true });
    expect(t.calls.filter((c) => c.startsWith("gh")).length).toBeGreaterThan(0);
    dispose();
  });
});
