// A word-level diff of a draft and its rewrite, for the assist preview: words and the spaces
// between them are tokens; the longest common subsequence keeps what stayed, the rest is a
// deletion (from the draft) or an insertion (in the rewrite). Large texts are compared as a
// whole, so the work stays small.

export type DiffPart = { op: "same" | "del" | "ins"; text: string };

/** Above this many tokens on either side the diff is "all of it replaced". */
export const MAX_DIFF_TOKENS = 1500;

/** Words, runs of whitespace, and punctuation each as their own token. */
export function tokens(text: string): string[] {
  return text.match(/\s+|[\p{L}\p{N}_'’-]+|[^\s\p{L}\p{N}_'’-]/gu) ?? [];
}

function push(out: DiffPart[], op: DiffPart["op"], text: string) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.op === op) last.text += text;
  else out.push({ op, text });
}

export function wordDiff(before: string, after: string): DiffPart[] {
  const a = tokens(before);
  const b = tokens(after);
  const out: DiffPart[] = [];
  if (a.length > MAX_DIFF_TOKENS || b.length > MAX_DIFF_TOKENS) {
    push(out, "del", before);
    push(out, "ins", after);
    return out;
  }
  // Common prefix and suffix first: rewrites usually keep both ends.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  push(out, "same", a.slice(0, start).join(""));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  // LCS table over the middle (at most MAX_DIFF_TOKENS² cells).
  const n = midA.length;
  const m = midB.length;
  const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) {
      push(out, "same", midA[i]);
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      push(out, "del", midA[i++]);
    } else {
      push(out, "ins", midB[j++]);
    }
  }
  while (i < n) push(out, "del", midA[i++]);
  while (j < m) push(out, "ins", midB[j++]);
  push(out, "same", a.slice(endA).join(""));
  return out;
}
