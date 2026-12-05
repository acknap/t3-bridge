import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CLI = join(ROOT, "src", "cli.ts");

export interface TestEnv {
  dir: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

/** A fresh temporary HOME with t3-bridge's home inside it. */
export function makeEnv(extra: NodeJS.ProcessEnv = {}): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "t3-bridge-test-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    T3_BRIDGE_HOME: join(home, ".t3-bridge"),
    ...extra,
  };
  delete env.CODEX_HOME;
  return { dir, home, env };
}

export function cli(args: string[], env: NodeJS.ProcessEnv, cwd = ROOT) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env, cwd, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** path -> sha256 (files) or "dir", for every entry under root. */
export function snapshot(root: string, skip: (path: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const key = relative(root, path);
      if (skip(key)) continue;
      if (statSync(path).isDirectory()) {
        out[key] = "dir";
        walk(path);
      } else {
        out[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

export interface FixtureOptions {
  id: string;
  skills?: string[];
  activation?: "always" | "auto" | "manual";
  entrySkill?: string;
  commands?: Record<string, string>;
  hooks?: Record<string, string>;
  schedule?: Array<{ cron: string; script: string }>;
  manifest?: Record<string, unknown>;
}

/** Writes a plugin folder. Scripts are Node programs given as source text. */
export function makePlugin(parent: string, options: FixtureOptions): string {
  const dir = join(parent, options.id);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const manifest: Record<string, unknown> = {
    apiVersion: 1,
    id: options.id,
    version: "1.0.0",
    description: `fixture ${options.id}`,
  };
  if (options.skills) {
    manifest.skills = "skills";
    for (const name of options.skills) {
      mkdirSync(join(dir, "skills", name), { recursive: true });
      writeFileSync(
        join(dir, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Use when testing ${name}.\n---\n\nSkill ${name} of ${options.id}.\n`,
      );
    }
  }
  if (options.activation) manifest.activation = options.activation;
  if (options.entrySkill) manifest.entrySkill = options.entrySkill;
  let counter = 0;
  const script = (source: string) => {
    const file = `bin/s${counter++}.mjs`;
    writeFileSync(join(dir, file), `#!/usr/bin/env node\n${source}\n`);
    chmodSync(join(dir, file), 0o755);
    return file;
  };
  if (options.commands) {
    manifest.commands = Object.fromEntries(
      Object.entries(options.commands).map(([name, source]) => [name, { run: script(source), description: `command ${name}` }]),
    );
  }
  if (options.hooks || options.schedule) {
    const hooks: Record<string, unknown> = Object.fromEntries(
      Object.entries(options.hooks ?? {}).map(([name, source]) => [name, script(source)]),
    );
    if (options.schedule) hooks.schedule = options.schedule.map((entry) => ({ cron: entry.cron, run: script(entry.script) }));
    manifest.hooks = hooks;
  }
  Object.assign(manifest, options.manifest ?? {});
  writeFileSync(join(dir, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

/** Node source that reads the request and answers ok, optionally writing the request to a file. */
export const READ_REQUEST = `const c=[];for await(const x of process.stdin)c.push(x);const request=JSON.parse(Buffer.concat(c).toString()||"{}");`;

export function recordingScript(file: string): string {
  return `${READ_REQUEST}import("node:fs").then(fs=>{fs.appendFileSync(${JSON.stringify(file)}, JSON.stringify(request)+"\\n");console.log(JSON.stringify({ok:true,output:request.input??null}));});`;
}
