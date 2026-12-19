/**
 * Fix… (docs: target-flow-spec §4.5): follow up on finished work. While its
 * pull request is open, or it has none, the fix goes in the same session: the
 * composer gets "Fix: ". Once the PR is merged, a new session follows it on a
 * new branch from the updated base, with a brief of what was done. An
 * archived original stays archived.
 */
import type { Item, PrFact, Session, TurnResult } from "../../gen";
import { setFocus } from "../../commands/core";
import { emptyDraft, updateDraft, useComposerDrafts } from "../../state/composerDrafts";
import { cachedResult } from "../../state/results";
import { useStore } from "../../state/store";
import { auraMessage } from "../../lib/auraMessage";

/** What the new-session dialog starts with for a fix of a merged session. */
export type FixPreset = {
  follows: string;
  title: string;
  brief: string;
  /** The provider choice of the original (a kind, or `acp:<agent>`). */
  choiceKey: string;
  /** The branch the new one starts from, for the hint. */
  base: string;
};

/** The merged pull request of `s`, if it has one. */
export function mergedPr(s: Session): PrFact | null {
  if (s.work_reason?.kind === "merged") return s.work_reason.pr;
  return s.prs?.find((p) => p.state === "merged") ?? null;
}

/** The user's first message in a transcript: the task as asked. */
export function firstPrompt(items: Item[]): string | null {
  const first = items.find((it) => it.kind === "user_message" && !it.parent_id && !auraMessage(it));
  return first?.text.trim() || null;
}

/** The brief of a fix session: the original task, what came of it, its PR and the files it changed. */
export function fixBrief(s: Session, prompt: string | null, full: TurnResult | null, pr: PrFact): string {
  const outcome = full?.outcome || s.result?.outcome_line || "";
  const files = (full?.file_stats ?? []).map((f) => f.path);
  return [
    `Fix: ${s.title}`,
    "",
    prompt && `The original task:\n${prompt}`,
    outcome && `What it did:\n${outcome}`,
    `Its pull request #${pr.number} (${pr.url}) is merged.`,
    files.length > 0 && `Files it changed:\n${files.slice(0, 30).map((f) => `- ${f}`).join("\n")}${files.length > 30 ? `\n- … ${files.length - 30} more` : ""}`,
    "",
    "What is wrong now: ",
  ].filter((p) => p !== false && p !== null && p !== "").join("\n\n").replace(/\n{3,}/g, "\n\n");
}

/** Fix… on session `id`. */
export function startFix(id: string) {
  const st = useStore.getState();
  const s = st.sessions[id];
  if (!s) return;
  const pr = mergedPr(s);
  if (!pr) {
    st.select(id);
    const draft = useComposerDrafts.getState().drafts[id] ?? emptyDraft;
    // A draft the user is writing stays; an empty one starts the fix.
    if (!draft.text.trim()) updateDraft(id, () => ({ text: "Fix: ", start: 5, end: 5 }));
    setFocus("composer");
    return;
  }
  const t = st.transcripts[id];
  const items = t ? t.order.map((k) => t.items[k]).filter(Boolean) : [];
  const full = s.result ? cachedResult(id, s.result.turn_id) : null;
  st.openDialog({
    kind: "new-session",
    fix: {
      follows: id,
      title: `Fix: ${s.title}`,
      brief: fixBrief(s, firstPrompt(items), full, pr),
      choiceKey: s.provider === "acp" && s.agent ? `acp:${s.agent}` : s.provider,
      // The branch the merged pull request went into, else the worktree's base.
      base: pr.base_ref ?? s.worktree?.base_ref ?? "the default branch",
    },
  });
}
