import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import semver from "semver";
import { contains, json, record } from "./files.js";
import { nextSchedule } from "./schedule.js";

export type Activation = "always" | "auto" | "manual";
export type Setting = string | number | boolean;
export interface Manifest {
  id: string;
  version: string;
  description: string;
  dir: string;
  activation: Activation;
  skills: { name: string; path: string }[];
  entrySkill?: string;
  instruction?: string;
  commands: Record<string, { run: string; description: string; timeoutMs?: number }>;
  hooks: Record<string, string>;
  schedule: { cron: string; run: string }[];
  config: Record<string, { type: "string" | "number" | "boolean"; description: string; default?: Setting }>;
}

export const identifier = /^[a-z0-9][a-z0-9-]*$/;
export const eventName = /^[a-z0-9][a-z0-9_.-]*$/;
export const maxCommandTimeoutMs = 3_600_000;
export const maxInstructionLength = 400;
export const builtinMoments = new Set(["plugin.enabled", "plugin.disabled", "run.finished", "input.needed", "schedule"]);

export function activation(value: unknown, fail: () => never): Activation {
  if (value === "always" || value === "auto" || value === "manual") return value;
  return fail();
}

export function loadManifest(directory: string): Manifest {
  const dir = realpathSync(directory);
  const filename = join(dir, "plugin.json");
  const fail = (field: string, message: string): never => {
    throw new Error(filename + ": " + field + " " + message);
  };
  const object = (value: unknown, field: string): Record<string, unknown> =>
    record(value) ? value : fail(field, "must be an object");
  const string = (value: unknown, field: string): string =>
    typeof value === "string" && value.trim() ? value : fail(field, "must be a non-empty string");
  const path = (value: unknown, field: string, folder = false, executable = false): string => {
    const name = string(value, field);
    if (isAbsolute(name) || name.split(sep).includes("..")) fail(field, "must be relative and inside the plugin");
    try {
      const dest = realpathSync(resolve(dir, name));
      if (!contains(dir, dest)) fail(field, "resolves outside the plugin");
      if (folder ? !statSync(dest).isDirectory() : !statSync(dest).isFile()) {
        fail(field, folder ? "must be a directory" : "must be a file");
      }
      if (executable) accessSync(dest, constants.X_OK);
      return dest;
    } catch (error) {
      if ((error as Error).message.startsWith(filename + ":")) throw error;
      return fail(field, name + ": " + (error as Error).message);
    }
  };

  const value = object(json(filename), "manifest");
  for (const field of Object.keys(value)) {
    if (!["apiVersion", "id", "version", "description", "activation", "skills", "entrySkill", "instruction", "commands", "hooks", "config"].includes(field)) {
      fail(field, "is not supported");
    }
  }
  if (value.apiVersion !== 1) fail("apiVersion", "must be 1");
  const id = string(value.id, "id");
  if (!identifier.test(id)) fail("id", "must match " + identifier);
  const version = string(value.version, "version");
  if (!semver.valid(version)) fail("version", "must be semver");
  const description = string(value.description, "description");
  const mode = value.activation === undefined ? "auto" : activation(value.activation, () => fail("activation", "must be always, auto or manual"));
  const skillRoot = value.skills === undefined ? undefined : path(value.skills, "skills", true);
  const skills = skillRoot ? readdirSync(skillRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => {
      if (!identifier.test(entry.name)) fail("skills", "invalid skill directory " + entry.name);
      const markdown = join(skillRoot, entry.name, "SKILL.md");
      path(markdown.slice(dir.length + 1), "skills/" + entry.name + "/SKILL.md");
      return { name: entry.name, path: join(skillRoot, entry.name) };
    }) : [];
  const entrySkill = value.entrySkill === undefined ? undefined : string(value.entrySkill, "entrySkill");
  if ((entrySkill !== undefined || (skillRoot && mode !== "auto")) && !skills.some(skill => skill.name === entrySkill)) {
    fail("entrySkill", "must name a declared skill directory");
  }
  const raw = value.instruction === undefined ? undefined : string(value.instruction, "instruction");
  if (raw !== undefined && /[\n\r]/.test(raw)) fail("instruction", "must be a single line");
  const instruction = raw?.trim();
  if (instruction !== undefined) {
    if (instruction.length > maxInstructionLength) fail("instruction", "must be at most " + maxInstructionLength + " characters");
    if (instruction.includes("<!--") || instruction.includes("-->")) fail("instruction", "must not contain <!-- or -->");
  }

  const commands: Manifest["commands"] = Object.create(null);
  for (const [name, raw] of Object.entries(object(value.commands === undefined ? {} : value.commands, "commands"))) {
    const field = "commands." + name;
    if (!eventName.test(name)) fail(field, "invalid command name");
    const command = object(raw, field);
    commands[name] = { run: path(command.run, field + ".run", false, true), description: string(command.description, field + ".description") };
    if (command.timeoutMs !== undefined) {
      const timeoutMs = command.timeoutMs;
      if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxCommandTimeoutMs) {
        fail(field + ".timeoutMs", "must be an integer from 1 to " + maxCommandTimeoutMs);
      }
      commands[name].timeoutMs = timeoutMs as number;
    }
  }

  const hooks: Manifest["hooks"] = Object.create(null);
  const schedule: Manifest["schedule"] = [];
  for (const [name, raw] of Object.entries(object(value.hooks === undefined ? {} : value.hooks, "hooks"))) {
    const field = "hooks." + name;
    if (!eventName.test(name)) fail(field, "invalid event name");
    if (name !== "schedule") {
      hooks[name] = path(raw, field, false, true);
      continue;
    }
    const items = Array.isArray(raw) ? raw : fail(field, "must be an array");
    for (const [index, item] of items.entries()) {
      const key = field + "." + index;
      const entry = object(item, key);
      const cron = string(entry.cron, key + ".cron");
      try { nextSchedule(cron, Date.now()); }
      catch (error) { fail(key + ".cron", (error as Error).message); }
      schedule.push({ cron, run: path(entry.run, key + ".run", false, true) });
    }
  }

  const config: Manifest["config"] = Object.create(null);
  for (const [name, raw] of Object.entries(object(value.config === undefined ? {} : value.config, "config"))) {
    const field = "config." + name;
    const setting = object(raw, field);
    const type = setting.type === "string" || setting.type === "number" || setting.type === "boolean"
      ? setting.type : fail(field + ".type", "must be string, number or boolean");
    const description = string(setting.description, field + ".description");
    if ("default" in setting && typeof setting.default !== type) fail(field + ".default", "must be a " + type);
    config[name] = { type, description, default: setting.default as Setting | undefined };
  }
  return { dir, id, version, description, activation: mode, skills, entrySkill, instruction, commands, hooks, schedule, config };
}

export function configuration(plugin: Manifest, settings: Record<string, Setting> = {}) {
  const result: Record<string, Setting> = Object.create(null);
  for (const [name, value] of Object.entries(settings)) {
    if (typeof value !== plugin.config[name]?.type) throw new Error(plugin.id + ": invalid config value for " + name);
    result[name] = value;
  }
  for (const [name, setting] of Object.entries(plugin.config)) {
    if (!(name in result) && setting.default !== undefined) result[name] = setting.default;
  }
  return result;
}
