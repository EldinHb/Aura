// Enough of a POSIX shell's syntax to tell which programs a command line runs: words, quotes,
// escapes, comments, here-documents, `$(…)` and backquote substitutions, and the separators
// between simple commands (`;`, `&`, `&&`, `||`, `|`, newlines, subshell parentheses). It does
// not expand anything. Whatever it cannot read for certain (an unterminated quote, substitution
// or here-document) is refused with a ShellSyntax error, so a caller can decide nothing.

/** The simple commands of a command line, as words. */
export interface Commands {
  /** The commands it runs, in order, whose output is the command line's output. */
  run: string[][];
  /**
   * The operator after each of `run` (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, a newline), or null
   * at the end of the line.
   */
  after: Array<string | null>;
  /** Commands inside substitutions (`$(…)`, backquotes): their output may end up anywhere. */
  nested: string[][];
  /** Something runs in the background (`&`): its output may come at any time. */
  background: boolean;
}

/** An operator after which a command's output is the line's, and nothing else comes from it. */
export const ends = (op: string | null) => op === null || op === ";" || op === "\n" || op === ")";

const empty = (): Commands => ({ run: [], after: [], nested: [], background: false });

export class ShellSyntax extends Error {}

/** How deep `bash -c '…'` payloads and substitutions may nest. */
const MAX_DEPTH = 8;
/** A command line longer than this is not read. */
export const MAX_COMMAND = 20_000;

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Programs that run the rest of their words as a command. */
const WRAPPERS = new Set(["env", "command", "exec", "time", "nohup", "nice"]);

export const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

/** The simple commands `src` runs, `bash -c` payloads included; throws ShellSyntax when unsure. */
export function commandsOf(src: string): Commands {
  if (src.length > MAX_COMMAND) throw new ShellSyntax("too long");
  const out = empty();
  collect(new Lexer(src, 0).parse(), out, 0);
  return out;
}

/**
 * Add `parsed` to `out`, unwrapping wrappers and reading shells' `-c` payloads as commands.
 * With `nested`, every command goes to `out.nested` (it runs inside a substitution).
 */
function collect(parsed: Commands, out: Commands, depth: number, nested = false) {
  if (depth > MAX_DEPTH) throw new ShellSyntax("nested too deep");
  out.background ||= parsed.background;
  const all = [
    ...parsed.run.map((w, i) => ({ words: w, after: parsed.after[i] ?? null, inner: nested })),
    ...parsed.nested.map((w) => ({ words: w, after: null, inner: true })),
  ];
  for (const { words, after, inner } of all) {
    const cmd = unwrap(words);
    const payload = SHELLS.has(basename(cmd[0] ?? "")) ? shellPayload(cmd) : null;
    if (payload === null) {
      if (inner) out.nested.push(cmd);
      else {
        out.run.push(cmd);
        out.after.push(after);
      }
      continue;
    }
    const start = out.run.length;
    collect(new Lexer(payload, depth + 1).parse(), out, depth + 1, inner);
    // The shell's last command is followed by what follows the shell (`bash -c '…' | tee`).
    if (!inner && out.run.length > start && !ends(after)) out.after[out.after.length - 1] = after;
  }
}

/** `words` without leading variable assignments and wrappers (`env A=1 command gh …` → `gh …`). */
export function unwrap(words: string[]): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    if (i < words.length && WRAPPERS.has(basename(words[i]))) {
      i++;
      // A wrapper's own options (`env -i`, `nice -n 5` reads 5 as the program: fine, it is not gh).
      while (i < words.length && words[i].startsWith("-")) i++;
      continue;
    }
    return words.slice(i);
  }
}

/** The command string of `bash -c '…'` (also `-lc`, `-ec`…); null when it runs no -c payload. */
function shellPayload(words: string[]): string | null {
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith("-") || w === "-" || w === "--") return null;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) {
      if (i + 1 >= words.length) throw new ShellSyntax("-c without a command");
      return words[i + 1];
    }
  }
  return null;
}

class Lexer {
  private i = 0;
  private word: string | null = null;
  private words: string[] = [];
  private heredocs: Array<{ delim: string; tabs: boolean }> = [];
  /** The next word is a redirection's target (a file, a descriptor), not an argument. */
  private target = false;
  /** Subshell parentheses open in this scan: a `)` closes one of them before a substitution. */
  private parens = 0;
  private readonly out: Commands = empty();

  constructor(
    private readonly s: string,
    private readonly depth: number,
  ) {
    if (depth > MAX_DEPTH) throw new ShellSyntax("nested too deep");
  }

  /** The whole string. */
  parse(): Commands {
    this.scan(null);
    return this.out;
  }

  private add(text: string) {
    this.word = (this.word ?? "") + text;
  }

  private endWord() {
    if (this.word !== null) {
      if (!this.target) this.words.push(this.word);
      this.target = false;
    }
    this.word = null;
  }

  /** End the simple command being read, which `op` follows (null: the end of the line). */
  private endCommand(op: string | null = null) {
    this.endWord();
    this.target = false;
    if (this.words.length) {
      this.out.run.push(this.words);
      this.out.after.push(op);
    }
    this.words = [];
  }

  /** Read until the end, or until `close` (a substitution's `)`); returns the index after it. */
  private scan(close: ")" | null): number {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === close && this.parens === 0) {
        this.endCommand(")");
        return ++this.i;
      }
      if (c === " " || c === "\t" || c === "\r") {
        this.endWord();
        this.i++;
      } else if (c === "\n") {
        this.endCommand("\n");
        this.i++;
        this.skipHeredocs();
      } else if (c === "#" && this.word === null) {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        if (end < 0) throw new ShellSyntax("unterminated '");
        this.add(s.slice(this.i + 1, end));
        this.i = end + 1;
      } else if (c === '"') {
        this.doubleQuoted();
      } else if (c === "\\") {
        if (s[this.i + 1] !== "\n") this.add(s[this.i + 1] ?? "");
        this.i += 2;
      } else if (c === "$" && s[this.i + 1] === "(") {
        this.add(this.substitution(this.i + 2));
      } else if (c === "`") {
        this.add(this.backquoted());
      } else if (c === "<" || c === ">") {
        this.redirection();
      } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
        if (c === "(") this.parens++;
        else if (c === ")") this.parens = Math.max(0, this.parens - 1);
        // `&&`, `||` and `;;` are one operator; `&` alone runs the command in the background.
        const op = (c === "&" || c === "|" || c === ";") && s[this.i + 1] === c ? c + c : c;
        if (op === "&") this.out.background = true;
        this.endCommand(op);
        this.i += op.length;
      } else {
        this.add(c);
        this.i++;
      }
    }
    if (close) throw new ShellSyntax("unterminated $(");
    if (this.heredocs.length) throw new ShellSyntax("unterminated here-document");
    this.endCommand();
    return this.i;
  }

  /** `"…"`: its text is one word's; substitutions inside it still run. */
  private doubleQuoted() {
    const s = this.s;
    let text = "";
    this.i++;
    while (this.i < s.length && s[this.i] !== '"') {
      const c = s[this.i];
      if (c === "\\") {
        text += s[this.i + 1] ?? "";
        this.i += 2;
      } else if (c === "$" && s[this.i + 1] === "(") {
        text += this.substitution(this.i + 2);
      } else if (c === "`") {
        text += this.backquoted();
      } else {
        text += c;
        this.i++;
      }
    }
    if (this.i >= s.length) throw new ShellSyntax('unterminated "');
    this.i++;
    this.add(text);
  }

  /** `$(…)` from `start` (after `$(`): its commands are nested ones; returns its source text. */
  private substitution(start: number): string {
    const inner = new Lexer(this.s, this.depth + 1);
    inner.i = start;
    const end = inner.scan(")");
    this.nest(inner.out);
    this.i = end;
    return this.s.slice(start - 2, end);
  }

  /** `` `…` ``: its commands are nested ones; returns its source text. */
  private backquoted(): string {
    const s = this.s;
    let j = this.i + 1;
    let body = "";
    while (j < s.length && s[j] !== "`") {
      if (s[j] === "\\" && j + 1 < s.length) {
        body += s[j + 1];
        j += 2;
      } else body += s[j++];
    }
    if (j >= s.length) throw new ShellSyntax("unterminated `");
    this.nest(new Lexer(body, this.depth + 1).parse());
    const text = s.slice(this.i, j + 1);
    this.i = j + 1;
    return text;
  }

  private nest(cmds: Commands) {
    this.out.nested.push(...cmds.run, ...cmds.nested);
    this.out.background ||= cmds.background;
  }

  /** `<`, `>`, `>>`, `>&`, `2>&1`, `<<<`, and `<<` / `<<-` here-documents (read after the line). */
  private redirection() {
    const s = this.s;
    // A file descriptor number before it (`2>`) is part of the redirection, not a word.
    if (this.word !== null && /^\d+$/.test(this.word)) this.word = null;
    this.endWord();
    if (s.startsWith("<<<", this.i)) {
      this.i += 3;
      this.target = true;
      return;
    }
    if (s.startsWith("<<", this.i)) {
      this.i += 2;
      const tabs = s[this.i] === "-";
      if (tabs) this.i++;
      while (s[this.i] === " " || s[this.i] === "\t") this.i++;
      const m = /^(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(s.slice(this.i));
      if (!m) throw new ShellSyntax("here-document without a delimiter");
      this.heredocs.push({ delim: m[1] ?? m[2] ?? m[3], tabs });
      this.i += m[0].length;
      return;
    }
    this.i++;
    if (s[this.i] === ">" || s[this.i] === "&" || s[this.i] === "|") this.i++;
    this.target = true;
  }

  /** Skip the bodies of the here-documents of the line just ended. */
  private skipHeredocs() {
    const s = this.s;
    for (const { delim, tabs } of this.heredocs) {
      for (;;) {
        if (this.i >= s.length) throw new ShellSyntax("unterminated here-document");
        const nl = s.indexOf("\n", this.i);
        const end = nl < 0 ? s.length : nl;
        const line = s.slice(this.i, end);
        this.i = nl < 0 ? s.length : nl + 1;
        if ((tabs ? line.replace(/^\t+/, "") : line) === delim) break;
      }
    }
    this.heredocs = [];
  }
}

/** gh's options that come before its command and take a value. */
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);

/** Whether `words` (unwrapped) run gh, and whether that is `gh … pr create`. */
export function ghCommand(words: string[]): "create" | "other" | null {
  if (basename(words[0] ?? "") !== "gh") return null;
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += GH_VALUE_FLAGS.has(words[i]) ? 2 : 1;
  return words[i] === "pr" && words[i + 1] === "create" ? "create" : "other";
}
