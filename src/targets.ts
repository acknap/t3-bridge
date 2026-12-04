import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, homeDir, type Env } from "./home.ts";

/**
 * Where enabling a plugin puts its skills and instruction blocks. The lists are configuration data:
 * defaults in config/targets.default.json, overridden key by key by $T3_BRIDGE_HOME/targets.json.
 */
export interface Targets {
  /** Absolute user-level skill folders. */
  skillFolders: string[];
  /** Absolute user-level instruction files. */
  instructionFiles: string[];
  /** Skill folders relative to a project folder. */
  projectSkillFolders: string[];
  /** Instruction files relative to a project folder. */
  projectInstructionFiles: string[];
}

const KEYS = ["skillFolders", "instructionFiles", "projectSkillFolders", "projectInstructionFiles"] as const;
type Key = (typeof KEYS)[number];

export const DEFAULT_TARGETS_PATH = fileURLToPath(new URL("../config/targets.default.json", import.meta.url));

export class TargetsError extends Error {}

export function loadTargets(env: Env = process.env): Targets {
  const defaults = readTargetsFile(DEFAULT_TARGETS_PATH, true);
  const overridePath = join(bridgeHome(env), "targets.json");
  const overrides = existsSync(overridePath) ? readTargetsFile(overridePath, false) : {};
  const merged = { ...defaults, ...overrides } as Record<Key, string[]>;
  const source = (key: Key) => (key in overrides ? overridePath : DEFAULT_TARGETS_PATH);

  const absolute = (key: Key) =>
    merged[key].map((entry) => {
      let expanded: string;
      try {
        expanded = expandPath(entry, env);
      } catch (error) {
        throw new TargetsError(`${source(key)}: ${key}: ${(error as Error).message}`);
      }
      if (!isAbsolute(expanded)) {
        throw new TargetsError(`${source(key)}: ${key}: ${JSON.stringify(entry)} must expand to an absolute path`);
      }
      return normalize(expanded);
    });
  const relativeToProject = (key: Key) =>
    merged[key].map((entry) => {
      const normalized = normalize(entry);
      if (entry === "" || isAbsolute(entry) || normalized === ".." || normalized.startsWith(`..${sep}`) || normalized === ".") {
        throw new TargetsError(
          `${source(key)}: ${key}: ${JSON.stringify(entry)} must be a relative path inside the project`,
        );
      }
      return normalized;
    });

  return {
    skillFolders: absolute("skillFolders"),
    instructionFiles: absolute("instructionFiles"),
    projectSkillFolders: relativeToProject("projectSkillFolders"),
    projectInstructionFiles: relativeToProject("projectInstructionFiles"),
  };
}

function readTargetsFile(path: string, complete: boolean): Partial<Record<Key, string[]>> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new TargetsError(`${path}: cannot read: ${(error as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TargetsError(`${path}: must contain a JSON object`);
  }
  const out: Partial<Record<Key, string[]>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) throw new TargetsError(`${path}: ${key}: unknown key`);
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
      throw new TargetsError(`${path}: ${key}: must be a list of strings`);
    }
    out[key as Key] = value;
  }
  if (complete) {
    for (const key of KEYS) if (!(key in out)) throw new TargetsError(`${path}: ${key}: required key is missing`);
  }
  return out;
}

/**
 * Expands `${VAR}` and `${VAR:-default}` (the default is used when VAR is unset or empty),
 * then a leading `~` to the home folder.
 */
export function expandPath(value: string, env: Env = process.env): string {
  const substituted = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const current = env[name];
    if (current !== undefined && current !== "") return current;
    if (fallback !== undefined) return fallback;
    throw new Error(`${JSON.stringify(value)}: variable ${name} is not set`);
  });
  if (substituted === "~") return homeDir(env);
  if (substituted.startsWith("~/")) return join(homeDir(env), substituted.slice(2));
  return substituted;
}
