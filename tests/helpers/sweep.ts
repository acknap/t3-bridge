import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, tempDir } from "./cli.ts";

/**
 * Every node:fs function that changes the file system and that t3-bridge's source may call (directly, or
 * through another node:fs function such as writeFileSync, which opens and writes). The interruption sweep
 * kills the process after each call of any of them; tests/interruption-sweep.test.ts checks that src/ imports
 * no other function that changes the file system.
 */
export const CHANGING_FS = [
  "appendFileSync",
  "chmodSync",
  "copyFileSync",
  "cpSync",
  "ftruncateSync",
  "linkSync",
  "mkdirSync",
  "mkdtempSync",
  "openSync",
  "renameSync",
  "rmdirSync",
  "rmSync",
  "symlinkSync",
  "truncateSync",
  "unlinkSync",
  "writeFileSync",
  "writeSync",
];

const interruptPath = join(repoRoot, "tests", "helpers", "interrupt.mjs");

export interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string>, spec: Record<string, unknown>): CliResult {
  const result = spawnSync(process.execPath, [interruptPath, ...args], {
    env: { ...env, T3B_INTERRUPT: JSON.stringify(spec) },
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr };
}

/** Writes to standard output and error are not changes of the file system. */
const isOutput = ([fn, path]: [string, string]) => fn === "writeSync" && (path === "fd:1" || path === "fd:2");

/**
 * The calls that change the file system when `args` runs uninterrupted (in order, as [function, path]), and
 * their kill points: the 1-based number of each such call among all calls of CHANGING_FS. Output writes are
 * not kill points.
 */
export function changingCalls(args: string[], env: Record<string, string>): { calls: [string, string][]; points: number[]; result: CliResult } {
  const dir = tempDir("t3b-trace-");
  const trace = join(dir, "trace");
  const result = run(args, env, { fns: CHANGING_FS, trace });
  let lines: string[] = [];
  try {
    lines = readFileSync(trace, "utf8").split("\n").filter((line) => line !== "");
  } catch {
    // no call at all
  }
  rmSync(dir, { recursive: true });
  const all = lines.map((line) => JSON.parse(line) as [string, string]);
  const calls: [string, string][] = [];
  const points: number[] = [];
  all.forEach((call, index) => {
    if (isOutput(call)) return;
    calls.push(call);
    points.push(index + 1);
  });
  return { calls, points, result };
}

/** Runs t3-bridge and kills it (SIGKILL) right after the `nth` call of CHANGING_FS; asserts that it was killed there. */
export function killAt(args: string[], env: Record<string, string>, nth: number, where = ""): void {
  const result = run(args, env, { fns: CHANGING_FS, nth, signal: "SIGKILL" });
  assert.equal(result.signal, "SIGKILL", `t3-bridge ${args.join(" ")} was killed at call ${nth} ${where}: ${result.stdout}${result.stderr}`);
}

/** Runs t3-bridge and kills it (SIGKILL) right after the `nth` call of `fn` on a path that includes `match`. */
export function killAtCall(args: string[], env: Record<string, string>, fn: string, match: string, nth = 1): void {
  const result = run(args, env, { fns: [fn], match, nth, signal: "SIGKILL" });
  assert.equal(result.signal, "SIGKILL", `t3-bridge ${args.join(" ")} was killed after ${fn} ${match} #${nth}: ${result.stdout}${result.stderr}`);
}
