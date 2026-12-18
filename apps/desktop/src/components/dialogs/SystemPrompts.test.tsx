import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EffectivePrompt, PromptContext, ProviderInfo, Session, SystemPrompts } from "../../gen";
import type { RpcClient } from "../../lib/rpc";
import { useStore } from "../../state/store";
import { SettingsDialog } from "./SettingsDialog";
import { SystemPromptDialog } from "./SystemPromptDialog";

let prompts: SystemPrompts;
const setGlobalPrompt = vi.fn(async (prompt: string | null) => {
  prompts = { ...prompts, global: prompt ?? prompts.default_global, global_is_default: prompt === null };
  return prompts;
});
const setAgentPrompt = vi.fn(async (agent: string, prompt: string | null) => {
  const agents = { ...prompts.agents };
  if (prompt) agents[agent] = prompt;
  else delete agents[agent];
  prompts = { ...prompts, agents };
  return prompts;
});
const setSystemPrompt = vi.fn(async () => ({}) as Session);
let effective: EffectivePrompt;
// Stands in for the daemon: keeps text inside `{{#if orchestrator}}` only for orchestrators.
const renderPrompt = vi.fn(async (text: string, context: PromptContext) => ({
  text: text.replace(/\{\{#if orchestrator\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, body: string) => (context.orchestrator ? body : "")),
  warnings: text.includes("{{#if sunny}}") ? ["unknown condition `sunny`: the block is left as written"] : [],
}));
const writeText = vi.fn(async () => {});

const providers = [
  { kind: "claude", display_name: "Claude Code", agents: [] },
  { kind: "acp", display_name: "ACP", agents: [{ id: "gemini", display_name: "Gemini CLI", available: true }, { id: "goose", display_name: "goose", available: false }] },
] as unknown as ProviderInfo[];

beforeEach(() => {
  effective = {
    parts: [
      { label: "Global prompt", source: "default", text: "Sign GitHub posts" },
      { label: "Formatting", source: "aura", text: "Write markdown" },
      { label: "Session prompt", source: "user", text: "Use pnpm" },
      { label: "Specialist · Tester", source: "specialist", text: "Break it" },
    ],
    text: "Sign GitHub posts\n\nWrite markdown\n\nUse pnpm\n\nBreak it",
    pending: false,
    new_conversation: false,
  };
  Object.assign(navigator, { clipboard: { writeText } });
  prompts = { global: "Sign GitHub posts", global_is_default: true, default_global: "Sign GitHub posts", agents: { "acp:gemini": "Be brief" } };
  vi.clearAllMocks();
  useStore.setState({
    providers,
    dialog: { kind: "none" },
    sessions: { s1: { id: "s1", title: "Fix bug", status: "idle", system_prompt: "Use pnpm" } as Session },
    client: {
      systemPrompts: () => Promise.resolve(prompts),
      setGlobalPrompt,
      setAgentPrompt,
      setSystemPrompt,
      effectivePrompt: () => Promise.resolve(effective),
      renderPrompt,
    } as unknown as RpcClient,
  });
});
afterEach(cleanup);

it("edits the global prompt, resets it to the default and sets per-agent prompts", async () => {
  render(<SettingsDialog tab="prompts" />);
  const global = (await screen.findByText("Global · Aura's default")).parentElement!.querySelector("textarea")!;
  expect(global.value).toBe("Sign GitHub posts");
  expect(screen.queryByText("Reset to default")).toBeNull();

  expect(screen.queryByText("Save")).toBeNull();
  fireEvent.change(global, { target: { value: "My rules" } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(setGlobalPrompt).toHaveBeenCalledWith("My rules"));
  fireEvent.click(await screen.findByText("Reset to default"));
  await waitFor(() => expect(setGlobalPrompt).toHaveBeenLastCalledWith(null));

  const gemini = screen.getByText("Gemini CLI", { selector: "label" }).parentElement!.querySelector("textarea")!;
  expect(gemini.value).toBe("Be brief");
  fireEvent.change(gemini, { target: { value: "" } });
  fireEvent.click(screen.getByText("Gemini CLI", { selector: "label" }).parentElement!.querySelector<HTMLButtonElement>(".btn.primary")!);
  await waitFor(() => expect(setAgentPrompt).toHaveBeenCalledWith("acp:gemini", null));
  const labels = [...document.querySelectorAll(".prompt-field label")].map((l) => l.textContent);
  expect(labels).toEqual(["Global · Aura's default", "Claude Code", "Gemini CLI"]);
});

it("saves a session's own prompt", async () => {
  render(<SystemPromptDialog sessionId="s1" />);
  const input = screen.getByPlaceholderText(/this session only/) as HTMLTextAreaElement;
  expect(input.value).toBe("Use pnpm");
  expect(screen.getByRole("tab", { name: "This session" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(setSystemPrompt).toHaveBeenCalledWith("s1", null));
});


it("shows the full system prompt part by part, read-only, and copies it whole", async () => {
  render(<SystemPromptDialog sessionId="s1" view="full" />);
  expect(screen.getByRole("tab", { name: "Full system prompt" }).getAttribute("aria-selected")).toBe("true");
  const parts = await screen.findAllByRole("region");
  expect(parts.map((p) => p.getAttribute("aria-label"))).toEqual(["Global prompt", "Formatting", "Session prompt", "Specialist · Tester"]);
  expect(parts.map((p) => p.querySelector(".chip")!.textContent)).toEqual(["Aura's default", "Aura", "Yours", "Specialist"]);
  expect(parts[3].querySelector("pre")!.textContent).toBe("Break it");
  expect(document.querySelector(".prompt-full textarea")).toBeNull();
  expect(screen.getByText(/as the current settings make it/)).toBeTruthy();
  fireEvent.click(screen.getByText("Copy full prompt"));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(effective.text));

  // Unsaved edits are called out; they are not in the prompt shown.
  fireEvent.click(screen.getByRole("tab", { name: "This session" }));
  fireEvent.change(screen.getByPlaceholderText(/this session only/), { target: { value: "Use npm" } });
  fireEvent.click(screen.getByRole("tab", { name: "Full system prompt" }));
  expect(screen.getByText(/Unsaved changes to this session's prompt are not included/)).toBeTruthy();
});

it("says when the running agent has an earlier prompt, and when the prompt cannot be read", async () => {
  effective = { ...effective, pending: true };
  render(<SystemPromptDialog sessionId="s1" view="full" />);
  expect(await screen.findByText(/applies from its next start/)).toBeTruthy();
  cleanup();
  useStore.setState({ client: { ...useStore.getState().client, effectivePrompt: () => Promise.reject(new Error("unknown method")) } as unknown as RpcClient });
  render(<SystemPromptDialog sessionId="s1" view="full" />);
  expect(await screen.findByText("unknown method")).toBeTruthy();
  expect((screen.getByText("Copy full prompt") as HTMLButtonElement).disabled).toBe(true);
});

it("previews conditional sections in the chosen context and warns about unknown conditions", async () => {
  render(<SettingsDialog tab="prompts" />);
  const global = (await screen.findByText("Global · Aura's default")).parentElement!.querySelector("textarea")!;
  expect(document.querySelector(".prompt-field .prompt-effective")).toBeNull();
  fireEvent.change(global, { target: { value: "Base.{{#if orchestrator}} Ask me.{{/if}}" } });
  const preview = await screen.findByText("Preview · Plain session on Claude Code");
  expect(preview.parentElement!.querySelector("pre")!.textContent).toBe("Base.");
  expect(renderPrompt).toHaveBeenLastCalledWith("Base.{{#if orchestrator}} Ask me.{{/if}}", { orchestrator: false, worker: false, feature_owner: false, load_balancer: false, agent: "claude" });

  fireEvent.change(screen.getByLabelText("Preview as"), { target: { value: "orchestrator-lb" } });
  fireEvent.change(screen.getByLabelText("on"), { target: { value: "acp:gemini" } });
  await waitFor(() => expect(screen.getByText("Preview · Orchestrator with load balancer on Gemini CLI").parentElement!.querySelector("pre")!.textContent).toBe("Base. Ask me."));
  expect(renderPrompt).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ orchestrator: true, load_balancer: true, agent: "acp:gemini" }));

  fireEvent.change(global, { target: { value: "{{#if sunny}}x{{/if}}" } });
  expect(await screen.findByText("unknown condition `sunny`: the block is left as written")).toBeTruthy();
});
