import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Activation } from "./home.ts";

export const API_VERSION = 1;

/** Moments the core itself announces. Any other hook name is a custom event sent with `t3-bridge emit`. */
export const MOMENTS = ["plugin.enabled", "plugin.disabled", "run.finished", "input.needed"] as const;

export interface CommandSpec {
  run: string;
  description: string;
}

export interface ScheduleSpec {
  cron: string;
  run: string;
}

export interface ConfigField {
  type: "string" | "number" | "boolean";
  description: string;
  default?: string | number | boolean;
}

export interface Manifest {
  apiVersion: 1;
  id: string;
  version: string;
  description: string;
  skills?: string;
  activation: Activation;
  entrySkill?: string;
  commands: Record<string, CommandSpec>;
  hooks: Record<string, string>;
  schedule: ScheduleSpec[];
  config: Record<string, ConfigField>;
}

export interface Plugin {
  dir: string;
  manifest: Manifest;
}

export class ManifestError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;
  }
}

const TOP_LEVEL = new Set([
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
]);
const ID = /^[a-z0-9][a-z0-9-]*$/;
const NAME = /^[a-z0-9][a-z0-9._-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const ACTIVATIONS: readonly Activation[] = ["always", "auto", "manual"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves a path declared in the manifest and requires it to exist inside the plugin folder. */
function declaredPath(dir: string, file: string, field: string, value: unknown, kind: "file" | "dir"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ManifestError(file, `"${field}" must be a relative path`);
  }
  const full = resolve(dir, value);
  const inside = relative(dir, full);
  if (isAbsolute(value) || inside.startsWith("..") || isAbsolute(inside)) {
    throw new ManifestError(file, `"${field}" must point inside the plugin folder: ${value}`);
  }
  if (!existsSync(full)) {
    throw new ManifestError(file, `"${field}" points to a ${kind} that does not exist: ${value}`);
  }
  const isDir = statSync(full).isDirectory();
  if (kind === "dir" && !isDir) throw new ManifestError(file, `"${field}" must be a folder: ${value}`);
  if (kind === "file" && isDir) throw new ManifestError(file, `"${field}" must be a file: ${value}`);
  return value;
}

/** Skill names in the plugin's skills folder: every subfolder that holds a SKILL.md. */
export function skillNames(plugin: Plugin): string[] {
  if (!plugin.manifest.skills) return [];
  const root = join(plugin.dir, plugin.manifest.skills);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "SKILL.md")))
    .map((entry) => entry.name)
    .sort();
}

export function loadPlugin(dirArgument: string): Plugin {
  const dir = resolve(dirArgument);
  const file = join(dir, "plugin.json");
  if (!existsSync(file)) throw new ManifestError(file, "plugin.json not found");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ManifestError(file, `not valid JSON (${(error as Error).message})`);
  }
  if (!isObject(raw)) throw new ManifestError(file, "must be a JSON object");

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL.has(key)) throw new ManifestError(file, `unknown field "${key}"`);
  }
  if (raw.apiVersion === undefined) throw new ManifestError(file, `missing field "apiVersion"`);
  if (raw.apiVersion !== API_VERSION) {
    throw new ManifestError(file, `unsupported "apiVersion" ${JSON.stringify(raw.apiVersion)}; this t3-bridge supports ${API_VERSION}`);
  }
  for (const field of ["id", "version", "description"] as const) {
    if (raw[field] === undefined) throw new ManifestError(file, `missing field "${field}"`);
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      throw new ManifestError(file, `"${field}" must be a non-empty string`);
    }
  }
  const id = raw.id as string;
  if (!ID.test(id)) throw new ManifestError(file, `"id" must match ${ID}: ${id}`);
  if (!SEMVER.test(raw.version as string)) throw new ManifestError(file, `"version" must be a semantic version: ${raw.version}`);

  const skills = raw.skills === undefined ? undefined : declaredPath(dir, file, "skills", raw.skills, "dir");

  const activation = (raw.activation ?? "auto") as Activation;
  if (!ACTIVATIONS.includes(activation)) {
    throw new ManifestError(file, `"activation" must be one of ${ACTIVATIONS.join(", ")}`);
  }

  const commands: Record<string, CommandSpec> = {};
  if (raw.commands !== undefined) {
    if (!isObject(raw.commands)) throw new ManifestError(file, `"commands" must be an object`);
    for (const [name, spec] of Object.entries(raw.commands)) {
      if (!NAME.test(name)) throw new ManifestError(file, `command name must match ${NAME}: ${name}`);
      if (!isObject(spec)) throw new ManifestError(file, `"commands.${name}" must be an object`);
      if (typeof spec.description !== "string" || spec.description.length === 0) {
        throw new ManifestError(file, `"commands.${name}.description" must be a non-empty string`);
      }
      commands[name] = {
        run: declaredPath(dir, file, `commands.${name}.run`, spec.run, "file"),
        description: spec.description,
      };
    }
  }

  const hooks: Record<string, string> = {};
  const schedule: ScheduleSpec[] = [];
  if (raw.hooks !== undefined) {
    if (!isObject(raw.hooks)) throw new ManifestError(file, `"hooks" must be an object`);
    for (const [name, value] of Object.entries(raw.hooks)) {
      if (name === "schedule") {
        if (!Array.isArray(value)) throw new ManifestError(file, `"hooks.schedule" must be a list`);
        value.forEach((item: unknown, index: number) => {
          if (!isObject(item) || typeof item.cron !== "string" || item.cron.length === 0) {
            throw new ManifestError(file, `"hooks.schedule[${index}].cron" must be a cron expression`);
          }
          schedule.push({ cron: item.cron, run: declaredPath(dir, file, `hooks.schedule[${index}].run`, item.run, "file") });
        });
        continue;
      }
      if (!NAME.test(name)) throw new ManifestError(file, `hook name must match ${NAME}: ${name}`);
      hooks[name] = declaredPath(dir, file, `hooks.${name}`, value, "file");
    }
  }

  const config: Record<string, ConfigField> = {};
  if (raw.config !== undefined) {
    if (!isObject(raw.config)) throw new ManifestError(file, `"config" must be an object`);
    for (const [key, field] of Object.entries(raw.config)) {
      if (!isObject(field) || !["string", "number", "boolean"].includes(field.type as string)) {
        throw new ManifestError(file, `"config.${key}.type" must be string, number or boolean`);
      }
      if (typeof field.description !== "string") {
        throw new ManifestError(file, `"config.${key}.description" must be a string`);
      }
      if (field.default !== undefined && typeof field.default !== field.type) {
        throw new ManifestError(file, `"config.${key}.default" must be a ${field.type}`);
      }
      config[key] = field as unknown as ConfigField;
    }
  }

  const plugin: Plugin = {
    dir,
    manifest: {
      apiVersion: API_VERSION,
      id,
      version: raw.version as string,
      description: raw.description as string,
      skills,
      activation,
      entrySkill: undefined,
      commands,
      hooks,
      schedule,
      config,
    },
  };

  const names = skillNames(plugin);
  if (raw.entrySkill !== undefined) {
    if (typeof raw.entrySkill !== "string" || !names.includes(raw.entrySkill)) {
      throw new ManifestError(file, `"entrySkill" must name a skill in the skills folder (found: ${names.join(", ") || "none"})`);
    }
    plugin.manifest.entrySkill = raw.entrySkill;
  }
  if (activation !== "auto" && plugin.manifest.entrySkill === undefined && names.length > 1) {
    throw new ManifestError(file, `missing field "entrySkill" (required when activation is "${activation}" and there are several skills)`);
  }
  return plugin;
}

/** Default values of the plugin's declared configuration. */
export function defaultConfig(manifest: Manifest): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {};
  for (const [key, field] of Object.entries(manifest.config)) {
    if (field.default !== undefined) values[key] = field.default;
  }
  return values;
}
