// @vitest-environment jsdom
// The composer's writing assistant: menu states, the remembered model, running and cancelling,
// errors, and a suggestion that only "Use" puts in the box — never sent by itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RPC, type AssistModels } from "../shared/types";
import { fakeCtx } from "../test/ctx";
import { CHOICE_KEY, resetAssistModels } from "./assist";
import { Composer } from "./Composer";
import { setCtx } from "./ctx";
import { initialState, useTeams } from "./store";

const MODELS: AssistModels = {
  providers: [
    { provider: "claude", version: "2.1.0", models: [
      { id: "haiku", displayName: "Haiku 4.5", description: "fast", efforts: [], defaultEffort: null, isDefault: false },
      { id: "sonnet", displayName: "Sonnet 4.5", description: null, efforts: [], defaultEffort: null, isDefault: true },
    ] },
    { provider: "codex", version: null, models: [{ id: "gpt-5", displayName: "GPT-5", description: null, efforts: ["low", "high"], defaultEffort: "low", isDefault: true }] },
  ],
  defaults: { provider: "claude", model: "haiku" },
};

type Pending = { params: Record<string, unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void };

function setup(extra: Record<string, unknown> = {}, stored?: unknown) {
  const runs: Pending[] = [];
  const fake = fakeCtx({
    [RPC.assistModels]: MODELS,
    [RPC.assist]: (params: Record<string, unknown>) => new Promise((resolve, reject) => runs.push({ params, resolve, reject })),
    [RPC.assistCancel]: true,
    ...extra,
  });
  if (stored !== undefined) fake.storage.set(CHOICE_KEY, stored);
  const onSend = vi.fn();
  render(<Composer chatId="chat-a" title="Platform team" onSend={onSend} />);
  return { ...fake, runs, onSend };
}

const box = () => screen.getByRole("textbox", { name: "Message Platform team" }) as HTMLTextAreaElement;
const openMenu = async () => {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Writing assistant" })));
  return screen.getByRole("dialog", { name: "Writing assistant" });
};
const typeDraft = (text: string) => fireEvent.change(box(), { target: { value: text } });

describe("writing assistant", () => {
  beforeEach(() => {
    resetAssistModels();
    useTeams.setState(initialState);
  });
  afterEach(() => {
    cleanup();
    setCtx(null);
  });

  it("Ctrl+J opens the menu, Esc closes it; rewrite and fix need a draft", async () => {
    setup();
    await act(async () => {});
    await act(async () => fireEvent.keyDown(box(), { key: "j", ctrlKey: true }));
    const menu = screen.getByRole("dialog", { name: "Writing assistant" });
    expect(document.activeElement).toBe(screen.getByLabelText("Write for me"));
    for (const name of ["Rephrase", "Shorter", "Longer", "More formal", "More casual", "Emojify", "Fix spelling & grammar"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    typeDraft("hey can u look");
    await openMenu();
    expect((screen.getByRole("button", { name: "Shorter" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Fix spelling & grammar" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("Write for me: Enter runs with the instruction and the draft; Use fills the box, never sends", async () => {
    const { runs, onSend } = setup();
    await act(async () => {});
    typeDraft("about friday");
    await openMenu();
    fireEvent.change(screen.getByLabelText("Write for me"), { target: { value: "ask Bob to move the demo to Friday" } });
    await act(async () => fireEvent.keyDown(screen.getByLabelText("Write for me"), { key: "Enter" }));
    expect(runs).toHaveLength(1);
    expect(runs[0].params).toEqual({ requestId: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/), chatId: "chat-a", mode: "compose", instruction: "ask Bob to move the demo to Friday", text: "about friday", provider: "claude", model: "haiku" });
    expect(screen.getByRole("status").textContent).toContain("Write for me…");
    await act(async () => runs[0].resolve({ text: "Hi Bob, could we move the demo to <b>Friday</b>?", notes: "Assumed this Friday.", modelId: "claude-haiku-4-5" }));
    const card = screen.getByRole("region", { name: "Write for me: suggestion" });
    expect(card.querySelector(".teams-assist-text")?.textContent).toBe("Hi Bob, could we move the demo to <b>Friday</b>?");
    expect(card.querySelector("b, del, ins")).toBeNull();
    expect(card.textContent).toContain("Assumed this Friday.");
    expect(card.textContent).toContain("Claude · Haiku 4.5 (claude-haiku-4-5)");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use" })));
    expect(box().value).toBe("Hi Bob, could we move the demo to <b>Friday</b>?");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("a rewrite shows a word diff against the draft; Discard keeps the draft", async () => {
    const { runs } = setup();
    await act(async () => {});
    typeDraft("I has went to the store");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Fix spelling & grammar" })));
    expect(runs[0].params).toMatchObject({ mode: "proofread", text: "I has went to the store" });
    expect(runs[0].params).not.toHaveProperty("instruction");
    await act(async () => runs[0].resolve({ text: "I went to the store.", modelId: null }));
    expect([...document.querySelectorAll(".teams-assist-del")].map((d) => d.textContent)).toEqual(["has "]);
    expect([...document.querySelectorAll(".teams-assist-ins")].map((d) => d.textContent)).toEqual(["."]);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(box().value).toBe("I has went to the store");
  });

  it("rewrite styles send their style; Try again asks again with a new request id", async () => {
    const { runs } = setup();
    await act(async () => {});
    typeDraft("please send the report");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More formal" })));
    expect(runs[0].params).toMatchObject({ mode: "rewrite", style: "formal", text: "please send the report" });
    await act(async () => runs[0].resolve({ text: "Could you please send the report?", modelId: null }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(runs).toHaveLength(2);
    expect(runs[1].params).toMatchObject({ mode: "rewrite", style: "formal" });
    expect(runs[1].params.requestId).not.toBe(runs[0].params.requestId);
  });

  it("Cancel stops the run by its id; its late answer is dropped", async () => {
    const { runs, rpc } = setup();
    await act(async () => {});
    typeDraft("draft");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shorter" })));
    expect((screen.getByRole("button", { name: "Writing assistant" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(rpc).toHaveBeenCalledWith(RPC.assistCancel, { requestId: runs[0].params.requestId });
    await act(async () => runs[0].resolve({ text: "late", modelId: null }));
    expect(screen.queryByText("late")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("leaving the chat cancels a running suggestion", async () => {
    const { runs, rpc } = setup();
    await act(async () => {});
    typeDraft("draft");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rephrase" })));
    cleanup();
    expect(rpc).toHaveBeenCalledWith(RPC.assistCancel, { requestId: runs[0].params.requestId });
  });

  it.each([
    ["timeout", /took too long/],
    ["unavailable", /Claude can't be used here: the CLI crashed/],
    ["busy", /Another suggestion is still running/],
    ["failed", /the CLI crashed/],
  ])("%s: said inline, with Try again; the draft stays", async (code, said) => {
    const { runs } = setup();
    await act(async () => {});
    typeDraft("my draft");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Longer" })));
    await act(async () => runs[0].reject(Object.assign(new Error("the CLI crashed"), { code })));
    expect(screen.getByRole("alert").textContent).toMatch(said);
    expect(box().value).toBe("my draft");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(runs).toHaveLength(2);
  });

  it("a cancelled run says nothing", async () => {
    const { runs } = setup();
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Emojify" })));
    await act(async () => runs[0].reject(Object.assign(new Error("cancelled"), { code: "cancelled" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  const modelButton = () => screen.getByRole("button", { name: /^Model: / });
  const chooseModel = async (name: RegExp) => {
    await act(async () => fireEvent.click(modelButton()));
    await act(async () => fireEvent.click(screen.getByRole("option", { name })));
  };

  it("the model: the last choice is remembered and used; one no longer installed falls back to the defaults", async () => {
    const first = setup();
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    expect(modelButton().textContent).toContain("Claude · Haiku 4.5");
    await chooseModel(/GPT-5/);
    expect(first.storage.get(CHOICE_KEY)).toEqual({ provider: "codex", model: "gpt-5" });
    expect(modelButton().textContent).toContain("Codex · GPT-5");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shorter" })));
    expect(first.runs[0].params).toMatchObject({ provider: "codex", model: "gpt-5" });
    cleanup();

    resetAssistModels();
    setup({}, { provider: "codex", model: "gpt-5" });
    await act(async () => {});
    await openMenu();
    expect(modelButton().textContent).toContain("Codex · GPT-5");
    cleanup();

    resetAssistModels();
    setup({}, { provider: "codex", model: "gone-model" });
    await act(async () => {});
    await openMenu();
    expect(modelButton().textContent).toContain("Claude · Haiku 4.5");
  });

  it("a provider's default is a choice of its own (model null)", async () => {
    const { runs, storage } = setup();
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    await chooseModel(/^Claude default$/);
    expect(storage.get(CHOICE_KEY)).toEqual({ provider: "claude", model: null });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shorter" })));
    expect(runs[0].params).toMatchObject({ provider: "claude", model: null });
  });

  it("three providers and a long OpenCode list: grouped, searchable, chosen with the keyboard; Esc closes only the list", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: i === 7 ? "anthropic/claude-sonnet-4-5" : `vendor${i}/model-${i}`, displayName: i === 7 ? "Claude Sonnet 4.5" : `Model ${i}`,
      description: null, efforts: [], defaultEffort: null, isDefault: false }));
    const models: AssistModels = { ...MODELS, providers: [...MODELS.providers, { provider: "opencode", version: "0.9", models: many }] };
    const { storage, runs } = setup({ [RPC.assistModels]: models });
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    await act(async () => fireEvent.click(modelButton()));
    expect(screen.getByText("OpenCode 0.9")).toBeTruthy();
    expect(screen.getAllByRole("option").length).toBe(2 + 1 + 1 + 1 + 1 + 40);
    const search = screen.getByRole("searchbox", { name: "Search models" });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "anthropic sonnet" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Claude Sonnet 4.5anthropic/claude-sonnet-4-5"]);
    fireEvent.change(search, { target: { value: "sonnet" } });
    expect(screen.getAllByRole("option").length).toBe(2);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
    expect(storage.get(CHOICE_KEY)).toEqual({ provider: "opencode", model: "anthropic/claude-sonnet-4-5" });
    expect(screen.queryByRole("listbox", { name: "Models" })).toBeNull();
    await act(async () => fireEvent.click(modelButton()));
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search models" }), { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Models" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Writing assistant" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shorter" })));
    expect(runs[0].params).toMatchObject({ provider: "opencode", model: "anthropic/claude-sonnet-4-5" });
    expect(screen.getByRole("status").textContent).toContain("OpenCode · Claude Sonnet 4.5");
  });

  it("a short list has no search field", async () => {
    setup();
    await act(async () => {});
    await openMenu();
    await act(async () => fireEvent.click(modelButton()));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getAllByRole("option").length).toBe(5);
  });

  it("nothing installed: the menu says so instead of the actions; the list failing: Retry", async () => {
    setup({ [RPC.assistModels]: { providers: [], unavailable: [], defaults: { provider: null, model: null } } });
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    expect(screen.getByRole("status").textContent).toContain("No assistant available. Install Claude Code, the Codex CLI or OpenCode");
    expect(screen.queryByRole("button", { name: "Shorter" })).toBeNull();
    expect(screen.queryByLabelText("Write for me")).toBeNull();
    cleanup();

    resetAssistModels();
    const fake = setup({ [RPC.assistModels]: () => Promise.reject(new Error("not reachable")) });
    await act(async () => {});
    await openMenu();
    expect(screen.getByRole("alert").textContent).toContain("not reachable");
    fake.answers[RPC.assistModels] = MODELS;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(modelButton().textContent).toContain("Claude · Haiku 4.5");
  });

  it("installed but none usable: the menu shows the first reason, and Check again reads again", async () => {
    const fake = setup({ [RPC.assistModels]: { providers: [], defaults: { provider: null, model: null },
      unavailable: [{ provider: "codex", version: "0.40.0", reason: "update Codex to 0.45 or newer" }, { provider: "claude", version: null, reason: "needs a newer Aura" }] } });
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    expect(screen.getByRole("status").textContent).toContain("Codex 0.40.0 can't be used here: update Codex to 0.45 or newer");
    expect(screen.queryByRole("button", { name: "Shorter" })).toBeNull();
    fake.answers[RPC.assistModels] = MODELS;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    expect(screen.getByRole("button", { name: "Shorter" })).toBeTruthy();
  });

  it("unusable providers are listed disabled with their reason, never chosen", async () => {
    const { storage } = setup({ [RPC.assistModels]: { ...MODELS, unavailable: [{ provider: "opencode", version: "0.3.0", reason: "needs a newer Aura" }] } });
    await act(async () => {});
    typeDraft("x");
    await openMenu();
    await act(async () => fireEvent.click(modelButton()));
    const group = screen.getByRole("group", { name: "Not available" });
    const off = group.querySelector('[role="option"]')!;
    expect(off.getAttribute("aria-disabled")).toBe("true");
    expect(off.textContent).toBe("OpenCode 0.3.0needs a newer Aura");
    fireEvent.click(off);
    expect(storage.get(CHOICE_KEY)).toBeUndefined();
    expect(screen.getByRole("listbox", { name: "Models" })).toBeTruthy();
    // ↑/↓ only walk the usable ones.
    const list = screen.getByRole("listbox", { name: "Models" });
    for (let i = 0; i < 10; i++) fireEvent.keyDown(list, { key: "ArrowDown" });
    await act(async () => fireEvent.keyDown(list, { key: "Enter" }));
    expect(storage.get(CHOICE_KEY)).toEqual({ provider: "codex", model: "gpt-5" });
  });

  it("the models are read again under another account, also when a read was still on the way", async () => {
    const reads: Array<(v: unknown) => void> = [];
    const { rpc } = setup({ [RPC.assistModels]: () => new Promise((r) => reads.push(r)) });
    await act(async () => {});
    const asked = () => rpc.mock.calls.filter(([n]) => n === RPC.assistModels).length;
    expect(asked()).toBe(1);
    // Another account while the first read is still on the way: read again, the old answer dropped.
    await act(async () => useTeams.setState({ account: useTeams.getState().account + 1 }));
    expect(asked()).toBe(2);
    const other: AssistModels = { providers: [MODELS.providers[1]], defaults: { provider: "codex", model: "gpt-5" } };
    await act(async () => reads[1](other));
    await act(async () => reads[0](MODELS));
    await openMenu();
    expect(modelButton().textContent).toContain("Codex · GPT-5");
    // And again after that read finished.
    await act(async () => useTeams.setState({ account: useTeams.getState().account + 1 }));
    expect(asked()).toBe(3);
    await act(async () => reads[2](MODELS));
    expect(modelButton().textContent).toContain("Claude · Haiku 4.5");
  });

  it("two composers mounting together ask once", async () => {
    const { rpc } = setup();
    render(<Composer chatId="chat-b" title="Other" onSend={() => {}} />);
    await act(async () => {});
    expect(rpc.mock.calls.filter(([n]) => n === RPC.assistModels)).toHaveLength(1);
  });

  it("Enter in the box still sends the draft, not a suggestion", async () => {
    const { runs, onSend } = setup();
    await act(async () => {});
    typeDraft("original");
    await openMenu();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rephrase" })));
    await act(async () => runs[0].resolve({ text: "rephrased", modelId: null }));
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("original");
  });
});
