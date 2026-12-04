import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, runCli, tempDir } from "./cli.ts";

/** A temporary HOME with a pre-existing instruction file and no second agent folder. */
export function fakeHome(claudeMd = "# my rules\n"): string {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), claudeMd);
  return home;
}

/** Environment with a temporary HOME and a T3_BRIDGE_HOME outside it, already installed. */
export function installedEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: join(tempDir("t3b-state-"), "bridge"), ...extra });
  const result = runCli(["install"], { env });
  if (result.status !== 0) throw new Error(`install failed: ${result.stderr}`);
  return env;
}

/** Writes a plugin with one skill `<id>-skill` that is also its entry skill. */
export function makePlugin(parent: string, id: string, fields: Record<string, unknown> = {}): string {
  const dir = join(parent, id);
  mkdirSync(join(dir, "skills", `${id}-skill`), { recursive: true });
  writeFileSync(join(dir, "skills", `${id}-skill`, "SKILL.md"), `---\nname: ${id}-skill\ndescription: Skill of ${id}.\n---\n`);
  const manifest = {
    apiVersion: 1,
    id,
    version: "1.0.0",
    description: `Generated plugin ${id}.`,
    skills: "skills",
    activation: "always",
    entrySkill: `${id}-skill`,
    ...fields,
  };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

export function link(target: string, path: string): void {
  symlinkSync(target, path);
}
