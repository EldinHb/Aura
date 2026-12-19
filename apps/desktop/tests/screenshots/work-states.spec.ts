import { expect, test, type Page } from "@playwright/test";
import type { AirlockAction, Recap, Session, TurnResult } from "../../src/gen";

/**
 * Work states, the Result card, the Desk, a staged action, the recap strip and
 * the Handover screen, against a fake daemon, in both themes. Not a README
 * shot; run it when changing these views:
 *   SHOTS=/tmp/aura-workflow-shots pnpm exec playwright test -c playwright.screenshots.config.ts work-states
 */
const OUT = process.env.SHOTS ?? "test-results/work-states";
const now = Date.now();
const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const usage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, total_cost_usd: null, context_window: null, context_used: null, running_totals: false };
const id = (n: number) => `5e55a0e0-0000-4000-8000-${String(n).padStart(12, "0")}`;

function session(n: number, over: Partial<Session>): Session {
  return { id: id(n), title: `Session ${n}`, provider: "claude", agent: null, native_id: null, cwd: "/Users/sam/code/acme-api", worktree: null, group: null, workspace: "default", status: "idle", mode: "structured", model: "claude-opus-5-5", effort: "medium", permission_mode: null, sandbox_mode: null, command: null, created_at: at(300), last_activity: at(12), archived: false, pinned: false, last_error: null, pending_count: 0, exit_code: null, system_prompt: null, orchestrator: false, orchestrator_id: null, feature_owner: false, specialist_id: null, specialist_name: null, folderless: false, attention: null, scheduled_task_id: null, scheduled_task_name: null, usage, work_state: "idle", work_reason: { kind: "none" }, iteration: 0, ...over };
}

const pr = { url: "https://github.com/acme/api/pull/318", repo: "acme/api", number: 318, title: "Rate limiting", state: "open" as const, checks: "pending" as const, checks_passed: 2, checks_total: 5, review: "required" as const, mergeable: null, merge_queued: false, head_sha: null, merge_commit: null, source: "pr-status", checked_at: at(4) };
const summary = { turn_id: "turn-1", iteration: 2, ended_at: at(12), outcome_line: "Added a token-bucket rate limiter to /login and /api", files: 3, added: 120, deleted: 8, files_truncated: false, tests_run: 2, tests_failed: 0, pr: null, gaps: ["sensitive_path"] };
const RATE = id(1);
const sessions: Session[] = [
  session(1, { title: "Add rate limiting to the API", work_state: "review", work_reason: { kind: "result_ready" }, work_since: at(12), review: { turn_id: "turn-1", since: at(12) }, result: summary, iteration: 2, attention: "done", worktree: { repo_root: "/Users/sam/code/acme-api", path: "/tmp/wt-rate", branch: "feat/rate-limit" } }),
  session(2, { title: "Shell completion for the CLI", work_state: "review", work_reason: { kind: "result_ready" }, work_since: at(40), review: { turn_id: "t2", since: at(40) }, result: { ...summary, turn_id: "t2", files: 0, added: 0, deleted: 0, tests_run: 0, outcome_line: "Zsh needs compdef; bash works as is.", gaps: ["no_tests_ran"] } }),
  session(3, { title: "Migrate the billing webhooks", provider: "codex", work_state: "needs_you", work_reason: { kind: "approval", title: "pnpm prisma migrate deploy" }, work_since: at(3), pending_count: 1, status: "waiting_approval" }),
  session(4, { title: "Fix flaky login test", work_state: "needs_you", work_reason: { kind: "failed", message: "vitest exited with 1: 2 tests failed" }, work_since: at(25), blocker: { kind: "failed", message: "vitest exited with 1: 2 tests failed" }, attention: "failed" }),
  session(5, { title: "Docs for the new endpoints", work_state: "working", work_reason: { kind: "running" }, status: "running", work_since: at(6) }),
  session(6, { title: "Dependency upgrades", work_state: "waiting", work_reason: { kind: "checks_pending", pr: { ...pr, number: 311 } }, work_since: at(30) }),
  session(7, { title: "Spike: edge caching", work_state: "later", work_reason: { kind: "later", until: new Date(new Date(now).setHours(33, 0, 0, 0)).toISOString() }, later: { until: new Date(new Date(now).setHours(33, 0, 0, 0)).toISOString(), set_at: at(100) } }),
  session(8, { title: "Onboarding copy", work_state: "done", work_reason: { kind: "merged", pr: { ...pr, number: 305, state: "merged" } }, done_at: at(90) }),
  session(9, { title: "Old prototype", work_state: "idle", work_reason: { kind: "none" }, last_activity: at(60 * 30) }),
];

const full: TurnResult = {
  summary, outcome: "Added a token-bucket rate limiter to /login and /api, with per-IP and per-token buckets. Limits come from RATE_LIMITS in the config; the defaults are 10/min for login and 600/min for the API.", outcome_item_id: null,
  duration_ms: 252_000, cost_usd: 0.41, head_before: "a1b2c3d", head_after: "9f8e7d6", commits: 2, pushed: false, branch: "feat/rate-limit",
  file_stats: [{ path: "src/rateLimit.ts", added: 96, deleted: 0 }, { path: "src/server.ts", added: 4, deleted: 2 }, { path: ".github/workflows/ci.yml", added: 20, deleted: 6 }],
  since_review: { files: 1, added: 12, deleted: 2 }, tests: [], prs: [], workers: [], delivery: null,
  proof: {
    criteria: [
      { index: 0, text: "Login is limited to 10 attempts a minute per IP", status: "checked", reason: null, from_original: false },
      { index: 1, text: "The API returns 429 with Retry-After", status: "unchecked", reason: null, from_original: false },
      { index: 2, text: "Limits are configurable", status: "unchecked", reason: null, from_original: false },
    ],
    evidence: [{ kind: "failed_then_passed", command: "pnpm test", exit_code: 0, item_id: "c2", before_item_id: "c1" }, { kind: "passes", command: "cargo test", exit_code: 0, item_id: "c3", before_item_id: null }],
    gaps: [{ kind: "sensitive_path", paths: [".github/workflows/ci.yml"] }, { kind: "not_pushed", commits: 2 }],
    critic: { status: "off", error: null, findings: [], cost_usd: null },
  },
};

const staged: AirlockAction = {
  id: "air-1", session_id: RATE, leader_id: RATE, repo_root: "/Users/sam/code/acme-api", cwd: "/tmp/wt-rate", kind: "push", source: "remote_helper", argv: ["git", "push", "--force-with-lease", "origin", "feat/rate-limit"],
  summary: "Push feat/rate-limit → origin", warnings: ["force_push"], fingerprint: "f", status: "staged", staged_at: at(3), decided_at: null, decline_note: null, receipt: null,
  payload: { kind: "push", remote: "origin", remote_url: "https://github.com/acme/api.git", refs: [{ local_ref: "refs/heads/feat/rate-limit", remote_ref: "refs/heads/feat/rate-limit", old_sha: "a1b2c3d4e5", new_sha: "9f8e7d6c5b", force: true, commits: [{ sha: "9f8e7d6c5b", subject: "Add limiter" }, { sha: "8e7d6c5b4a", subject: "Config for limits" }], diff: { files: 3, added: 120, deleted: 8 } }] },
};

/** The billing session's open approval: in its history, and among the daemon's open requests. */
const approval = { id: "appr-1", session_id: id(3), turn_id: "turn-3", item_id: null, kind: "command" as const, title: "pnpm prisma migrate deploy", description: "Apply 2 pending migrations to the staging database",
  payload: { command: "pnpm prisma migrate deploy", cwd: "/Users/sam/code/acme-api" }, options: ["accept" as const, "accept_for_session" as const, "decline" as const], created_at: at(3) };
const history = (sid: string) => (sid === id(3) ? [
  { seq: 1, ts: at(5), event: { type: "turn_started", session_id: sid, turn: { id: "turn-3", session_id: sid, status: "running", started_at: at(5), ended_at: null, error: null, usage: null } } },
  { seq: 2, ts: at(3), event: { type: "approval_requested", session_id: sid, approval } },
] : []);

const recap = (since: string): Recap => ({
  since, needs_you: 2, review: 2, done: 1, merged: 1, failed: 1, spend_usd: 7.42, active_minutes: 184, running: [id(5)], airlock_staged: 1, envelopes_warned: [],
  entries: [
    { session_id: id(3), title: "Migrate the billing webhooks", to: "needs_you", reason: sessions[2].work_reason!, at: at(3) },
    { session_id: id(4), title: "Fix flaky login test", to: "needs_you", reason: sessions[3].work_reason!, at: at(25) },
    { session_id: RATE, title: "Add rate limiting to the API", to: "review", reason: { kind: "result_ready" }, at: at(12) },
    { session_id: id(2), title: "Shell completion for the CLI", to: "review", reason: { kind: "result_ready" }, at: at(40) },
    { session_id: id(8), title: "Onboarding copy", to: "done", reason: sessions[7].work_reason!, at: at(90) },
  ],
});

async function mockDaemon(page: Page, opts: { recapSince?: string } = {}) {
  await page.routeWebSocket("ws://127.0.0.1:19998/**", (socket) => {
    socket.onMessage((raw) => {
      if (typeof raw !== "string") return;
      const { id: rid, method, params } = JSON.parse(raw);
      let result: unknown = null;
      switch (method) {
        case "daemon.info": result = { port: 19998, token: "shots", pid: 1, version: "0.6.14", started_at: at(600), data_dir: "/tmp" }; break;
        case "provider.list": result = []; break;
        case "session.list": result = sessions; break;
        case "session.get": result = sessions.find((s) => s.id === params.id); break;
        case "session.pending": result = { approvals: [approval], inputs: [] }; break;
        case "session.history": result = history(params.id); break;
        case "work.result": result = params.id === RATE ? full : { ...full, summary: sessions.find((s) => s.id === params.id)?.result, proof: { ...full.proof!, criteria: [], evidence: [], gaps: [{ kind: "no_tests_ran" }] }, file_stats: [], since_review: null, commits: 0, branch: null }; break;
        case "work.recap": result = opts.recapSince ? recap(opts.recapSince) : recap(params.since); break;
        case "airlock.list": result = [staged]; break;
        case "envelope.list": result = [{ id: "env-1", scope: { kind: "session", session_id: RATE }, cap_usd: 5, cap_minutes: null, used_usd: 3.1, used_minutes: 41, cost_known: true, state: "ok", wrap_up_sent_at: null, reached_at: null, updated_at: at(1) }]; break;
        case "collision.list": result = [{ repo_root: "/Users/sam/code/acme-api", a: RATE, b: id(5), files: [{ path: "src/server.ts", severity: "overlapping_hunks", a_lines: [{ start: 40, end: 58 }], b_lines: [{ start: 44, end: 61 }] }], worst: "overlapping_hunks", stale: false, computed_at: at(1) }]; break;
        case "mods.inbox": result = []; break;
        case "settings.get": result = null; break;
        default:
          if (/history|commands|native|list|candidates|status|diff_stat|log|worktrees|branches/.test(method)) result = [];
      }
      socket.send(JSON.stringify({ id: rid, result }));
    });
  });
}

const settings = (theme: string, deskHome: boolean) => JSON.stringify({ theme, deskHome });

for (const theme of ["dark", "light"] as const) {
  test(`sidebar and Result card, ${theme}`, async ({ page }) => {
    await page.addInitScript((s) => { localStorage.setItem("aura.settings.v1", s); localStorage.setItem("aura.recap.since", new Date().toISOString()); }, settings(theme, false));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await mockDaemon(page);
    await page.goto(`/?port=19998&token=shots&session=${RATE}`);
    await expect(page.locator(".inspector [data-work-card='result']")).toBeVisible();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/${theme}-session.png` });
    await page.locator(".sidebar").screenshot({ path: `${OUT}/${theme}-sidebar.png` });
    await page.locator(".inspector [data-work-card='result']").screenshot({ path: `${OUT}/${theme}-result-card.png` });
  });

  test(`Desk with a result and a staged push, ${theme}`, async ({ page }) => {
    await page.addInitScript((s) => { localStorage.setItem("aura.settings.v1", s); localStorage.setItem("aura.recap.since", new Date().toISOString()); }, settings(theme, true));
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockDaemon(page);
    await page.goto(`/?port=19998&token=shots`);
    const desk = page.getByRole("region", { name: "Desk" });
    await expect(desk).toBeVisible();
    // The approval's exact command and its buttons, not a loading line.
    await expect(page.locator(".desk-card [data-approval-id='appr-1']")).toBeVisible();
    await expect(page.locator(".desk-card")).not.toContainText("Loading what it asks");
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${theme}-desk-needs-you.png` });
    await desk.press("j");
    await desk.press("j");
    await expect(page.locator(".desk-card [data-work-card='result']")).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${theme}-desk-result.png` });
    await desk.press("j");
    await desk.press("j");
    await expect(page.locator(".desk-card [data-work-card='airlock']")).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${theme}-desk-airlock.png` });
  });

  test(`recap strip and Later menu, ${theme}`, async ({ page }) => {
    await page.addInitScript((s) => { localStorage.setItem("aura.settings.v1", s); localStorage.setItem("aura.recap.since", new Date(Date.now() - 75 * 60_000).toISOString()); }, settings(theme, false));
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockDaemon(page);
    await page.goto(`/?port=19998&token=shots&session=${id(2)}`);
    await expect(page.locator(".recap-strip")).toBeVisible();
    await page.locator(".sidebar").screenshot({ path: `${OUT}/${theme}-recap-strip.png` });
    await page.evaluate(async () => {
      const path = "/src/lib/commands.ts";
      const commands = (await import(/* @vite-ignore */ path)) as { runCommand: (id: string) => void };
      commands.runCommand("work.later");
    });
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.screenshot({ path: `${OUT}/${theme}-later-menu.png` });
  });

  test(`Handover screen, ${theme}`, async ({ page }) => {
    await page.addInitScript((s) => { localStorage.setItem("aura.settings.v1", s); localStorage.setItem("aura.recap.since", new Date(Date.now() - 15 * 3_600_000).toISOString()); }, settings(theme, false));
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockDaemon(page);
    await page.goto(`/?port=19998&token=shots&session=${id(2)}`);
    await expect(page.getByRole("dialog", { name: /h away/ })).toBeVisible();
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${theme}-handover.png` });
  });

  test(`settings, ${theme}`, async ({ page }) => {
    await page.addInitScript((s) => { localStorage.setItem("aura.settings.v1", s); localStorage.setItem("aura.recap.since", new Date().toISOString()); }, settings(theme, false));
    await page.setViewportSize({ width: 1440, height: 1100 });
    await mockDaemon(page);
    await page.goto(`/?port=19998&token=shots&session=${id(2)}`);
    await page.evaluate(async () => {
      const path = "/src/lib/commands.ts";
      const commands = (await import(/* @vite-ignore */ path)) as { runCommand: (id: string) => void };
      commands.runCommand("settings.open");
    });
    const section = page.locator(".work-settings").first();
    await section.scrollIntoViewIfNeeded();
    await expect(section).toBeVisible();
    await section.screenshot({ path: `${OUT}/${theme}-settings-work.png` });
  });
}
