// The mods' stylesheets are injected into one page, unscoped: every rule in ui.css must be
// scoped by a teams- class, or it would style Aura or another mod.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("../ui.css", import.meta.url)), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("ui.css", () => {
  it("styles nothing that is not under a teams- class", () => {
    const loose: string[] = [];
    for (const [, selectors] of css.matchAll(/(?:^|[{}])\s*([^{}@]+)\{/g)) {
      for (const sel of selectors.split(",").map((s) => s.trim())) {
        if (!sel || /^(from|to|\d+%)/.test(sel)) continue;
        if (!/\.teams-[\w-]+/.test(sel)) loose.push(sel);
      }
    }
    expect(loose).toEqual([]);
  });
});
