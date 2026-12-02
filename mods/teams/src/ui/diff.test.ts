import { describe, expect, it } from "vitest";
import { MAX_DIFF_TOKENS, tokens, wordDiff } from "./diff";

const join = (parts: ReturnType<typeof wordDiff>, keep: "before" | "after") =>
  parts.filter((p) => p.op === "same" || p.op === (keep === "before" ? "del" : "ins")).map((p) => p.text).join("");

describe("wordDiff", () => {
  it("marks changed words, keeps the rest", () => {
    const parts = wordDiff("I has went to the store yesterday", "I went to the store yesterday.");
    expect(parts).toEqual([
      { op: "same", text: "I " },
      { op: "del", text: "has " },
      { op: "same", text: "went to the store yesterday" },
      { op: "ins", text: "." },
    ]);
  });

  it("both sides can be rebuilt from the parts", () => {
    const before = "Hey team, can u review the PR asap? thx";
    const after = "Hi team, could you please review the pull request when you have a moment? Thanks!";
    const parts = wordDiff(before, after);
    expect(join(parts, "before")).toBe(before);
    expect(join(parts, "after")).toBe(after);
    expect(parts.some((p) => p.op === "same" && p.text.includes("team"))).toBe(true);
  });

  it("identical, empty and wholly different texts", () => {
    expect(wordDiff("same text", "same text")).toEqual([{ op: "same", text: "same text" }]);
    expect(wordDiff("", "new")).toEqual([{ op: "ins", text: "new" }]);
    expect(wordDiff("old", "")).toEqual([{ op: "del", text: "old" }]);
    expect(wordDiff("abc", "xyz")).toEqual([{ op: "del", text: "abc" }, { op: "ins", text: "xyz" }]);
  });

  it("very long texts are compared as a whole", () => {
    const long = "word ".repeat(MAX_DIFF_TOKENS);
    expect(wordDiff(long, `${long}more`)).toEqual([{ op: "del", text: long }, { op: "ins", text: `${long}more` }]);
  });

  it("tokens keep apostrophes and accents inside words", () => {
    expect(tokens("don't café, ok")).toEqual(["don't", " ", "café", ",", " ", "ok"]);
  });
});
