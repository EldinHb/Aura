// Which computer this instance of the UI half belongs to (`ctx.computer`, docs/design/remote-mods.md
// §7). `remote`: Teams runs on a paired computer the window shows; it signs in there, not here.
// `fallback`: this computer's Teams, shown while the window shows a paired computer without it;
// sending then needs an explicit choice.
import { useSyncExternalStore } from "react";
import type { UiApi } from "@aura/mod-sdk/ui";
import { getCtx } from "./ctx";

export type Computer = UiApi["computer"];

/** An Aura without `ctx.computer`: this computer, shown as itself. */
const HERE: Computer = { id: "local", name: "This computer", remote: false, fallback: false };

let last: Computer = HERE;
let lastKey = "";

/** The computer now, the same object while nothing about it changed. */
export function computerNow(): Computer {
  const c = getCtx()?.computer ?? HERE;
  const key = `${c.id}\u0000${c.name}\u0000${c.remote}\u0000${c.fallback}`;
  if (key !== lastKey) {
    lastKey = key;
    last = { id: c.id, name: c.name, remote: c.remote, fallback: c.fallback };
  }
  return last;
}

function subscribe(fn: () => void): () => void {
  const ctx = getCtx();
  return ctx?.onComputerChange ? ctx.onComputerChange(() => fn()) : () => {};
}

/** A computer's name inside a sentence: Aura names this one "This Mac" / "This computer". */
export function inSentence(name: string): string {
  return /^This /.test(name) ? `this ${name.slice(5)}` : name;
}

export function useComputer(): Computer {
  return useSyncExternalStore(subscribe, computerNow, computerNow);
}
