/// <reference types="node" />
// Tests that run a real program (python3, pwsh, Windows PowerShell) skip where it is missing, and
// say so. Where CI must run them, TEAMS_TESTS_REQUIRE (comma-separated names) turns the skip into
// a failure.
import { spawnSync } from "node:child_process";

export function haveProgram(name: string, args: string[]): boolean {
  const ok = spawnSync(name, args, { stdio: "ignore" }).status === 0;
  if (ok) return true;
  const required = (process.env.TEAMS_TESTS_REQUIRE ?? "").split(",").map((s) => s.trim());
  if (required.includes(name)) throw new Error(`${name} is not installed, but TEAMS_TESTS_REQUIRE asks for its tests to run`);
  console.warn(`[teams tests] skipping the tests that run the real ${name}: it is not installed here.`);
  return false;
}
