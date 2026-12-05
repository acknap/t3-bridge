import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = join(ROOT, "dist", "cli.js");

export function tempDir(prefix = "t3b-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A fresh HOME and T3_BRIDGE_HOME for one test. */
export function sandbox(): { home: string; bridgeHome: string; env: NodeJS.ProcessEnv } {
  const home = tempDir("t3b-home-");
  const bridgeHome = join(home, ".t3-bridge");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, T3_BRIDGE_HOME: bridgeHome };
  delete env.CODEX_HOME;
  delete env.T3_BRIDGE_TIMEOUT_MS;
  return { home, bridgeHome, env };
}

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function cli(args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string }): CliResult {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env: options.env,
    cwd: options.cwd ?? ROOT,
    input: options.input ?? "",
    encoding: "utf8",
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

export function cliAsync(args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string }): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: options.env, cwd: options.cwd ?? ROOT });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.stdin.end();
    child.on("close", (code) => resolvePromise({ status: code ?? -1, stdout, stderr }));
  });
}

/** Recursive listing of every directory and file (with a content hash) below `dir`. */
export function snapshot(dir: string, skip: string[] = []): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(dir)) return result;
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const rel = relative(dir, full);
      if (skip.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        result[`${rel}/`] = "dir";
        walk(full);
      } else {
        result[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir);
  return result;
}

export interface PluginSpec {
  id: string;
  activation?: "always" | "auto" | "manual";
  skills?: string[];
  entrySkill?: string;
  commands?: Record<string, { script: string; description?: string; file?: string }>;
  hooks?: Record<string, string>;
  schedule?: { cron: string; script: string }[];
  extra?: Record<string, unknown>;
}

/** Write a plugin folder. Scripts are Node ESM bodies saved as bin/<name>.mjs. */
export function writePlugin(parent: string, spec: PluginSpec): string {
  const dir = join(parent, spec.id);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const manifest: Record<string, unknown> = {
    apiVersion: 1,
    id: spec.id,
    version: "1.0.0",
    description: `Test plugin ${spec.id}`,
  };
  if (spec.skills?.length) {
    manifest.skills = "skills";
    for (const skill of spec.skills) {
      mkdirSync(join(dir, "skills", skill), { recursive: true });
      writeFileSync(
        join(dir, "skills", skill, "SKILL.md"),
        `---\nname: ${skill}\ndescription: Use when testing ${skill}.\n---\n\n# ${skill}\n\nMarker rule: reply with MARKER-${skill}.\n`,
      );
    }
  }
  if (spec.activation) manifest.activation = spec.activation;
  if (spec.entrySkill) manifest.entrySkill = spec.entrySkill;
  if (spec.commands) {
    const commands: Record<string, unknown> = {};
    for (const [name, command] of Object.entries(spec.commands)) {
      const file = command.file ?? `bin/${name.replace(/[^a-z0-9]/g, "-")}.mjs`;
      writeFileSync(join(dir, file), command.script);
      chmodSync(join(dir, file), 0o755);
      commands[name] = { run: file, description: command.description ?? `Command ${name}` };
    }
    manifest.commands = commands;
  }
  const hooks: Record<string, unknown> = {};
  for (const [name, script] of Object.entries(spec.hooks ?? {})) {
    const file = `bin/hook-${name.replace(/[^a-z0-9]/g, "-")}.mjs`;
    writeFileSync(join(dir, file), script);
    hooks[name] = file;
  }
  if (spec.schedule) {
    hooks.schedule = spec.schedule.map((entry, index) => {
      const file = `bin/schedule-${index}.mjs`;
      writeFileSync(join(dir, file), entry.script);
      return { cron: entry.cron, run: file };
    });
  }
  if (Object.keys(hooks).length > 0) manifest.hooks = hooks;
  Object.assign(manifest, spec.extra ?? {});
  writeFileSync(join(dir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

/** Script body: read the request, append it as one JSON line to `file`, answer ok. */
export const recordRequest = (file: string, output?: unknown) => `
import { appendFileSync } from "node:fs";
let raw = ""; for await (const c of process.stdin) raw += c;
appendFileSync(${JSON.stringify(file)}, raw.trim() + "\\n");
console.log(JSON.stringify({ ok: true${output === undefined ? "" : `, output: ${JSON.stringify(output)}`} }));
`;

export const readLines = (file: string): unknown[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

export function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

export function gitRepo(): string {
  const dir = tempDir("t3b-repo-");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  return dir;
}
