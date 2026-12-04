import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, lstatSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const cliPath = join(repoRoot, "dist", "cli.js");
export const fixtures = join(repoRoot, "tests", "fixtures");

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Environment without any variable that could point t3-bridge at real user state. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("T3_BRIDGE_") || key === "CODEX_HOME" || key === "HOME") continue;
    if (key.startsWith("NODE_TEST") || key === "NODE_OPTIONS") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export function runCli(args: string[], options: { env?: Record<string, string>; cwd?: string } = {}): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    env: options.env ?? cleanEnv(),
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export function tempDir(prefix = "t3b-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Recursive listing of every path under root with a checksum of each file and link. */
export function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(root, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) out.set(rel, `link:${readlinkSync(full)}`);
      else if (st.isDirectory()) {
        out.set(rel, "dir");
        walk(full);
      } else out.set(rel, `file:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out;
}

export function snapshotObject(root: string): Record<string, string> {
  return Object.fromEntries(snapshot(root));
}
