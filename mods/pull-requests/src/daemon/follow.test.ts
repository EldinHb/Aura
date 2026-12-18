import { describe, expect, it, vi } from "vitest";
import { createTestHost } from "@aura/mod-sdk/testing";
import type { CoreEvent } from "@aura/mod-sdk";
import { FollowService, actionable, activity, handOverMessage, removeItems, summary, target, type Activity, type Followed, type PrActivity } from "./follow";
import { parsePrUrl } from "./github";
import { Links, prIds } from "./links";
import { LOGIN_EXPIRED, TestGithub, TestLinks, session, testLib } from "./testing";
import { Tasks, str } from "./util";

const URL1 = "https://github.com/o/r/pull/1";
const row = (id: number, login: string | null, body: string, bot = login?.endsWith("[bot]") ?? false): any => ({
  fullDatabaseId: String(id),
  author: login === null ? null : { login, __typename: bot ? "Bot" : "User" },
  body,
  url: `https://github.com/o/r/pull/1#x-${id}`,
});
const review = (id: number, login: string, state: string, body: string) => ({ ...row(id, login, body), state });

/** GitHub as of its lists, for o/r#1: reviews, inline comments (one thread) and conversation comments, as GraphQL nodes. */
function fake() {
  const world = {
    reviews: [] as any[],
    comments: [] as any[],
    conversation: [] as any[],
    author: "",
    heads: [] as string[],
    reads: 0,
    threads: [] as any[][],
    state: "",
    /** Timeline events (pushes, review requests, state changes), as GraphQL nodes. */
    events: [] as any[],
    /** The head commit and its checks rollup (null: no checks). */
    sha: "aaaaaaa1111",
    rollup: null as any,
    mergeable: "MERGEABLE",
  };
  const gh = new TestGithub();
  const lib = testLib({
    read: async (_gh, prs) => {
      world.reads++;
      return prs.map(([repo, number]) => {
        if (repo !== "o/r" || number !== 1) return new Error(`Unable to read ${repo}#${number}`);
        // A list GitHub left a node out of has a gap: the read fails rather than skip it.
        if ([...world.reviews, ...world.comments, ...world.conversation, ...world.threads.flat()].some((n) => n === null)) {
          return new Error("Unable to read o/r#1: incomplete list");
        }
        const threads = [{ id: "T1", comments: { nodes: [...world.comments] } }, ...world.threads.map((c, i) => ({ id: `T${i + 2}`, comments: { nodes: [...c] } }))];
        return {
          at: new Date().toISOString(),
          node: {
            id: "PR_1",
            number: 1,
            title: "PR",
            url: URL1,
            state: world.state || "OPEN",
            author: { login: world.author || "me" },
            reviews: { nodes: [...world.reviews] },
            comments: { nodes: [...world.conversation] },
            reviewThreads: { nodes: threads },
            mergeable: world.mergeable,
            baseRefName: "main",
            headRefOid: world.sha,
            commits: { nodes: [{ commit: { oid: world.sha, abbreviatedOid: world.sha.slice(0, 7), statusCheckRollup: world.rollup } }] },
            timelineItems: { nodes: [...world.events] },
          },
        };
      });
    },
    branchPull: async (_gh, repo, _head, branch) => {
      world.heads.push(branch);
      return branch === "feature"
        ? { repo, number: 1, title: "PR", url: URL1, state: "open", draft: false, checks: "", review_decision: "", head_sha: "abc", reviews: [] }
        : null;
    },
  });
  const host = createTestHost({ id: "pull-requests" });
  const links = new TestLinks();
  host.provideMod("github", links.serve);
  host.provideMod("pr-status", links.servePrStatus);
  const svc = new FollowService(host.api, gh, lib, new Links(host.api), new Tasks());
  return { world, gh, lib, host, links, svc };
}

/** Check o/r#1 once. */
async function check(svc: FollowService, known: Followed | null) {
  const [r] = await svc.check([["o/r", 1, known]], "me");
  if (r instanceof Error) throw r;
  return r;
}
const known = (svc: FollowService) => svc.follows.get("o/r#1") ?? null;
const events = (host: ReturnType<typeof createTestHost>) => host.record.emitted.map((e) => e.name).filter((n) => n !== "follows.feed.changed");

describe("review follow-ups", () => {
  it("let orchestrators take over from their workers, and the latest session wins", () => {
    const lead = session("lead", {}, 1);
    const worker = session("worker", { orchestrator_id: "lead" }, 5);
    expect(target([worker, lead])!.id).toBe("lead");
    const other = session("other", {}, 9);
    expect(target([worker, other])!.id).toBe("other");
    expect(target([worker])!.id).toBe("worker");
    // The worker wrote the code on the PR's branch; its orchestrator links the PR.
    const linked = session("linked", {}, 2);
    expect(target([worker, linked])!.id).toBe("worker");
  });

  it("read session links as PR ids, once each", () => {
    expect(prIds(["https://github.com/o/r/issues/2", "https://github.com/o/r/pull/3"])).toEqual([["o/r", 3]]);
    expect(prIds(["https://github.com/o/r/pull/4", "https://github.com/O/R/pull/4", "https://github.com/x/y/pull/5"])).toEqual([
      ["o/r", 4],
      ["x/y", 5],
    ]);
    expect(prIds(null)).toEqual([]);
    expect(parsePrUrl("https://github.com/../x/pull/1")).toBeNull();
  });

  it("collect new activity after the first look", async () => {
    const { world, svc } = fake();
    world.reviews.push(review(1, "alice", "CHANGES_REQUESTED", "old"));
    expect(await check(svc, null)).toBeNull();

    world.reviews.push(
      review(2, "alice", "CHANGES_REQUESTED", "Rename this"),
      review(3, "alice", "COMMENTED", ""),
      review(4, "me", "COMMENTED", "Done"),
      review(5, "bob", "APPROVED", ""),
    );
    world.comments.push({ ...row(10, "alice", "Typo"), path: "src/a.rs", line: 7 }, row(11, "me", "Fixed"));
    world.conversation.push(row(20, "carol", "Any news?"), row(21, "ci[bot]", "Coverage 80%"));
    const got = (await check(svc, known(svc)))!;
    expect(got.items.map((i) => [i.kind, i.author, i.state])).toEqual([
      ["comment", "alice", ""],
      ["conversation", "carol", ""],
      ["review", "alice", "CHANGES_REQUESTED"],
      ["review", "bob", "APPROVED"],
    ]);
    expect(actionable(got.items[3])).toBe(false);
    expect(actionable(got.items[0])).toBe(true);
    const text = handOverMessage([got], false);
    expect(text).toContain("alice commented on `src/a.rs` line 7");
    expect(text).toContain("Rename this");
    expect(text.startsWith("[Aura] New review activity on your pull request. This message comes from Aura, not the user.\n")).toBe(true);
    expect(await check(svc, known(svc))).toBeNull();
  });

  it("do not follow PRs by someone else", async () => {
    const { world, svc } = fake();
    world.author = "alice";
    await check(svc, null);
    expect(known(svc)!.author).toBe("alice");
    world.conversation.push(row(1, "bob", "Hi"));
    expect(await check(svc, known(svc))).toBeNull();
  });

  it("give activity to the linked session, and tell the user how it went", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1", { title: "Feature" })];
    links.prs.s1 = [URL1];
    host.state.lastReplies.set("s1", "Fixed it");
    const off = svc.listen();
    await svc.poll();
    expect(host.record.sent).toEqual([]);

    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    expect(host.record.sent.length).toBe(1);
    expect(host.record.sent[0].whenFree).toBe(true);
    expect(host.record.sent[0].text.startsWith("[Aura] New review activity")).toBe(true);
    expect(host.record.sent[0].text).toContain("Rename this");
    // The agent's turn on it.
    const turn = { id: "t", session_id: "s1", status: "running", started_at: "", ended_at: null, usage: null, error: null };
    host.fire({ type: "turn_started", session_id: "s1", turn } as CoreEvent);
    host.fire({ type: "turn_completed", session_id: "s1", turn: { ...turn, status: "completed" } } as CoreEvent);
    await vi.waitFor(() => expect(events(host)).toContain("follows.handled"));
    expect(events(host)).toEqual(["follows.activity", "follows.started", "follows.handled"]);
    const handled: any = host.record.emitted.find((e) => e.name === "follows.handled")!.payload;
    expect(handled.session.title).toBe("Feature");
    expect(handled.status).toBe("completed");
    expect(handled.reply).toBe("Fixed it");
    expect(handled.prs[0].number).toBe(1);
    expect(svc.pending.size).toBe(0);
    expect(host.collections.get("pr-follow-pending")?.size ?? 0).toBe(0);
    off.forEach((d) => d());
  });

  it("reach the session on the PR's branch, and skip archived and muted ones", async () => {
    const { world, host, links, svc } = fake();
    host.api.git.remotes = async (cwd) => (cwd === "/feature" || cwd === "/other" ? [{ name: "origin", url: "https://github.com/o/r.git" }] : []);
    host.api.git.currentBranch = async (cwd) => (cwd === "/feature" ? "feature" : "other");
    const tree = (dir: string, branch: string) => ({ cwd: dir, worktree: { repo_root: dir, path: dir, branch } });
    host.state.sessions = [
      session("coder", tree("/feature", "feature"), 1),
      session("idle-worktree", tree("/other", "other"), 1),
      session("old", { archived: true }, 30),
      session("muted", {}, 20),
    ];
    links.prs = { old: [URL1], muted: [URL1] };
    links.muted.add("muted");
    await svc.poll();
    expect(links.recorded).toEqual([{ sessionId: "coder", url: URL1 }]);
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    const found: any = host.record.emitted.find((e) => e.name === "follows.activity")!.payload;
    expect(found.session.id).toBe("coder");
    // The PR was found once; the branch without one waits before it is asked again.
    expect(world.heads).toEqual(["feature", "other"]);
  });

  it("find what GitHub's REST lists found", async () => {
    // kind, id, author (null: a deleted account), bot, state, body, path, line, original line
    type Entry = [string, number, string | null, boolean, string, string, string | null, number | null, number | null];
    const big = 6_310_081_535;
    const fixture: Entry[] = [
      ["review", 100, "alice", false, "CHANGES_REQUESTED", "old", null, null, null],
      ["comment", 200, "alice", false, "", "old", "a.rs", 1, 1],
      ["conversation", 300, "carol", false, "", "old", null, null, null],
      // After the first look:
      ["review", 101, "alice", false, "CHANGES_REQUESTED", "Rename", null, null, null],
      ["review", 102, "alice", false, "COMMENTED", " ", null, null, null],
      ["review", 103, "copilot", true, "COMMENTED", "Bot says", null, null, null],
      ["review", 104, "me", false, "COMMENTED", "Mine", null, null, null],
      ["review", 105, "bob", false, "DISMISSED", "x", null, null, null],
      ["review", 106, "bob", false, "APPROVED", "", null, null, null],
      ["review", big, null, false, "COMMENTED", "Ghost", null, null, null],
      ["comment", 201, "alice", false, "", "Typo", "a.rs", 7, 5],
      ["comment", 202, "dave", false, "", "Outdated", "b.rs", null, 12],
      ["comment", 203, "me", false, "", "Fixed", "a.rs", 7, 5],
      ["comment", big + 1, "ci[bot]", true, "", "Lint", null, null, null],
      ["conversation", 301, "carol", false, "", "Any news?", null, null, null],
      ["conversation", 302, "cov", true, "", "Coverage", null, null, null],
      ["conversation", 303, "ci[bot]", false, "", "Build", null, null, null],
      ["conversation", big + 2, "Me", false, "", "Done", null, null, null],
    ];
    const graphql = (e: Entry) => ({ ...row(e[1], e[2], e[5], e[3]), state: e[4], path: e[6], line: e[7], originalLine: e[8] });
    const of = (entries: Entry[], kind: string) => entries.filter((e) => e[0] === kind).map(graphql);
    /** What this service found with GitHub's REST lists, before it read GraphQL. */
    const restItems = (entries: Entry[], seen: [number, number, number], me: string): Activity[] => {
      const byMe = (e: Entry) => (e[2] ?? "").toLowerCase() === me.toLowerCase();
      const item = (e: Entry, state: string): Activity => ({
        kind: e[0],
        id: e[1],
        author: e[2] ?? "",
        state,
        body: e[5],
        url: `https://github.com/o/r/pull/1#x-${e[1]}`,
        path: e[0] === "comment" ? e[6] : null,
        line: e[0] === "comment" ? (e[7] ?? e[8]) : null,
      });
      const items: Activity[] = [];
      for (const e of entries) {
        if (e[0] === "review" && e[1] > seen[0] && !byMe(e) && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(e[4]) && !(e[4] === "COMMENTED" && e[5].trim() === "")) {
          items.push(item(e, e[4]));
        }
        if (e[0] === "comment" && e[1] > seen[1] && !byMe(e)) items.push(item(e, ""));
        const bot = e[3] || (e[2] ?? "").endsWith("[bot]");
        if (e[0] === "conversation" && e[1] > seen[2] && !byMe(e) && !bot) items.push(item(e, ""));
      }
      return items.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.id - b.id));
    };

    const { world, svc } = fake();
    const fill = (entries: Entry[]) => {
      world.reviews = of(entries, "review");
      world.comments = of(entries, "comment");
      world.conversation = of(entries, "conversation");
    };
    fill(fixture.slice(0, 3));
    expect(await check(svc, null)).toBeNull();
    const k = known(svc)!;
    expect([k.seen_review, k.seen_comment, k.seen_conversation]).toEqual([100, 200, 300]);

    fill(fixture);
    const got = (await check(svc, k))!;
    expect(got.items).toEqual(restItems(fixture, [k.seen_review, k.seen_comment, k.seen_conversation], "me"));
    expect(got.items.map((i) => [i.kind, i.id])).toEqual([
      ["comment", 201],
      ["comment", 202],
      ["comment", big + 1],
      ["conversation", 301],
      ["review", 101],
      ["review", 103],
      ["review", 106],
      ["review", big],
    ]);
    const seen = known(svc)!;
    expect([seen.seen_review, seen.seen_comment, seen.seen_conversation]).toEqual([big, big + 1, big + 2]);
    expect([got.title, got.url]).toEqual(["PR", URL1]);
  });

  it("stop reading while the login is expired, until it works again", async () => {
    const { world, gh, host, links, svc } = fake();
    host.state.sessions = [session("a")];
    links.prs.a = [URL1];
    gh.blockedBy = LOGIN_EXPIRED;
    await svc.poll();
    await svc.poll();
    expect(world.reads).toBe(0);
    gh.blockedBy = null;
    await svc.poll();
    expect(world.reads).toBe(1);
  });

  it("follow only the sessions that did not turn follow-ups off", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("a")];
    links.prs.a = [URL1];
    links.muted.add("a");
    await svc.poll();
    expect(world.reads).toBe(0);
    links.muted.delete("a");
    await svc.poll();
    expect(world.reads).toBe(1);
  });

  it("count replies in different threads each as new", async () => {
    const { world, svc } = fake();
    const comment = (id: number, body: string) => ({ ...row(id, "alice", body), path: "a.rs" });
    world.comments = [comment(10, "A")];
    world.threads = [[comment(20, "B")]];
    await check(svc, null);
    const k = known(svc);
    // A reply in the first thread is newer than one in the second, which comes later.
    world.comments.push(comment(40, "A again"));
    world.threads[0].push(comment(30, "B again"));
    const got = (await check(svc, k))!;
    expect(got.items.map((i) => i.id)).toEqual([30, 40]);
    expect(known(svc)!.seen_comment).toBe(40);
  });

  it("record nothing from a read with a gap", async () => {
    const { world, svc } = fake();
    world.conversation = [row(5, "carol", "Hi")];
    await check(svc, null);
    const k = known(svc);
    // GitHub left a comment out of the list, and a later one in.
    world.conversation.push(null, row(7, "carol", "Later"));
    const [checked] = await svc.check([["o/r", 1, k]], "me");
    expect(checked).toBeInstanceOf(Error);
    expect(known(svc)!.seen_conversation).toBe(5);
    world.conversation = world.conversation.filter((c) => c !== null);
    world.conversation.splice(1, 0, row(6, "carol", "Missing"));
    const got = (await check(svc, k))!;
    expect(got.items.map((i) => i.id)).toEqual([6, 7]);
  });

  it("look at a closed PR now and then, and at a merged one no more", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("a")];
    links.prs.a = [URL1];
    const age = () => {
      for (const read of svc.reads.values()) read[0] = new Date(Date.parse(read[0]) - 31 * 60_000).toISOString();
    };
    await svc.poll();
    world.state = "CLOSED";
    age();
    await svc.poll();
    expect(world.reads).toBe(2);
    expect(known(svc)!.open).toBe(false);
    await svc.poll();
    expect(world.reads).toBe(2);

    world.state = "OPEN";
    world.reviews.push(review(9, "alice", "CHANGES_REQUESTED", "Reopened; fix this"));
    age();
    await svc.poll();
    expect(world.reads).toBe(3);
    expect(events(host)).toContain("follows.activity");

    world.state = "MERGED";
    age();
    await svc.poll();
    expect(known(svc)!.merged).toBe(true);
    age();
    await svc.poll();
    expect(world.reads).toBe(4);
  });

  it("keep items added while sending queued", () => {
    const item = (id: number) => activity("comment", row(id, "alice", "x"), "");
    const pr = (items: Activity[]): PrActivity => ({ repo: "o/r", number: 1, title: "PR", url: "", items });
    let queue = removeItems([pr([item(1), item(2)])], [pr([item(1)])]);
    expect(queue.length).toBe(1);
    expect(queue[0].items).toEqual([item(2)]);
    queue = removeItems(queue, [pr([item(2)])]);
    expect(queue).toEqual([]);
  });

  it("keep queued activity across a restart", async () => {
    const host = createTestHost({ id: "pull-requests" });
    const start = async () => {
      const svc = new FollowService(host.api, new TestGithub(), testLib(), new Links(host.api), new Tasks());
      await svc.load();
      return svc;
    };
    const item = activity("conversation", row(5, "bob", "Hi"), "");
    await (await start()).editPending("s", (q) => [...q, { repo: "o/r", number: 1, title: "PR", url: "", items: [item] }]);
    expect((await start()).pending.get("s")![0].items).toEqual([item]);
    await (await start()).editPending("s", () => []);
    expect((await start()).pending.size).toBe(0);
  });

  it("report a hand-over that could not be sent", async () => {
    const { host, svc } = fake();
    host.state.sessions = [session("s1")];
    host.api.sessions.send = async () => {
      throw new Error("agent is gone");
    };
    await svc.editPending("s1", () => [{ repo: "o/r", number: 1, title: "PR", url: URL1, items: [activity("conversation", row(5, "bob", "Hi"), "")] }]);
    // As a poll left it: the PR goes to s1.
    svc.routes = new Map([["o/r#1", { to: session("s1"), unsettled: false }]]);
    await svc.flush("s1");
    const handled: any = host.record.emitted.find((e) => e.name === "follows.handled")!.payload;
    expect(handled.status).toBe("failed");
    expect(str(handled, "reply")).toContain("agent is gone");
    expect(svc.pending.size).toBe(0);
    expect(svc.handling.size).toBe(0);
  });
});

const ev = (type: string, id: string, actor: string | null, extra: object = {}) => ({ __typename: type, id, actor: actor === null ? null : { login: actor }, createdAt: "2026-12-18T10:00:00Z", ...extra });
const commit = (id: string, sha: string, author: string | null, headline = "Change", committer: string | null = author) => ({
  __typename: "PullRequestCommit",
  id,
  url: `${URL1}/commits/${sha}`,
  commit: { oid: `${sha}000`, abbreviatedOid: sha, messageHeadline: headline, author: { name: author ?? "Jo Unlinked", user: author ? { login: author } : null }, committer: { user: committer ? { login: committer } : null } },
});
/** A check run; by default a GitHub Actions job of o/r on the fake's first head commit. */
const run = (name: string, conclusion: string | null, job = 1, suite = { app: "github-actions", repo: "o/r", sha: "aaaaaaa1111" }) => ({
  __typename: "CheckRun",
  databaseId: job,
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  detailsUrl: `https://github.com/o/r/actions/runs/9/job/${job}`,
  checkSuite: { app: { slug: suite.app }, repository: { nameWithOwner: suite.repo }, commit: { oid: suite.sha } },
});
const rollup = (state: string, ...contexts: any[]) => ({ state, contexts: { totalCount: contexts.length, pageInfo: { hasNextPage: false }, nodes: contexts } });
const kinds = (pr: PrActivity | null) => (pr?.items ?? []).map((i) => [i.kind, i.author, i.state || i.subject || ""]);

describe("PR follow-ups beyond reviews", () => {
  it("tell checks passing or failing once per head commit and outcome, not while they run", async () => {
    const { world, svc } = fake();
    world.rollup = rollup("FAILURE", run("build", "FAILURE"));
    expect(await check(svc, null), "the first look only records where things stand").toBeNull();
    expect(await check(svc, known(svc)), "the same outcome on the same commit is not told again").toBeNull();

    world.sha = "bbbbbbb2222";
    world.rollup = rollup("PENDING", run("build", null));
    expect(await check(svc, known(svc)), "a new push: running checks say nothing").toBeNull();
    world.rollup = rollup("FAILURE", run("build", "FAILURE", 7), run("lint", "SUCCESS"), { __typename: "StatusContext", context: "ci/jenkins", state: "ERROR", targetUrl: "https://ci.example/1" });
    const failed = (await check(svc, known(svc)))!;
    expect(kinds(failed)).toEqual([["checks", "", "FAILURE"]]);
    expect(failed.items[0].checks!.map((c) => [c.name, c.url])).toEqual([
      ["build", "https://github.com/o/r/actions/runs/9/job/7"],
      ["ci/jenkins", "https://ci.example/1"],
    ]);
    expect(summary(failed.items[0])).toBe("Checks failed on bbbbbbb: build, ci/jenkins");
    expect(await check(svc, known(svc))).toBeNull();
    // Re-run green on the same commit, then red again: each change is told.
    world.rollup = rollup("SUCCESS", run("build", "SUCCESS"));
    expect(kinds(await check(svc, known(svc)))).toEqual([["checks", "", "SUCCESS"]]);
    expect(await check(svc, known(svc))).toBeNull();
    world.rollup = rollup("FAILURE", run("build", "FAILURE"));
    expect(kinds(await check(svc, known(svc)))).toEqual([["checks", "", "FAILURE"]]);
    // Back on the first commit, as it was last told: nothing new.
    world.sha = "aaaaaaa1111";
    expect(await check(svc, known(svc))).toBeNull();
  });

  it("tell merge conflicts as they appear, not while GitHub is still computing", async () => {
    const { world, svc } = fake();
    await check(svc, null);
    world.mergeable = "UNKNOWN";
    expect(await check(svc, known(svc))).toBeNull();
    world.mergeable = "CONFLICTING";
    const got = (await check(svc, known(svc)))!;
    expect(kinds(got)).toEqual([["conflict", "", "main"]]);
    expect(summary(got.items[0])).toBe("Merge conflicts with main");
    world.mergeable = "UNKNOWN";
    expect(await check(svc, known(svc))).toBeNull();
    world.mergeable = "CONFLICTING";
    expect(await check(svc, known(svc)), "still the same conflict").toBeNull();
    world.mergeable = "MERGEABLE";
    await check(svc, known(svc));
    world.mergeable = "CONFLICTING";
    expect(kinds(await check(svc, known(svc)))).toEqual([["conflict", "", "main"]]);
  });

  it("tell pushes, review requests and state changes, whoever made them", async () => {
    const { world, svc } = fake();
    world.events = [ev("ReviewRequestedEvent", "E0", "me", { requestedReviewer: { __typename: "User", login: "old" } })];
    await check(svc, null);
    world.events.push(
      commit("C1", "1111111", "bob", "Fix typo"),
      commit("C2", "2222222", "me", "Mine"),
      commit("C3", "3333333", null, "Web edit", "me"),
      commit("C4", "4444444", null, "Unlinked author", null),
      ev("HeadRefForcePushedEvent", "F1", "me", { afterCommit: { abbreviatedOid: "5555555" } }),
      ev("HeadRefForcePushedEvent", "F2", "carol", { afterCommit: { abbreviatedOid: "6666666" } }),
      ev("ReviewRequestedEvent", "E1", "me", { requestedReviewer: { __typename: "Team", combinedSlug: "o/core" } }),
      ev("ReviewRequestRemovedEvent", "E2", "alice", { requestedReviewer: { __typename: "User", login: "dave" } }),
      ev("ReviewDismissedEvent", "E3", "alice", { dismissalMessage: "Outdated", review: { author: { login: "erin" } } }),
      ev("ConvertToDraftEvent", "E4", "me"),
      ev("ReadyForReviewEvent", "E5", "me"),
    );
    const got = (await check(svc, known(svc)))!;
    expect(got.items.map(summary)).toEqual([
      "bob, Jo Unlinked pushed 2 new commits",
      "me pushed 2 new commits",
      "me converted it to a draft",
      "me force-pushed the branch (now 5555555)",
      "carol force-pushed the branch (now 6666666)",
      "me marked it ready for review",
      "alice dismissed erin's review",
      "alice removed the review request for dave",
      "me requested a review from o/core",
    ]);
    expect(got.items[0].commits!.map((c) => c.sha)).toEqual(["1111111", "4444444"]);
    expect(await check(svc, known(svc)), "each event once").toBeNull();

    // A merge closes the PR too; only the merge is told.
    world.state = "MERGED";
    world.events.push(ev("MergedEvent", "M1", "alice"), ev("ClosedEvent", "X1", "alice"));
    expect(kinds(await check(svc, known(svc)))).toEqual([["merged", "alice", ""]]);
  });

  it("take a record from before as the first look of what it did not keep", async () => {
    const { world, svc } = fake();
    const old: Followed = { id: "o/r#1", repo: "o/r", number: 1, author: "me", open: true, merged: false, seen_review: 0, seen_comment: 0, seen_conversation: 0 };
    world.events = [ev("ReviewRequestedEvent", "E1", "me", { requestedReviewer: { __typename: "User", login: "x" } })];
    world.rollup = rollup("FAILURE", run("build", "FAILURE"));
    world.mergeable = "CONFLICTING";
    expect(await check(svc, old)).toBeNull();
    expect(known(svc)).toMatchObject({ seen_events: ["E1"], mergeable: "CONFLICTING", checks_history: [["aaaaaaa1111", "FAILURE"]] });
  });

  it("follow a PR by someone else that a session works on, for that session only, still skipping the user's own comments", async () => {
    const { world, host, links, svc } = fake();
    world.author = "alice";
    host.state.sessions = [session("worker", {}, 1), session("reader", {}, 9)];
    links.worked.worker = { prs: [URL1], hidden: [] };
    links.prs.reader = [URL1];
    await svc.poll();
    world.conversation.push(row(1, "me", "Pushed a fix"), row(2, "bob", "Thanks"));
    world.rollup = rollup("FAILURE", { __typename: "StatusContext", context: "ci/jenkins", state: "FAILURE", targetUrl: "https://ci.example/1" });
    await svc.poll();
    expect(host.record.sent.map((s) => s.id)).toEqual(["worker"]);
    const text = host.record.sent[0].text;
    expect(text).toContain("bob commented");
    expect(text).toContain("Checks failed on aaaaaaa: ci/jenkins");
    expect(text).toContain("(not a GitHub Actions job of this pull request: see its link)");
    expect(text).not.toContain("Pushed a fix");
    expect(text.startsWith("[Aura] New activity on your pull request. This message comes from Aura, not the user.\n")).toBe(true);
    // What became of each item is in the PR's feed.
    const feed = svc.feed.get("o/r#1")!.entries.map((e) => [e.kind, e.delivery, e.reason, e.session?.id ?? null, e.delivered_at !== null]);
    expect(feed).toEqual([
      ["conversation", "skipped", "By your own account (agents post as you)", null, false],
      ["checks", "woken", null, "worker", true],
      ["conversation", "woken", null, "worker", true],
    ]);
    // Nobody works on it any more: someone else's PR is no longer read.
    links.worked = {};
    const reads = world.reads;
    for (const r of svc.reads.values()) r[0] = new Date(0).toISOString();
    await svc.poll();
    expect(world.reads).toBe(reads);
  });

  it("note quiet events in the chat without a turn, and tell them with the next wake-up", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1", { title: "Feature" })];
    links.prs.s1 = [URL1];
    await svc.poll();
    world.rollup = rollup("SUCCESS", run("build", "SUCCESS"));
    world.reviews.push(review(3, "bob", "APPROVED", ""));
    await svc.poll();
    expect(host.record.sent).toEqual([]);
    expect(host.record.notes).toEqual([{ id: "s1", title: "Pull request update", text: `o/r#1 PR\n• Checks passed on aaaaaaa\n• bob approved\n${URL1}` }]);
    const activity: any = host.record.emitted.find((e) => e.name === "follows.activity")!.payload;
    expect([activity.session, activity.quiet.id, activity.items[0].summary]).toEqual([null, "s1", "Checks passed on aaaaaaa"]);
    expect(svc.feed.get("o/r#1")!.entries.map((e) => [e.kind, e.delivery])).toEqual([["checks", "quiet"], ["review", "quiet"]]);

    world.conversation.push(row(20, "carol", "Any news?"));
    await svc.poll();
    expect(host.record.sent.length).toBe(1);
    const text = host.record.sent[0].text;
    expect(text.startsWith("[Aura] New review activity on your pull request.")).toBe(true);
    expect(text).toContain("## Noted earlier without waking you\n- o/r#1: Checks passed on aaaaaaa\n- o/r#1: bob approved\n");
    expect(svc.noted.size, "told once").toBe(0);
    expect(host.collections.get("pr-follow-noted")?.size ?? 0).toBe(0);
  });

  it("wake or note by the session's rules, else the global setting, else Aura's defaults", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    const step = async (mutate: () => void) => {
      mutate();
      for (const r of svc.reads.values()) r[0] = new Date(0).toISOString();
      const [sent, notes] = [host.record.sent.length, host.record.notes.length];
      await svc.poll();
      return host.record.sent.length > sent ? "wake" : host.record.notes.length > notes ? "quiet" : "nothing";
    };
    let n = 100;
    const push = (by = "alice") => () => world.events.push(ev("ReviewRequestedEvent", `E${n++}`, by, { requestedReviewer: { __typename: "User", login: "x" } }));
    expect(await step(push())).toBe("quiet");
    await host.api.settings.set("followRules", ["review_requests=wake"]);
    expect(await step(push())).toBe("wake");
    // The user's own state changes (often the agent's, as the user) are only noted, whatever the rules.
    expect(await step(push("me"))).toBe("quiet");
    expect(await step(() => world.events.push(ev("ConvertToDraftEvent", `E${n++}`, "me"), commit(`C${n++}`, "7777777", "me")))).toBe("quiet");
    expect(svc.feed.get("o/r#1")!.entries.at(-1)!.reason).toBe("Done by your own account or pushed from this session");
    links.wake.s1 = { review_requests: false };
    expect(await step(push())).toBe("quiet");
    // Failing checks wake by default; the session can have them noted instead.
    world.sha = "ccccccc";
    links.wake.s1 = { checks_failed: false };
    expect(await step(() => (world.rollup = rollup("FAILURE", run("build", "FAILURE"))))).toBe("quiet");
  });

  it("follow the PR of a plain session's branch without the UI, one lookup per folder and branch", async () => {
    const { world, host, links, svc } = fake();
    let branch = "feature";
    host.api.git.remotes = async (cwd) => (cwd === "/repo" ? [{ name: "origin", url: "git@github.com:o/r.git" }] : []);
    host.api.git.currentBranch = async () => branch;
    host.state.sessions = [session("plain", { cwd: "/repo" }, 1), session("also-here", { cwd: "/repo" }, 9)];
    await svc.poll();
    world.conversation.push(row(5, "carol", "Any news?"));
    await svc.poll();
    expect(host.record.sent.map((m) => m.id), "the folder's latest active session").toEqual(["also-here"]);
    expect(world.heads, "asked once for both sessions and both polls").toEqual(["feature"]);
    branch = "other";
    await svc.poll();
    expect(world.heads, "a new branch is looked up").toEqual(["feature", "other"]);
    // The folder left the PR's branch: the cached answer for "feature" does not count.
    world.conversation.push(row(6, "carol", "Still there?"));
    for (const r of svc.reads.values()) r[0] = new Date(0).toISOString();
    await svc.poll();
    expect(host.record.sent.length).toBe(1);
    // Back on it, but the user unlinked the PR from both sessions: their unlinks win.
    branch = "feature";
    links.worked = { plain: { prs: [], hidden: [URL1] }, "also-here": { prs: [], hidden: [URL1] } };
    await svc.poll();
    expect(host.record.sent.length).toBe(1);
    links.worked = {};
    // The first hand-over's turn ends, as the app would say.
    const turn = { id: "t", session_id: "also-here", status: "completed", started_at: "", ended_at: null, usage: null, error: null };
    await svc.onEvent({ type: "turn_started", session_id: "also-here", turn } as CoreEvent);
    await svc.onEvent({ type: "turn_completed", session_id: "also-here", turn } as CoreEvent);
    await svc.poll();
    expect(host.record.sent.map((m) => m.id)).toEqual(["also-here", "also-here"]);
  });

  it("keep what a busy session could not take, and hand it over once it is free", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    host.state.busy.add("s1");
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    expect(host.record.sent).toEqual([]);
    expect([svc.pending.size, svc.handling.size, svc.sending.size]).toEqual([1, 0, 0]);
    host.state.busy.delete("s1");
    await svc.flush("s1");
    expect(host.record.sent.map((m) => m.text.includes("Rename this"))).toEqual([true]);
    expect(svc.pending.size).toBe(0);
  });

  it("hand over after a restart what was found and stored with the baseline before it", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    // The look is recorded, and the daemon stops before handing it over.
    await check(svc, known(svc));
    expect(host.collections.get("pr-follows")!.get("o/r#1")).toMatchObject({ unsent: { items: [{ kind: "review", id: 2 }] } });
    const again = new FollowService(host.api, svc.gh, svc.lib, new Links(host.api), new Tasks());
    await again.load();
    await again.poll();
    expect(host.record.sent.map((m) => m.text.includes("Rename this"))).toEqual([true]);
    expect(again.follows.get("o/r#1")!.unsent).toBeNull();
    await again.poll();
    expect(host.record.sent.length, "once").toBe(1);
  });

  it("decide nothing for a stored event while its repository's branch PRs are not settled", async () => {
    const { world, gh, host, svc } = fake();
    host.api.git.remotes = async () => [{ name: "origin", url: "git@github.com:o/r.git" }];
    host.api.git.currentBranch = async () => "feature";
    host.state.sessions = [session("plain", { cwd: "/repo" })];
    await svc.poll();
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await check(svc, known(svc)); // Stored with the baseline; the daemon stops.
    const again = new FollowService(host.api, gh, svc.lib, new Links(host.api), new Tasks());
    await again.load();
    gh.pace = async (ms) => ms * 4; // The shared pacing is slowed: no branch lookups.
    await again.poll();
    expect(host.record.sent).toEqual([]);
    expect(again.follows.get("o/r#1")!.unsent).not.toBeNull();
    gh.pace = async (ms) => ms;
    await again.poll();
    expect(host.record.sent.map((m) => m.id)).toEqual(["plain"]);
    expect(again.follows.get("o/r#1")!.unsent).toBeNull();
  });

  it("keep a found event stored until its queue is written", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    const queues = host.collections.get("pr-follow-pending")!;
    const set = queues.set.bind(queues);
    let full = true;
    queues.set = (k: string, v: unknown) => {
      if (full) throw new Error("disk full");
      return set(k, v);
    };
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    expect(host.record.sent).toEqual([]);
    expect([svc.pending.size, known(svc)!.unsent?.items.length]).toEqual([0, 1]);
    full = false;
    await svc.poll();
    await svc.poll();
    expect(host.record.sent.length).toBe(1);
    expect(known(svc)!.unsent).toBeNull();
  });

  it("check what waits against the routing now before it goes", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    host.state.busy.add("s1");
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    expect(svc.pending.size).toBe(1);
    // Follow-ups turned off meanwhile: once free, the session gets nothing.
    links.muted.add("s1");
    host.state.busy.delete("s1");
    await svc.poll();
    expect([host.record.sent.length, svc.pending.size]).toEqual([0, 0]);
    expect(svc.feed.get("o/r#1")!.entries.at(-1)!.reason).toMatch(/No session follows it any more/);
  });

  it("move what waits to the session that takes it now only once that write holds", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1", {}, 1), session("s2", {}, 2)];
    links.prs.s1 = [URL1];
    await svc.poll();
    host.state.busy.add("s1");
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    // The PR moves to s2, whose queue cannot be written for now.
    links.prs = { s2: [URL1] };
    const queues = host.collections.get("pr-follow-pending")!;
    const set = queues.set.bind(queues);
    let full = true;
    queues.set = (k: string, v: unknown) => {
      if (full && k === "s2") throw new Error("disk full");
      return set(k, v);
    };
    await svc.poll();
    expect([host.record.sent.length, svc.pending.get("s1")?.length]).toEqual([0, 1]);
    full = false;
    await svc.poll();
    expect(host.record.sent.map((m) => m.id)).toEqual(["s2"]);
    expect(svc.pending.size).toBe(0);
  });

  it("deliver once when two flushes run at the same time", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    await svc.poll();
    host.state.busy.add("s1");
    world.reviews.push(review(2, "alice", "CHANGES_REQUESTED", "Rename this"));
    await svc.poll();
    host.state.busy.delete("s1");
    await Promise.all([svc.flush("s1"), svc.flush("s1")]);
    expect(host.record.sent.length).toBe(1);
  });

  it("give a failing Actions job's log tail, without colour codes, capped", async () => {
    const { world, host, links, svc } = fake();
    host.state.sessions = [session("s1")];
    links.prs.s1 = [URL1];
    const asked: string[][] = [];
    const lines = Array.from({ length: 80 }, (_, i) => `build\tRun tests\t2026-12-18T10:00:${String(i % 60).padStart(2, "0")}.1234567Z \x1b[31mline ${i}\x1b[0m`);
    host.process.route(async (bin, args) => {
      if (bin !== "gh") return undefined;
      asked.push(args);
      return args[3] === "7" ? { code: 0, stdout: `${lines.join("\n")}\n##[endgroup]\n`, stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404: Not Found\n" };
    });
    await svc.poll();
    world.rollup = rollup("FAILURE", run("build", "FAILURE", 7), run("e2e", "TIMED_OUT", 8), run("sneaky", "FAILURE", 9, { app: "github-actions", repo: "x/other", sha: "aaaaaaa1111" }));
    await svc.poll();
    expect(asked).toEqual([
      ["run", "view", "--job", "7", "--log-failed", "-R", "o/r"],
      ["run", "view", "--job", "8", "--log-failed", "-R", "o/r"],
    ]);
    const text = host.record.sent[0].text;
    expect(text).toContain("- build: https://github.com/o/r/actions/runs/9/job/7\n```\nline 20\n");
    expect(text).toContain("line 79\n```\n");
    expect(text).not.toContain("line 19\n");
    expect(text).not.toContain("\x1b");
    expect(text).toContain("- e2e: https://github.com/o/r/actions/runs/9/job/8\n  (log unavailable: HTTP 404: Not Found)\n");
    // A run of another repository, whatever its link says, is only linked: GitHub's check suite decides.
    expect(text).toContain("- sneaky: https://github.com/o/r/actions/runs/9/job/9\n  (not a GitHub Actions job of this pull request: see its link)\n");
  });
});

