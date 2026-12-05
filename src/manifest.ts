import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { emptyRecord, own } from "./records.ts";

export const API_VERSION = 1;
export const ACTIVATIONS = ["always", "auto", "manual"] as const;
export type Activation = (typeof ACTIVATIONS)[number];

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** Names of commands, hook moments and custom events, for example `journal.show`. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
/** Names of skill folders; they become folder names in the agents' skill folders. */
export const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const TOP_LEVEL_KEYS = [
  "apiVersion",
  "id",
  "version",
  "description",
  "skills",
  "activation",
  "entrySkill",
  "commands",
  "hooks",
  "config",
] as const;

export type ConfigType = "string" | "number" | "boolean";
export interface ConfigOption {
  type: ConfigType;
  description: string;
  default?: string | number | boolean;
}

export interface CommandDeclaration {
  /** Absolute path of the executable. */
  run: string;
  description: string;
}

export interface ScheduleDeclaration {
  cron: string;
  /** Absolute path of the executable. */
  run: string;
}

export interface Manifest {
  apiVersion: 1;
  id: string;
  version: string;
  description: string;
  /** Absolute path of the plugin folder. */
  dir: string;
  /** Absolute path of the skills folder, if the plugin has one. */
  skills?: string;
  /** Names of the skill folders inside `skills`, sorted. */
  skillNames: string[];
  activation: Activation;
  entrySkill?: string;
  commands: Record<string, CommandDeclaration>;
  /** Moment or custom event name → absolute path of the executable. */
  hooks: Record<string, string>;
  schedule: ScheduleDeclaration[];
  config: Record<string, ConfigOption>;
}

export interface Problem {
  /** The file the problem is in. */
  path: string;
  message: string;
}

export class ManifestError extends Error {
  readonly path: string;
  readonly problems: Problem[];

  constructor(path: string, message: string, problems: Problem[] = [{ path, message }]) {
    super(`${path}: ${message}`);
    this.name = "ManifestError";
    this.path = path;
    this.problems = problems;
  }
}

/** Loads and validates `<dir>/plugin.json`; throws a ManifestError naming every problem found. */
export function loadManifest(dir: string): Manifest {
  const result = validateManifest(dir);
  if (result.manifest === undefined) {
    const path = manifestPath(dir);
    throw new ManifestError(path, result.problems.map((p) => p.message).join("; "), result.problems);
  }
  return result.manifest;
}

/**
 * Loads the manifest in the folder t3-bridge recorded for plugin `id`. The folder may hold another plugin
 * since (moved or replaced); then nothing from it belongs to `id`, and this throws a ManifestError naming
 * the recorded folder and both ids. Every reload from a recorded folder goes through here.
 */
export function loadRecordedManifest(id: string, dir: string): Manifest {
  const manifest = loadManifest(dir);
  if (manifest.id !== id) {
    throw new ManifestError(manifestPath(dir), `t3-bridge recorded ${dir} for plugin "${id}", but it now holds plugin "${manifest.id}"`);
  }
  return manifest;
}

export function manifestPath(dir: string): string {
  return join(resolve(dir), "plugin.json");
}

/**
 * Validates `<dir>/plugin.json` and returns every problem, or the manifest when there are none. A part of the
 * plugin that cannot be read is a problem of this plugin, never an error that stops the caller: callers
 * such as command discovery read several plugins and must go on with the others.
 */
export function validateManifest(dir: string): { manifest?: Manifest; problems: Problem[] } {
  try {
    return validate(dir);
  } catch (error) {
    if (!isFileSystemError(error)) throw error;
    return { problems: [{ path: manifestPath(dir), message: `${error.path ?? dir} ${unreadable(error)}` }] };
  }
}

function validate(dir: string): { manifest?: Manifest; problems: Problem[] } {
  const pluginDir = resolve(dir);
  const path = manifestPath(pluginDir);
  const problems: Problem[] = [];
  const problem = (message: string) => problems.push({ path, message });

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") problem("plugin.json: file not found");
    else if (error instanceof SyntaxError) problem(`plugin.json: invalid JSON: ${error.message}`);
    else problem(`plugin.json: cannot read: ${(error as Error).message}`);
    return { problems };
  }
  if (!isObject(raw)) {
    problem("plugin.json: must contain a JSON object");
    return { problems };
  }

  for (const key of Object.keys(raw)) {
    if (!(TOP_LEVEL_KEYS as readonly string[]).includes(key)) problem(`${key}: unknown key`);
  }

  // apiVersion
  if (!("apiVersion" in raw)) problem("apiVersion: required field is missing");
  else if (raw.apiVersion !== API_VERSION)
    problem(`apiVersion: unsupported value ${JSON.stringify(raw.apiVersion)} (supported: ${API_VERSION})`);

  const id = requiredString(raw, "id", problem);
  if (id !== undefined && !ID_PATTERN.test(id)) problem(`id: must match ${ID_PATTERN.source}, got ${JSON.stringify(id)}`);

  const version = requiredString(raw, "version", problem);
  if (version !== undefined && !SEMVER_PATTERN.test(version))
    problem(`version: must be a semantic version such as 1.0.0, got ${JSON.stringify(version)}`);

  const description = requiredString(raw, "description", problem);

  // activation
  let activation: Activation = "auto";
  if ("activation" in raw) {
    if (typeof raw.activation === "string" && (ACTIVATIONS as readonly string[]).includes(raw.activation))
      activation = raw.activation as Activation;
    else problem(`activation: must be one of ${ACTIVATIONS.join(", ")}, got ${JSON.stringify(raw.activation)}`);
  }

  // skills
  let skills: string | undefined;
  let skillNames: string[] = [];
  if ("skills" in raw) {
    const declared = declaredPath(pluginDir, "skills", raw.skills, problem);
    if (declared !== undefined) {
      if (!existsSync(declared) || !statSync(declared).isDirectory()) {
        problem(`skills: folder ${JSON.stringify(raw.skills)} does not exist`);
      } else {
        skills = declared;
        skillNames = readSkillNames(pluginDir, declared, problem);
      }
    }
  }

  // entrySkill
  let entrySkill: string | undefined;
  if ("entrySkill" in raw) {
    if (typeof raw.entrySkill !== "string" || raw.entrySkill === "") problem("entrySkill: must be a non-empty string");
    else if (!("skills" in raw)) problem("entrySkill: set, but the plugin declares no skills folder");
    else {
      entrySkill = raw.entrySkill;
      if (skills !== undefined && !skillNames.includes(entrySkill))
        problem(`entrySkill: ${JSON.stringify(entrySkill)} is not a skill in the skills folder`);
    }
  } else if ("skills" in raw && (activation === "always" || activation === "manual")) {
    problem(`entrySkill: required when activation is "${activation}" and the plugin has skills`);
  }

  // commands
  const commands = emptyRecord<CommandDeclaration>();
  if ("commands" in raw) {
    if (!isObject(raw.commands)) problem("commands: must be an object of named commands");
    else {
      for (const [name, value] of Object.entries(raw.commands)) {
        const field = `commands.${name}`;
        if (!NAME_PATTERN.test(name)) problem(`${field}: command name must match ${NAME_PATTERN.source}`);
        if (!isObject(value)) {
          problem(`${field}: must be an object with "run" and "description"`);
          continue;
        }
        for (const key of Object.keys(value)) {
          if (key !== "run" && key !== "description") problem(`${field}.${key}: unknown key`);
        }
        const run = declaredFile(pluginDir, `${field}.run`, value.run, problem);
        const desc = requiredString(value, "description", problem, `${field}.description`);
        if (run !== undefined && desc !== undefined) commands[name] = { run, description: desc };
      }
    }
  }

  // hooks
  const hooks = emptyRecord<string>();
  const schedule: ScheduleDeclaration[] = [];
  if ("hooks" in raw) {
    if (!isObject(raw.hooks)) problem("hooks: must be an object of moments or events and executables");
    else {
      for (const [name, value] of Object.entries(raw.hooks)) {
        if (name === "schedule") {
          readSchedule(pluginDir, value, schedule, problem);
          continue;
        }
        const field = `hooks.${name}`;
        if (!NAME_PATTERN.test(name)) problem(`${field}: event name must match ${NAME_PATTERN.source}`);
        const run = declaredFile(pluginDir, field, value, problem);
        if (run !== undefined) hooks[name] = run;
      }
    }
  }

  // config
  const config = emptyRecord<ConfigOption>();
  if ("config" in raw) {
    if (!isObject(raw.config)) problem("config: must be an object of named options");
    else {
      for (const [key, value] of Object.entries(raw.config)) {
        const option = readConfigOption(`config.${key}`, value, problem);
        if (option !== undefined) config[key] = option;
      }
    }
  }

  if (problems.length > 0 || id === undefined || version === undefined || description === undefined) {
    return { problems };
  }
  const manifest: Manifest = {
    apiVersion: API_VERSION,
    id,
    version,
    description,
    dir: pluginDir,
    skillNames,
    activation,
    commands,
    hooks,
    schedule,
    config,
  };
  if (skills !== undefined) manifest.skills = skills;
  if (entrySkill !== undefined) manifest.entrySkill = entrySkill;
  return { manifest, problems };
}

/** Default values of the plugin's config options, overlaid with the values the user set. */
export function effectiveConfig(
  manifest: Manifest,
  values: Record<string, unknown> = {},
): Record<string, string | number | boolean | null> {
  const out = emptyRecord<string | number | boolean | null>();
  for (const [key, option] of Object.entries(manifest.config)) {
    const value = own(values, key);
    if (typeof value === option.type) out[key] = value as string | number | boolean;
    else out[key] = option.default ?? null;
  }
  return out;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(
  obj: Record<string, unknown>,
  key: string,
  problem: (message: string) => void,
  field = key,
): string | undefined {
  if (!(key in obj) || obj[key] === undefined) {
    problem(`${field}: required field is missing`);
    return undefined;
  }
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "") {
    problem(`${field}: must be a non-empty string`);
    return undefined;
  }
  return value;
}

/** Resolves a declared relative path and checks that it stays inside the plugin folder. */
function declaredPath(pluginDir: string, field: string, value: unknown, problem: (message: string) => void) {
  if (typeof value !== "string" || value === "") {
    problem(`${field}: must be a relative path inside the plugin folder`);
    return undefined;
  }
  const full = resolve(pluginDir, value);
  if (isAbsolute(value) || !isInside(pluginDir, full)) {
    problem(`${field}: path ${JSON.stringify(value)} is outside the plugin folder`);
    return undefined;
  }
  if (existsSync(full) && !isInside(realpathSync(pluginDir), realpathSync(full))) {
    problem(`${field}: path ${JSON.stringify(value)} resolves outside the plugin folder`);
    return undefined;
  }
  return full;
}

function declaredFile(pluginDir: string, field: string, value: unknown, problem: (message: string) => void) {
  const full = declaredPath(pluginDir, field, value, problem);
  if (full === undefined) return undefined;
  if (!existsSync(full)) {
    problem(`${field}: file ${JSON.stringify(value)} does not exist`);
    return undefined;
  }
  if (!statSync(full).isFile()) {
    problem(`${field}: ${JSON.stringify(value)} is not a file`);
    return undefined;
  }
  return full;
}

/** True if `child` is `parent` or lies below it, judged by whole path segments (so "..x" is a name, not a step up). */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function readSkillNames(pluginDir: string, skillsDir: string, problem: (message: string) => void): string[] {
  const names: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (error) {
    problem(`skills: the skills folder ${skillsDir} ${unreadable(error)}`);
    return names;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(skillsDir, entry.name);
    let stat: Stats;
    try {
      stat = statSync(full);
    } catch (error) {
      // A broken entry is a problem of this plugin, named with its path; it never stops the reader.
      problem(`skills: ${JSON.stringify(entry.name)} (${full}) ${unreadable(error)}`);
      continue;
    }
    if (!stat.isDirectory()) {
      problem(`skills: ${JSON.stringify(entry.name)} is not a folder; the skills folder holds <name>/SKILL.md`);
      continue;
    }
    if (!SKILL_NAME_PATTERN.test(entry.name)) {
      problem(`skills: skill name ${JSON.stringify(entry.name)} must match ${SKILL_NAME_PATTERN.source}`);
      continue;
    }
    const skillMd = join(full, "SKILL.md");
    const rel = relative(pluginDir, skillMd).split(sep).join("/");
    let skillStat: Stats;
    try {
      skillStat = statSync(skillMd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") problem(`skills: ${JSON.stringify(entry.name)} has no SKILL.md`);
      else problem(`skills: ${rel} (${skillMd}) ${unreadable(error)}`);
      continue;
    }
    if (!skillStat.isFile()) {
      problem(`skills: ${rel} is not a regular file; each skill needs a SKILL.md file`);
      continue;
    }
    names.push(entry.name);
  }
  return names.sort();
}

/** Why a part of a plugin cannot be read, for a problem message: the file system's reason in words, and its code. */
function unreadable(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return "is a symbolic link that leads nowhere (ENOENT)";
  if (code === "ELOOP") return "is a symbolic link loop (ELOOP)";
  if (code === "EACCES" || code === "EPERM") return `cannot be read: permission denied (${code})`;
  return `cannot be read: ${(error as Error).message}`;
}

/** True for an error of the file system (it carries an errno code), as opposed to a bug. */
function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string" && typeof (error as NodeJS.ErrnoException).syscall === "string";
}

function readSchedule(
  pluginDir: string,
  value: unknown,
  out: ScheduleDeclaration[],
  problem: (message: string) => void,
) {
  if (!Array.isArray(value)) {
    problem('hooks.schedule: must be a list of { "cron": "<expression>", "run": "<path>" }');
    return;
  }
  value.forEach((item, index) => {
    const field = `hooks.schedule[${index}]`;
    if (!isObject(item)) {
      problem(`${field}: must be an object with "cron" and "run"`);
      return;
    }
    for (const key of Object.keys(item)) {
      if (key !== "cron" && key !== "run") problem(`${field}.${key}: unknown key`);
    }
    const cron = requiredString(item, "cron", problem, `${field}.cron`);
    const run = declaredFile(pluginDir, `${field}.run`, item.run, problem);
    if (cron !== undefined && run !== undefined) out.push({ cron, run });
  });
}

function readConfigOption(field: string, value: unknown, problem: (message: string) => void) {
  if (!isObject(value)) {
    problem(`${field}: must be an object with "type" and "description"`);
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "type" && key !== "description" && key !== "default") problem(`${field}.${key}: unknown key`);
  }
  const type = value.type;
  if (type !== "string" && type !== "number" && type !== "boolean") {
    problem(`${field}.type: must be one of string, number, boolean`);
    return undefined;
  }
  const description = requiredString(value, "description", problem, `${field}.description`);
  if (description === undefined) return undefined;
  const option: ConfigOption = { type, description };
  if ("default" in value) {
    if (typeof value.default !== type) {
      problem(`${field}.default: must be a ${type}`);
      return undefined;
    }
    option.default = value.default as string | number | boolean;
  }
  return option;
}
