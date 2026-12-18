import { expect, test, type Page } from "@playwright/test";
import type { EffectivePrompt, PromptContext, ProviderInfo, Session, SystemPrompts } from "../../src/gen";

/**
 * The full system prompt of a session, and conditional sections in Settings → Prompts,
 * against a fake daemon. Not README shots; run on their own:
 *   SHOTS=/tmp/prompts pnpm exec playwright test -c playwright.screenshots.config.ts system-prompt
 */
const OUT = process.env.SHOTS ?? "test-results/system-prompt";
const STORE: string = "/src/state/store.ts";
const now = Date.now();
const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
const usage0 = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, total_cost_usd: null, context_window: null, context_used: null, running_totals: false };
const lead = "5e55a0e0-0000-4000-8000-000000000001";
const sid = "5e55a0e0-0000-4000-8000-000000000002";

function session(id: string, over: Partial<Session>): Session {
  return {
    id, title: id, provider: "claude", agent: null, native_id: null, cwd: "/Users/sam/code/shop", worktree: null, group: null, workspace: "default",
    status: "idle", mode: "structured", model: "claude-opus-5-5", effort: "high", permission_mode: null, sandbox_mode: null, command: null, created_at: at(600),
    last_activity: at(5), archived: false, pinned: false, usage: usage0, last_error: null, pending_count: 0, exit_code: null, system_prompt: "Run `pnpm test` before you report.",
    orchestrator: false, orchestrator_id: null, feature_owner: false, specialist_id: null, specialist_name: null, folderless: false, attention: null,
    scheduled_task_id: null, scheduled_task_name: null, ...over,
  };
}
const sessions: Session[] = [
  session(lead, { title: "Checkout revamp", feature_owner: true, orchestrator: true, system_prompt: null }),
  session(sid, { title: "Frontend engineer", orchestrator_id: lead, specialist_id: "frontend-engineer", specialist_name: "Frontend engineer" }),
];
const providers = [
  { kind: "claude", display_name: "Claude Code", available: true, version: "2.1", binary: null, capabilities: { structured: true, models: true, effort: true, permission_modes: [], sandbox_modes: [] }, agents: [] },
  { kind: "codex", display_name: "Codex", available: true, version: "0.9", binary: null, capabilities: { structured: true, models: true, effort: true, permission_modes: [], sandbox_modes: [] }, agents: [] },
] as unknown as ProviderInfo[];

const GLOBAL = "You are running inside Aura and act on behalf of the user.\n\n{{#if orchestrator}}\n{{#unless load_balancer}}\nWhen the user has not said which model and effort a worker uses, ask them.\n{{/unless}}\n{{/if}}\nEnd every GitHub post with a line saying an AI agent wrote it.\n{{#if sunny}}Enjoy the weather.{{/if}}";
const prompts: SystemPrompts = { global: GLOBAL, global_is_default: false, default_global: "", agents: { codex: "Run `cargo fmt` before you commit." }, behaviours: [
  { id: "writing-code", name: "Writing code", prompt: "Read the surrounding code first and match its style.", hidden: false, built_in: true },
  { id: "testing", name: "Testing", prompt: "Run the tests you touched{{#if worker}} and report the command{{/if}}.", hidden: false, built_in: true },
  { id: "research", name: "Research", prompt: "", hidden: true, built_in: true },
  { id: "data-migrations", name: "Data migrations", prompt: "Back up first; make every migration reversible.", hidden: false, built_in: false },
] };
const agentFiles = [
  { id: "claude", agents: ["Claude Code"], path: "/Users/sam/.claude/CLAUDE.md", exists: true, content: "# Global rules\n\nAsk before pushing.", note: null },
  { id: "codex", agents: ["Codex"], path: "/Users/sam/.codex/AGENTS.md", exists: false, content: "", note: null },
  { id: "gemini", agents: ["Antigravity"], path: "/Users/sam/.gemini/GEMINI.md", exists: true, content: "Be concise.", note: "Gemini CLI and Antigravity both read this file." },
];
const effective: EffectivePrompt = {
  parts: [
    { label: "Global prompt", source: "user", text: "You are running inside Aura and act on behalf of the user.\n\nEnd every GitHub post with a line saying an AI agent wrote it." },
    { label: "Formatting", source: "aura", text: "Formatting: Aura shows your replies as GitHub-flavoured markdown. Write links as markdown links or full URLs so they are clickable." },
    { label: "Session prompt", source: "user", text: "Run `pnpm test` before you report." },
    { label: "Worker", source: "aura", text: "## You are a worker\n\nAnother agent, the orchestrator session \"Checkout revamp\", started this session and sends you tasks." },
    { label: "Team", source: "aura", text: "## Your team\n\nYou work on a feature owner's team. The `aura` MCP server has your team's tools." },
    { label: "Specialist · Frontend engineer", source: "specialist", text: "## Your role: Frontend engineer\n\nBuilds the user interface.\n\nRead the surrounding code first and write code that reads like it." },
  ],
  text: "",
  pending: true,
  new_conversation: false,
};
effective.text = effective.parts.map((p) => p.text).join("\n\n");

/** Enough of the daemon's evaluation for the shots: the one nested block in GLOBAL. */
function render(text: string, ctx: PromptContext) {
  const out = text
    .replace(/\{\{#if orchestrator\}\}\n\{\{#unless load_balancer\}\}\n([^\n]*\n)\{\{\/unless\}\}\n\{\{\/if\}\}\n/, (_, line: string) => (ctx.orchestrator && !ctx.load_balancer ? line : ""))
    .replace(/\n{3,}/g, "\n\n");
  return { text: out, warnings: text.includes("{{#if sunny}}") ? ["unknown condition `sunny`: the block is left as written"] : [] };
}

async function mockDaemon(page: Page) {
  await page.routeWebSocket("ws://127.0.0.1:19997/**", (socket) => {
    socket.onMessage((raw) => {
      if (typeof raw !== "string") return;
      const { id: rid, method, params } = JSON.parse(raw);
      let result: unknown = null;
      switch (method) {
        case "daemon.info": result = { port: 19997, token: "shots", pid: 1, version: "0.6.14", started_at: at(600), data_dir: "/tmp" }; break;
        case "provider.list": result = providers; break;
        case "session.list": result = sessions; break;
        case "session.get": result = sessions.find((s) => s.id === params.id); break;
        case "session.pending": result = { approvals: [], inputs: [] }; break;
        case "workspace.list": result = [{ id: "default", name: "Default", created_at: at(9000), position: 0 }]; break;
        case "workspace.touch": result = true; break;
        case "fs.home": result = "/Users/sam"; break;
        case "prompts.get": result = prompts; break;
        case "prompts.effective": result = effective; break;
        case "prompts.render": result = render(params.text, params.context); break;
        case "agent_files.list": result = agentFiles; break;
        default:
          if (/history|commands|native|list|candidates|status|diff_stat|log|worktrees|branches|search_files|inbox/.test(method)) result = [];
      }
      socket.send(JSON.stringify({ id: rid, result }));
    });
  });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await mockDaemon(page);
});

for (const scheme of ["dark", "light"] as const) {
  test(`full system prompt and conditional sections (${scheme})`, async ({ page }) => {
    await page.addInitScript((theme) => localStorage.setItem("aura.settings.v1", JSON.stringify({ theme })), scheme);
    await page.goto(`/?port=19997&token=shots&session=${sid}`);
    await expect(page.locator(`[data-session-id="${sid}"]`)).toBeVisible();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    await page.getByRole("option", { name: /Show full system prompt…/ }).click();
    await expect(page.getByText("Specialist · Frontend engineer")).toBeVisible();
    await page.waitForTimeout(300);
    await page.locator(".modal").screenshot({ path: `${OUT}/full-${scheme}.png` });

    await page.evaluate((path) => import(path).then((m) => m.useStore.getState().openDialog({ kind: "settings", tab: "prompts" })), STORE);
    await page.locator(".prompt-syntax summary").click();
    await page.getByLabel("Preview as").selectOption("orchestrator");
    await page.getByText(/^Preview · Orchestrator on/).first().click();
    await expect(page.getByText("unknown condition `sunny`: the block is left as written")).toBeVisible();
    await page.waitForTimeout(300);
    await page.locator(".modal").screenshot({ path: `${OUT}/settings-${scheme}.png` });
    await page.locator("#behaviours-head").scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await page.locator(".modal").screenshot({ path: `${OUT}/behaviours-${scheme}.png` });
    await page.locator("#agent-files-head").scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await page.locator(".modal").screenshot({ path: `${OUT}/agent-files-${scheme}.png` });
  });
}
