import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateWhen, type CommandContext } from "../lib/commands";
import { buildBindings } from "../hooks/useKeyboard";
import {
  clearModContext,
  computerEntries,
  displayedComputer,
  displayedEntries,
  isFallback,
  modContext,
  Registry,
  resetResolutionForTests,
  setInstanceLive,
  setModContext,
  setShownComputer,
} from "./registry";

afterEach(() => {
  clearModContext("test");
  clearModContext("other");
  resetResolutionForTests();
});

it("keeps a slot's entries in order, replaces an entry registered again and removes it on unregister", () => {
  const slot = new Registry<{ name: string }>();
  const changed = vi.fn();
  const unsubscribe = slot.subscribe(changed);
  const keys = () => slot.list().map((e) => e.key);

  const offLate = slot.register("b-mod", "late", { name: "late", order: 200 });
  slot.register("b-mod", "plain", { name: "plain" });
  const offEarly = slot.register("a-mod", "early", { name: "early", order: 10 });
  slot.register("a-mod", "plain", { name: "plain" });
  // By order (100 by default), then by key.
  expect(keys()).toEqual(["local/a-mod:early", "local/a-mod:plain", "local/b-mod:plain", "local/b-mod:late"]);
  expect(slot.get("a-mod", "early")).toMatchObject({ modId: "a-mod", computer: "local", name: "early", order: 10 });
  expect(changed).toHaveBeenCalledTimes(4);

  // The same id again replaces the entry; the old unregister no longer removes it.
  const offAgain = slot.register("a-mod", "early", { name: "moved", order: 300 });
  expect(keys()).toEqual(["local/a-mod:plain", "local/b-mod:plain", "local/b-mod:late", "local/a-mod:early"]);
  offEarly();
  expect(slot.get("a-mod", "early")?.name).toBe("moved");
  expect(changed).toHaveBeenCalledTimes(5);

  offLate();
  offAgain();
  expect(keys()).toEqual(["local/a-mod:plain", "local/b-mod:plain"]);
  expect(changed).toHaveBeenCalledTimes(7);
  // Unregistering twice changes nothing.
  offLate();
  expect(changed).toHaveBeenCalledTimes(7);

  unsubscribe();
  slot.register("c-mod", "x", { name: "x" });
  expect(changed).toHaveBeenCalledTimes(7);
});

it("evaluates `when` terms on the context mods set", () => {
  const ctx = { focus: "main", hasSelection: true } as unknown as CommandContext;
  expect(evaluateWhen("mod.test.prOpen", ctx)).toBe(false);
  expect(evaluateWhen("!mod.test.prOpen", ctx)).toBe(true);

  setModContext("mod.test.prOpen", true);
  setModContext("mod.test.view", "files");
  setModContext("mod.test.count", 0);
  expect(modContext("mod.test.prOpen")).toBe(true);
  expect(evaluateWhen("mod.test.prOpen", ctx)).toBe(true);
  expect(evaluateWhen("mod.test.prOpen, focus:main", ctx)).toBe(true);
  expect(evaluateWhen("mod.test.prOpen, focus:sidebar", ctx)).toBe(false);
  expect(evaluateWhen("mod.test.view:files|commits", ctx)).toBe(true);
  expect(evaluateWhen("mod.test.view:commits", ctx)).toBe(false);
  // Numbers count as true above zero, as for CommandContext.
  expect(evaluateWhen("mod.test.count", ctx)).toBe(false);
  // Another mod's keys are its own.
  expect(evaluateWhen("mod.other.prOpen", ctx)).toBe(false);

  // false (or null) removes a key; unloading a mod clears all of its keys.
  setModContext("mod.test.prOpen", false);
  expect(evaluateWhen("mod.test.prOpen", ctx)).toBe(false);
  setModContext("mod.other.flag", true);
  clearModContext("test");
  expect(evaluateWhen("mod.test.view:files", ctx)).toBe(false);
  expect(evaluateWhen("mod.other.flag", ctx)).toBe(true);
});

it("adds mods' bindings to the keymap, and a user override still wins over them", () => {
  const extra = [
    { keys: "leader x p", command: "mod.test.openPulls" },
    { keys: "leader x r", command: "mod.test.refresh" },
  ];
  const plain = buildBindings("default", [], extra);
  expect(plain).toEqual(expect.arrayContaining(extra));
  expect(buildBindings("default", [])).not.toEqual(expect.arrayContaining([extra[0]]));

  const overridden = buildBindings("default", [
    { keys: "leader x p", command: "session.new" },
    { keys: "leader x r", command: "" },
  ], extra);
  expect(overridden.filter((b) => b.keys === "leader x p")).toEqual([{ keys: "leader x p", command: "session.new" }]);
  expect(overridden.some((b) => b.keys === "leader x r")).toBe(false);
});

describe("one instance per computer", () => {
  const twins = () => {
    const slot = new Registry<{ name: string }>();
    slot.register("teams", "chats", { name: "local teams" });
    slot.register("teams", "chats", { name: "mac teams" }, "mac");
    slot.register("github", "prs", { name: "local github" });
    setInstanceLive("local", "teams", true);
    setInstanceLive("mac", "teams", true);
    setInstanceLive("local", "github", true);
    return slot;
  };
  const names = (slot: Registry<{ name: string }>, at?: string) => displayedEntries(slot.list(), at).map((e) => e.name);

  it("keeps the same mod's entries apart per computer", () => {
    const slot = twins();
    expect(slot.list().map((e) => e.key).sort()).toEqual(["local/github:prs", "local/teams:chats", "mac/teams:chats"]);
    expect(slot.get("teams", "chats", "mac")?.name).toBe("mac teams");
    expect(slot.get("teams", "chats")?.name).toBe("local teams");
  });

  it("shows the remote's instance while it is shown, this computer's otherwise, and a mod only here on both", () => {
    const slot = twins();
    expect(names(slot, "local").sort()).toEqual(["local github", "local teams"]);
    expect(names(slot, "mac").sort()).toEqual(["local github", "mac teams"]);
    // A computer that offers nothing: this computer's, as fallbacks.
    expect(names(slot, "pc").sort()).toEqual(["local github", "local teams"]);
    expect(isFallback("local", "github", "mac")).toBe(true);
    expect(isFallback("local", "teams", "pc")).toBe(true);
    expect(isFallback("local", "teams", "local")).toBe(false);
    expect(isFallback("mac", "teams", "mac")).toBe(false);
  });

  it("falls back to this computer's once the remote's instance unloads", () => {
    const slot = twins();
    setShownComputer("mac");
    expect(displayedComputer("teams")).toBe("mac");
    setInstanceLive("mac", "teams", false);
    expect(displayedComputer("teams")).toBe("local");
    expect(names(slot)).toContain("local teams");
  });

  it("gives session-bound slots only the session's computer's instances", () => {
    const slot = twins();
    // A remote's session never gets this computer's inspector section, chips or decorations.
    expect(computerEntries(slot.list(), "mac").map((e) => e.name)).toEqual(["mac teams"]);
    expect(computerEntries(slot.list(), "pc")).toEqual([]);
    expect(computerEntries(slot.list(), "local").map((e) => e.name).sort()).toEqual(["local github", "local teams"]);
  });

  it("reads `when` context from the displayed instance", () => {
    twins();
    setModContext("mod.teams.signedIn", true, "local");
    setModContext("mod.teams.remote", true, "mac");
    const ctx = {} as CommandContext;
    expect(evaluateWhen("mod.teams.signedIn, !mod.teams.remote", ctx)).toBe(true);
    setShownComputer("mac");
    expect(modContext("mod.teams.signedIn")).toBeUndefined();
    expect(evaluateWhen("mod.teams.remote", ctx)).toBe(true);
    clearModContext("teams", "mac");
    expect(evaluateWhen("mod.teams.remote", ctx)).toBe(false);
    setShownComputer("local");
    expect(evaluateWhen("mod.teams.signedIn", ctx)).toBe(true);
  });
});
