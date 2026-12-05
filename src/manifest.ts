import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CronExpressionParser } from "cron-parser";
import { ACTIVATIONS, type Activation, type ConfigValue } from "./home.ts";

export const API_VERSION = 1;

/** Moments the core itself announces. Any other hook key is a custom event sent with `t3-bridge emit`. */
export const MOMENTS = ["plugin.enabled", "plugin.disabled", "run.finished", "input.needed"] as const;
export type Moment = (typeof MOMENTS)[number];
export const SCHEDULE_KEY = "schedule";

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const COMMAND_RE = /^[a-z0-9][a-z0-9._-]*$/;
const EVENT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const CONFIG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const KNOWN_KEYS = ["apiVersion", "id", "version", "description", "skills", "activation", "entrySkill", "commands", "hooks", "config"];
const NODE_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];

export interface CommandSpec {
  run: string;
  description: string;
}

export interface ScheduleSpec {
  cron: string;
  run: string;
}

export interface ConfigSpec {
  type: "string" | "number" | "boolean";
  description: string;
  default?: ConfigValue;
}

export interface Skill {
  name: string;
  description: string;
  /** Absolute path of the skill folder. */
  dir: string;
}

export interface Manifest {
  apiVersion: 1;
  id: string;
  version: string;
  description: string;
  /** Absolute path of the plugin folder. */
  dir: string;
  skillsDir?: string;
  skills: Skill[];
  activation: Activation;
  entrySkill?: string;
  commands: Record<string, CommandSpec>;
  /** Moment or custom event name → executable path relative to the plugin folder. */
  hooks: Record<string, string>;
  schedule: ScheduleSpec[];
  config: Record<string, ConfigSpec>;
}

export interface Problem {
  field: string;
  message: string;
}

export class ManifestError extends Error {
  readonly problems: Problem[];
  readonly path: string;
  constructor(path: string, problems: Problem[]) {
    super(`${path}: ${problems.map((p) => `${p.field}: ${p.message}`).join("; ")}`);
    this.path = path;
    this.problems = problems;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Resolve a path declared in the manifest; it must stay inside the plugin folder. */
export function pluginPath(dir: string, declared: string): string | undefined {
  if (isAbsolute(declared)) return undefined;
  const full = resolve(dir, declared);
  const rel = relative(dir, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return full;
}

/** How an executable is started: Node files run with this Node, anything else runs directly. */
export function launchCommand(file: string): { command: string; args: string[] } {
  if (NODE_EXTENSIONS.includes(extname(file))) return { command: process.execPath, args: [file] };
  return { command: file, args: [] };
}

function checkExecutable(dir: string, field: string, declared: unknown, problems: Problem[]): string | undefined {
  if (typeof declared !== "string" || declared === "") {
    problems.push({ field, message: "must be a path to an executable inside the plugin folder" });
    return undefined;
  }
  const full = pluginPath(dir, declared);
  if (full === undefined) {
    problems.push({ field, message: `"${declared}" points outside the plugin folder` });
    return undefined;
  }
  if (!existsSync(full) || !statSync(full).isFile()) {
    problems.push({ field, message: `file "${declared}" does not exist` });
    return undefined;
  }
  if (!NODE_EXTENSIONS.includes(extname(full))) {
    try {
      accessSync(full, constants.X_OK);
    } catch {
      problems.push({ field, message: `"${declared}" is not executable (chmod +x it, or use a .js/.mjs/.ts file run by Node)` });
      return undefined;
    }
  }
  return declared;
}

/** Read `name` and `description` from the YAML front matter of a SKILL.md. */
export function readSkillFrontMatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const fields: Record<string, string> = {};
  if (!match?.[1]) return fields;
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!pair?.[1]) continue;
    let value = (pair[2] ?? "").trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    fields[pair[1]] = value;
  }
  return fields;
}

function loadSkills(dir: string, declared: unknown, problems: Problem[]): { skillsDir?: string; skills: Skill[] } {
  if (declared === undefined) return { skills: [] };
  if (typeof declared !== "string" || declared === "") {
    problems.push({ field: "skills", message: "must be a path to a folder of skills" });
    return { skills: [] };
  }
  const skillsDir = pluginPath(dir, declared);
  if (skillsDir === undefined) {
    problems.push({ field: "skills", message: `"${declared}" points outside the plugin folder` });
    return { skills: [] };
  }
  if (!existsSync(skillsDir) || !statSync(skillsDir).isDirectory()) {
    problems.push({ field: "skills", message: `folder "${declared}" does not exist` });
    return { skills: [] };
  }
  const skills: Skill[] = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const field = `skills/${entry.name}`;
    const skillFile = join(skillsDir, entry.name, "SKILL.md");
    if (!existsSync(skillFile)) {
      problems.push({ field, message: "has no SKILL.md" });
      continue;
    }
    if (!SKILL_NAME_RE.test(entry.name)) {
      problems.push({ field, message: "skill folder names use lowercase letters, digits and hyphens" });
      continue;
    }
    const front = readSkillFrontMatter(readFileSync(skillFile, "utf8"));
    if (front.name !== entry.name) {
      problems.push({ field: `${field}/SKILL.md`, message: `front matter "name" must equal the folder name "${entry.name}"` });
    }
    if (!front.description) {
      problems.push({ field: `${field}/SKILL.md`, message: 'front matter needs a "description"' });
    }
    skills.push({ name: entry.name, description: front.description ?? "", dir: join(skillsDir, entry.name) });
  }
  if (skills.length === 0) problems.push({ field: "skills", message: `folder "${declared}" contains no <name>/SKILL.md` });
  return { skillsDir, skills };
}

export function validateCron(expression: string): string | undefined {
  try {
    CronExpressionParser.parse(expression);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Validate a plugin folder. Returns the manifest (possibly partial) and every problem found. */
export function inspectPlugin(dirInput: string): { manifest?: Manifest; problems: Problem[] } {
  const dir = resolve(dirInput);
  const file = join(dir, "plugin.json");
  const problems: Problem[] = [];
  if (!existsSync(file)) return { problems: [{ field: "plugin.json", message: `not found in ${dir}` }] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return { problems: [{ field: "plugin.json", message: `not valid JSON (${(error as Error).message})` }] };
  }
  if (!isObject(raw)) return { problems: [{ field: "plugin.json", message: "must be a JSON object" }] };

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.includes(key)) problems.push({ field: key, message: "unknown key" });
  }
  if (raw.apiVersion === undefined) problems.push({ field: "apiVersion", message: "is required" });
  else if (raw.apiVersion !== API_VERSION) {
    problems.push({ field: "apiVersion", message: `unsupported value ${JSON.stringify(raw.apiVersion)}; this t3-bridge supports ${API_VERSION}` });
  }
  if (raw.id === undefined) problems.push({ field: "id", message: "is required" });
  else if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) {
    problems.push({ field: "id", message: "use lowercase letters, digits and hyphens, starting with a letter or digit" });
  }
  if (raw.version === undefined) problems.push({ field: "version", message: "is required" });
  else if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version)) {
    problems.push({ field: "version", message: 'must be a semantic version such as "0.1.0"' });
  }
  if (raw.description === undefined) problems.push({ field: "description", message: "is required" });
  else if (typeof raw.description !== "string" || raw.description.trim() === "") {
    problems.push({ field: "description", message: "must be a non-empty string" });
  }

  const { skillsDir, skills } = loadSkills(dir, raw.skills, problems);

  let activation: Activation = "auto";
  if (raw.activation !== undefined) {
    if (typeof raw.activation === "string" && (ACTIVATIONS as readonly string[]).includes(raw.activation)) {
      activation = raw.activation as Activation;
    } else {
      problems.push({ field: "activation", message: `must be one of ${ACTIVATIONS.join(", ")}` });
    }
  }
  let entrySkill: string | undefined;
  if (raw.entrySkill !== undefined) {
    if (typeof raw.entrySkill !== "string" || !skills.some((s) => s.name === raw.entrySkill)) {
      problems.push({ field: "entrySkill", message: "must name one of the plugin's skills" });
    } else entrySkill = raw.entrySkill;
  } else if (skills.length > 0 && activation !== "auto") {
    problems.push({ field: "entrySkill", message: `is required when activation is "${activation}"` });
  }

  const commands: Record<string, CommandSpec> = {};
  if (raw.commands !== undefined) {
    if (!isObject(raw.commands)) problems.push({ field: "commands", message: "must be an object" });
    else {
      for (const [name, spec] of Object.entries(raw.commands)) {
        const field = `commands.${name}`;
        if (!COMMAND_RE.test(name)) problems.push({ field, message: "command names use lowercase letters, digits, dots, hyphens and underscores" });
        if (!isObject(spec)) {
          problems.push({ field, message: 'must be an object with "run" and "description"' });
          continue;
        }
        for (const key of Object.keys(spec)) {
          if (key !== "run" && key !== "description") problems.push({ field: `${field}.${key}`, message: "unknown key" });
        }
        const run = checkExecutable(dir, `${field}.run`, spec.run, problems);
        if (typeof spec.description !== "string" || spec.description.trim() === "") {
          problems.push({ field: `${field}.description`, message: "is required" });
        }
        if (run !== undefined) commands[name] = { run, description: String(spec.description ?? "") };
      }
    }
  }

  const hooks: Record<string, string> = {};
  const schedule: ScheduleSpec[] = [];
  if (raw.hooks !== undefined) {
    if (!isObject(raw.hooks)) problems.push({ field: "hooks", message: "must be an object" });
    else {
      for (const [name, value] of Object.entries(raw.hooks)) {
        const field = `hooks.${name}`;
        if (name === SCHEDULE_KEY) {
          if (!Array.isArray(value)) {
            problems.push({ field, message: 'must be an array of { "cron": "<expression>", "run": "<path>" }' });
            continue;
          }
          value.forEach((entry: unknown, index: number) => {
            const entryField = `${field}[${index}]`;
            if (!isObject(entry)) {
              problems.push({ field: entryField, message: 'must be { "cron": "<expression>", "run": "<path>" }' });
              return;
            }
            let cronOk = false;
            if (typeof entry.cron !== "string" || entry.cron.trim() === "") problems.push({ field: `${entryField}.cron`, message: "is required" });
            else {
              const error = validateCron(entry.cron);
              if (error) problems.push({ field: `${entryField}.cron`, message: `invalid cron expression: ${error}` });
              else cronOk = true;
            }
            const run = checkExecutable(dir, `${entryField}.run`, entry.run, problems);
            if (cronOk && run !== undefined) schedule.push({ cron: entry.cron as string, run });
          });
          continue;
        }
        if (!EVENT_RE.test(name)) {
          problems.push({ field, message: "hook names use lowercase letters, digits, dots, hyphens and underscores" });
          continue;
        }
        const run = checkExecutable(dir, field, value, problems);
        if (run !== undefined) hooks[name] = run;
      }
    }
  }

  const config: Record<string, ConfigSpec> = {};
  if (raw.config !== undefined) {
    if (!isObject(raw.config)) problems.push({ field: "config", message: "must be an object" });
    else {
      for (const [key, spec] of Object.entries(raw.config)) {
        const field = `config.${key}`;
        if (!CONFIG_KEY_RE.test(key)) problems.push({ field, message: "config keys are identifiers" });
        if (!isObject(spec) || !["string", "number", "boolean"].includes(String(spec.type))) {
          problems.push({ field, message: 'needs "type": "string" | "number" | "boolean" and a "description"' });
          continue;
        }
        if (typeof spec.description !== "string" || spec.description === "") problems.push({ field: `${field}.description`, message: "is required" });
        if (spec.default !== undefined && typeof spec.default !== spec.type) {
          problems.push({ field: `${field}.default`, message: `must be a ${String(spec.type)}` });
        }
        config[key] = spec as unknown as ConfigSpec;
      }
    }
  }

  if (problems.length > 0 && (typeof raw.id !== "string" || typeof raw.version !== "string")) return { problems };
  const manifest: Manifest = {
    apiVersion: API_VERSION,
    id: String(raw.id),
    version: String(raw.version),
    description: String(raw.description ?? ""),
    dir,
    ...(skillsDir !== undefined ? { skillsDir } : {}),
    skills,
    activation,
    ...(entrySkill !== undefined ? { entrySkill } : {}),
    commands,
    hooks,
    schedule,
    config,
  };
  return { manifest, problems };
}

export function loadManifest(dir: string): Manifest {
  const { manifest, problems } = inspectPlugin(dir);
  if (problems.length > 0 || manifest === undefined) throw new ManifestError(join(resolve(dir), "plugin.json"), problems);
  return manifest;
}

/** Skill text without its front matter, used as the body of a first message. */
export function skillBody(skill: Skill): string {
  const text = readFileSync(join(skill.dir, "SKILL.md"), "utf8");
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

/** Effective config: declared defaults overlaid with the user's values. */
export function effectiveConfig(manifest: Manifest, values: Record<string, ConfigValue>): Record<string, ConfigValue> {
  const result: Record<string, ConfigValue> = {};
  for (const [key, spec] of Object.entries(manifest.config)) {
    if (spec.default !== undefined) result[key] = spec.default;
  }
  for (const [key, value] of Object.entries(values)) if (key in manifest.config) result[key] = value;
  return result;
}

/** Parse "key=value" for a declared config key into its declared type. */
export function parseConfigAssignment(manifest: Manifest, assignment: string): [string, ConfigValue] {
  const eq = assignment.indexOf("=");
  if (eq <= 0) throw new Error(`--config expects key=value, got "${assignment}"`);
  const key = assignment.slice(0, eq);
  const text = assignment.slice(eq + 1);
  const spec = manifest.config[key];
  if (!spec) throw new Error(`plugin "${manifest.id}" declares no config key "${key}"`);
  if (spec.type === "number") {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new Error(`config "${key}" must be a number`);
    return [key, value];
  }
  if (spec.type === "boolean") {
    if (text !== "true" && text !== "false") throw new Error(`config "${key}" must be true or false`);
    return [key, text === "true"];
  }
  return [key, text];
}
