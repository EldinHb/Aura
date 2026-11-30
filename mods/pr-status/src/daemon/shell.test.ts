import { describe, expect, it } from "vitest";
import { commandsOf, ghCommand, MAX_COMMAND, ShellSyntax } from "./shell";

const run = (src: string) => commandsOf(src).run;

describe("the simple commands of a command line", () => {
  it("splits on separators, and keeps quoted text in its word", () => {
    expect(run("a 1 && b 'x; y' || c \"z | w\"; d | e & f\ng")).toEqual([["a", "1"], ["b", "x; y"], ["c", "z | w"], ["d"], ["e"], ["f"], ["g"]]);
    expect(run("(cd x && gh pr create) 2>&1 >/tmp/o")).toEqual([["cd", "x"], ["gh", "pr", "create"]]);
    expect(run("a\\ b \\\n c")).toEqual([["a b", "c"]]);
  });

  it("skips comments and here-document bodies", () => {
    expect(run("git push # then gh pr create\n# gh pr create\necho done")).toEqual([["git", "push"], ["echo", "done"]]);
    expect(run("gh pr create --body-file - <<'EOF'\ngh pr view 1; # x\nEOF\necho ok")).toEqual([["gh", "pr", "create", "--body-file", "-"], ["echo", "ok"]]);
    expect(run("cat <<-END\n\tgh pr view\n\tEND\n")).toEqual([["cat"]]);
  });

  it("reads shells' -c payloads as commands, and substitutions as nested ones", () => {
    expect(commandsOf(`/bin/zsh -lc 'gh pr create --fill && echo "$(gh pr view)"'`)).toMatchObject({
      run: [["gh", "pr", "create", "--fill"], ["echo", "$(gh pr view)"]],
      nested: [["gh", "pr", "view"]],
    });
    expect(commandsOf("x $(bash -c 'gh pr view') `gh api user`").nested).toEqual([["gh", "pr", "view"], ["gh", "api", "user"]]);
    expect(commandsOf('gh pr create --body "$(cat <<\'EOF\'\nIt\'s (done)\nEOF\n)"').run).toEqual([["gh", "pr", "create", "--body", expect.stringContaining("It's (done)")]]);
    expect(commandsOf("echo $( (gh pr view) ) next").nested).toEqual([["gh", "pr", "view"]]);
    expect(run("env GH_TOKEN=x A=1 command gh pr create")).toEqual([["gh", "pr", "create"]]);
  });

  it("says what follows each command, and whether anything runs in the background", () => {
    expect(commandsOf("a && b || c | d; e\nf").after).toEqual(["&&", "||", "|", ";", "\n", null]);
    expect(commandsOf("a 2>&1 >/dev/null; (b)").after).toEqual([";", ")"]);
    expect(commandsOf("a && b").background).toBe(false);
    expect(commandsOf("a & b").background).toBe(true);
    expect(commandsOf("echo $(a &)").background).toBe(true);
    // A shell's last command is followed by what follows the shell.
    expect(commandsOf("bash -c 'a; b' | tee x").after).toEqual([";", "|", null]);
    expect(commandsOf("bash -c 'a; b'; c").after).toEqual([";", null, null]);
  });

  it("refuses what it cannot read for certain", () => {
    for (const src of ["echo 'open", 'echo "open', "echo $(open", "echo `open", "cat <<EOF\nno end", "bash -c", "x".repeat(MAX_COMMAND + 1)]) {
      expect(() => commandsOf(src), src).toThrow(ShellSyntax);
    }
  });
});

describe("gh commands", () => {
  it("finds pr create after gh's own flags, by any path", () => {
    expect(ghCommand(["gh", "pr", "create", "--fill"])).toBe("create");
    expect(ghCommand(["gh", "--repo", "acme/api", "pr", "create"])).toBe("create");
    expect(ghCommand(["gh", "-R", "acme/api", "pr", "create"])).toBe("create");
    expect(ghCommand(["gh", "--repo=acme/api", "pr", "create"])).toBe("create");
    expect(ghCommand(["/opt/homebrew/bin/gh", "pr", "create"])).toBe("create");
    expect(ghCommand(["gh", "pr", "view", "42"])).toBe("other");
    expect(ghCommand(["gh", "-R", "pr", "create"])).toBe("other");
    expect(ghCommand(["ghx", "pr", "create"])).toBeNull();
    expect(ghCommand(["echo", "gh", "pr", "create"])).toBeNull();
  });
});
