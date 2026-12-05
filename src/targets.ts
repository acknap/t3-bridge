import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Env, BridgeError, PACKAGE_ROOT, bridgeHome, expandHome } from "./home.ts";

/**
 * Where agents look for skills and instructions. This is data, not code:
 * defaults ship in config/targets.default.json and $T3_BRIDGE_HOME/targets.json overrides any key.
 */
export interface Targets {
  skillFolders: string[];
  instructionFiles: string[];
  projectSkillFolders: string[];
  projectInstructionFiles: string[];
}

const KEYS: (keyof Targets)[] = ["skillFolders", "instructionFiles", "projectSkillFolders", "projectInstructionFiles"];

function readTargetsFile(path: string): Partial<Targets> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new BridgeError(`${path}: not valid JSON (${(error as Error).message})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError(`${path}: expected a JSON object`);
  }
  const result: Partial<Targets> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!KEYS.includes(key as keyof Targets)) throw new BridgeError(`${path}: unknown key "${key}"`);
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new BridgeError(`${path}: "${key}" must be an array of strings`);
    }
    result[key as keyof Targets] = value as string[];
  }
  return result;
}

/** Expand `${NAME:-fallback}`, `${NAME}` and a leading `~`. */
export function expandPath(template: string, env: Env = process.env): string {
  const substituted = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const value = env[name];
    return value !== undefined && value !== "" ? value : (fallback ?? "");
  });
  return expandHome(substituted, env);
}

export function loadTargets(env: Env = process.env): Targets {
  const defaults = readTargetsFile(join(PACKAGE_ROOT, "config", "targets.default.json"));
  const overridePath = join(bridgeHome(env), "targets.json");
  const overrides = existsSync(overridePath) ? readTargetsFile(overridePath) : {};
  const merged = { ...defaults, ...overrides };
  const targets = {} as Targets;
  for (const key of KEYS) targets[key] = merged[key] ?? [];
  return targets;
}

/** Absolute user-level locations. */
export function globalLocations(targets: Targets, env: Env = process.env) {
  return {
    skillFolders: targets.skillFolders.map((p) => resolve(expandPath(p, env))),
    instructionFiles: targets.instructionFiles.map((p) => resolve(expandPath(p, env))),
  };
}

/** Absolute locations inside one project. */
export function projectLocations(targets: Targets, project: string, env: Env = process.env) {
  return {
    skillFolders: targets.projectSkillFolders.map((p) => resolve(project, expandPath(p, env))),
    instructionFiles: targets.projectInstructionFiles.map((p) => resolve(project, expandPath(p, env))),
  };
}
