/**
 * What a Result card says (docs: target-flow-spec §4.3, addendum §2): its
 * evidence lines, each marked when it is a gap, built from the row's
 * `ResultSummary` at once and from the full `TurnResult` once it is in. Pure,
 * so the card in the transcript, the Inspector and the Desk say the same.
 */
import type { CriticResult, Evidence, FileStat, PrFact, ResultSummary, TestRun, TurnResult } from "../../gen";
import { middleTruncate, prStaleText } from "../../state/work";

/** A test command as the card shows it: a long compound line is cut in the middle. */
const cmd = (c: string) => middleTruncate(c.replace(/\s+/g, " ").trim(), 48);

export type ResultLine = {
  key: "files" | "since" | "tests" | "git" | "pr";
  label: string;
  text: string;
  /** The line shows something missing or risky: it gets the gap mark. */
  gap?: boolean;
};

/** Top files by churn shown on the Files line; the rest are in the diff. */
export const TOP_FILES = 5;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "rateLimit.ts +96 −0 · server.ts +4 −2 …": the files that changed most, by name. */
export function topFiles(stats: FileStat[], max = TOP_FILES): { text: string; more: number } {
  const top = [...stats].sort((a, b) => b.added + b.deleted - (a.added + a.deleted) || a.path.localeCompare(b.path)).slice(0, max);
  return { text: top.map((f) => `${f.path.split("/").pop()} +${f.added} −${f.deleted}`).join(" · "), more: Math.max(0, stats.length - max) };
}

/** "pnpm test ✓", "cargo test ✗ (exit 101)". */
export function testRunText(t: TestRun): string {
  return t.exit_code === 0 ? `${cmd(t.command)} ✓` : `${cmd(t.command)} ✗${t.exit_code === null ? "" : ` (exit ${t.exit_code})`}`;
}

/** An evidence line in words (addendum §2.2). */
export function evidenceText(e: Evidence): string {
  switch (e.kind) {
    case "failed_then_passed":
      return `✓ ${cmd(e.command)} failed before, passes now`;
    case "passes":
      return `✓ ${cmd(e.command)} passes`;
    case "fails":
      return `✗ ${cmd(e.command)} fails${e.exit_code === null ? "" : ` (exit ${e.exit_code})`}`;
    case "unknown":
      // No exit code: never a pass.
      return `? ${cmd(e.command)} — outcome unknown`;
  }
}

/** "#318 · CI 5/5 ✓ · approved". */
export function prText(pr: PrFact, now = Date.now()): string {
  const checks = pr.checks === "none" ? "" : ` · CI ${pr.checks_passed}/${pr.checks_total} ${pr.checks === "passing" ? "✓" : pr.checks === "failing" ? "✗" : "…"}`;
  const review = pr.review === "approved" ? " · approved" : pr.review === "changes_requested" ? " · changes requested" : pr.review === "required" ? " · review required" : "";
  const state = pr.state === "merged" ? " · merged" : pr.state === "closed" ? " · closed" : pr.state === "draft" ? " · draft" : "";
  return `#${pr.number}${state}${checks}${review}${prStaleText(pr, now)}`;
}

/** The critic in a line: "2 met · 1 unclear · 1 finding", or why it has none. */
export function criticText(c: CriticResult, verdicts: { met: number; unmet: number; unclear: number }): string | null {
  switch (c.status) {
    case "off":
      return null;
    case "running":
      return "Reviewing…";
    case "failed":
      return `Critic failed: ${c.error ?? "unknown error"}`;
    case "done":
      return [
        verdicts.met && `${verdicts.met} met`,
        verdicts.unmet && `${verdicts.unmet} unmet`,
        verdicts.unclear && `${verdicts.unclear} unclear`,
        plural(c.findings.length, "finding"),
      ].filter(Boolean).join(" · ");
  }
}

/**
 * The card's evidence lines. Files, Since your last review, Git and PR are
 * left out without data (and without a folder, the first three); Tests is
 * always there. `loading`: the full result is on its way.
 */
export function resultLines(summary: ResultSummary, full: TurnResult | null, opts: { folderless: boolean; loading: boolean }): ResultLine[] {
  const out: ResultLine[] = [];
  if (!opts.folderless && summary.files > 0) {
    const head = summary.files_truncated ? `${summary.files}+ files changed` : `${summary.files} changed`;
    const top = full ? topFiles(full.file_stats) : null;
    const tail = top ? `   ${top.text}${top.more ? " …" : ""}` : opts.loading ? "   Counting changes…" : "";
    out.push({ key: "files", label: "Files", text: `${head} +${summary.added} −${summary.deleted}${tail}` });
  }
  if (!opts.folderless && full?.since_review) {
    const d = full.since_review;
    out.push({ key: "since", label: "Since your last review", text: `${plural(d.files, "file")} +${d.added} −${d.deleted}` });
  }
  const evidence = full?.proof?.evidence;
  if (evidence?.length) {
    out.push({ key: "tests", label: "Tests", text: evidence.map(evidenceText).join(" · "), gap: evidence.some((e) => e.kind === "fails" || e.kind === "unknown") });
  } else if (full?.tests.length) {
    out.push({ key: "tests", label: "Tests", text: full.tests.map(testRunText).join(" · "), gap: full.tests.some((t) => t.exit_code !== 0) });
  } else if (summary.tests_run > 0) {
    const unknown = summary.tests_unknown ?? 0;
    const text = summary.tests_failed
      ? `${plural(summary.tests_run, "run")} · ${summary.tests_failed} failed`
      : unknown
        ? `${plural(summary.tests_run, "run")} · ${unknown} unknown`
        : `${plural(summary.tests_run, "run")} ✓`;
    out.push({ key: "tests", label: "Tests", text, gap: summary.tests_failed > 0 || unknown > 0 });
  } else {
    out.push({ key: "tests", label: "Tests", text: "— none ran", gap: true });
  }
  if (!opts.folderless && full && (full.branch || full.commits > 0)) {
    const parts = [full.branch && `⎇ ${full.branch}`, full.commits > 0 && plural(full.commits, "commit"), full.commits > 0 && (full.pushed ? "pushed" : "not pushed")].filter(Boolean);
    out.push({ key: "git", label: "Git", text: parts.join(" · ") });
  }
  const pr = full?.prs[0] ?? summary.pr;
  if (pr) out.push({ key: "pr", label: "PR", text: prText(pr), gap: pr.checks === "failing" || pr.review === "changes_requested" });
  return out;
}

/** The test run "Show output" opens: the first failing one, else the last. */
export function outputItem(full: TurnResult | null): string | null {
  const ev = full?.proof?.evidence;
  if (ev?.length) return (ev.find((e) => e.kind === "fails") ?? ev.find((e) => e.kind === "unknown") ?? ev[ev.length - 1]).item_id;
  const tests = full?.tests ?? [];
  return tests.length ? (tests.find((t) => t.exit_code !== 0) ?? tests[tests.length - 1]).item_id : null;
}
