import { existsSync } from "node:fs";
import { join } from "node:path";
import { bridgeHome, packageRoot, readJson, userHome } from "./home.ts";

/**
 * Where agents look for skills and instructions. The values are data, not code: the defaults ship in
 * config/targets.default.json and a user can override any key in $T3_BRIDGE_HOME/targets.json.
 */
export interface Targets {
  skillFolders: string[];
  instructionFiles: string[];
  projectSkillFolders: string[];
  projectInstructionFiles: string[];
}

const KEYS = ["skillFolders", "instructionFiles", "projectSkillFolders", "projectInstructionFiles"] as const;

/** Expands `${NAME}`, `${NAME:-fallback}` and a leading `~`, using the given environment. */
export function expandPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const substituted = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const set = env[name];
    return set !== undefined && set !== "" ? set : (fallback ?? "");
  });
  if (substituted === "~") return userHome(env);
  if (substituted.startsWith("~/")) return join(userHome(env), substituted.slice(2));
  return substituted;
}

export function loadTargets(env: NodeJS.ProcessEnv = process.env): Targets {
  const defaults = readJson<Targets>(join(packageRoot(), "config", "targets.default.json"));
  const overridePath = join(bridgeHome(env), "targets.json");
  const override = existsSync(overridePath) ? readJson<Partial<Targets>>(overridePath) : {};
  const merged = { ...defaults, ...override };
  for (const key of KEYS) {
    if (!Array.isArray(merged[key]) || merged[key].some((item) => typeof item !== "string")) {
      throw new Error(`targets: "${key}" must be a list of paths`);
    }
  }
  return {
    skillFolders: merged.skillFolders.map((path) => expandPath(path, env)),
    instructionFiles: merged.instructionFiles.map((path) => expandPath(path, env)),
    projectSkillFolders: merged.projectSkillFolders,
    projectInstructionFiles: merged.projectInstructionFiles,
  };
}
