// The tail of a failing check's log, read by the follow-ups (no agent involved) so the agent
// told about the failure can fix it without fetching the log itself. GitHub Actions jobs are
// read with `gh run view --job <id> --log-failed`; any other check (a third-party check run,
// a commit status) only has its link.
import type { DaemonApi } from "@aura/mod-sdk";
import { message } from "./util";

/** Lines of a log's tail handed over, at most. */
export const LOG_LINES = 60;
/** Bytes (UTF-8) of a log's tail handed over, at most. */
export const LOG_BYTES = 4096;
/** Failing checks whose logs are read per notification; the rest get their links. */
export const LOGS_PER_CHECKS = 3;
const TIMEOUT_MS = 30_000;

/** A failing check: its name and link, and the tail of its log when it could be read. */
export interface CheckRef {
  name: string;
  url: string;
  log?: string | null;
  /** Why there is no log, when one was looked for. */
  note?: string | null;
}

/** `owner/repo` and job id of a GitHub Actions job link (`…/actions/runs/<run>/job/<job>`). */
export function actionsJob(url: string): { repo: string; job: string } | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/\d+\/job(?:s)?\/(\d+)(?:[/?#].*)?$/.exec(url.trim());
  return m ? { repo: m[1], job: m[2] } : null;
}

// CSI and OSC escape sequences, and other C0 controls but tab.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;
/** `gh run view --log-failed` prefixes each line with the job, the step and a timestamp. */
const PREFIX = /^[^\t]*\t[^\t]*\t/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/**
 * The last LOG_LINES lines of `raw`, at most LOG_BYTES, without colour codes, the
 * job/step/time prefixes `--log-failed` adds, or GitHub's group markers.
 */
export function logTail(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(PREFIX, "").replace(STAMP, "").replace(ANSI, "").replace(CONTROL, "").trimEnd())
    .filter((l) => l !== "##[endgroup]");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  let tail = lines.slice(-LOG_LINES);
  const size = (ls: string[]) => new TextEncoder().encode(ls.join("\n")).length;
  while (tail.length > 1 && size(tail) > LOG_BYTES) tail = tail.slice(1);
  let text = tail.join("\n");
  if (size(tail) > LOG_BYTES) {
    // One very long line: keep its end, on a character boundary.
    const bytes = new TextEncoder().encode(text);
    let start = bytes.length - LOG_BYTES;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    text = `…${new TextDecoder().decode(bytes.slice(start))}`;
  }
  return text;
}

/**
 * Fill in the logs of `checks` (in place): the first LOGS_PER_CHECKS GitHub Actions jobs are
 * read with gh; others keep their link only. A log that cannot be read says why in `note`.
 */
export async function readCheckLogs(aura: DaemonApi, checks: CheckRef[]): Promise<void> {
  let read = 0;
  for (const check of checks) {
    const job = actionsJob(check.url);
    if (!job) {
      check.log = null;
      check.note = "not a GitHub Actions job: see its link";
      continue;
    }
    if (read >= LOGS_PER_CHECKS) {
      check.log = null;
      check.note = "log not read: see its link";
      continue;
    }
    read++;
    try {
      const r = await aura.process.run("gh", ["run", "view", "--job", job.job, "--log-failed", "-R", job.repo], { timeoutMs: TIMEOUT_MS });
      const tail = r.code === 0 ? logTail(r.stdout) : "";
      if (tail) {
        check.log = tail;
        check.note = null;
      } else {
        check.log = null;
        check.note = r.code === 0 ? "the failed steps logged nothing" : `log unavailable: ${firstLine(r.stderr) || `gh exited with ${r.code}`}`;
      }
    } catch (e) {
      check.log = null;
      check.note = `log unavailable: ${firstLine(message(e))}`;
    }
  }
}

const firstLine = (s: string) => s.replace(ANSI, "").trim().split("\n")[0]?.slice(0, 200) ?? "";
