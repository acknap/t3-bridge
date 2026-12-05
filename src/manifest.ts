import { constants } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CronExpressionParser } from 'cron-parser';

export type Activation = 'always' | 'auto' | 'manual';
export type Plugin = {
  id: string;
  dir: string;
  activation: Activation;
  skills: string[];
  entry?: string;
  commands: Record<string, string>;
  hooks: Record<string, string>;
  schedule: { cron: string; run: string }[];
  config: Record<string, unknown>;
};

export function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function pluginId(value: unknown): string {
  const id = string(value, 'id');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Invalid plugin id: ${id}`);
  return id;
}

export function activation(value: unknown): Activation {
  if (value === 'always' || value === 'auto' || value === 'manual') return value;
  throw new Error('activation must be always, auto or manual');
}

export function cronExpression(expression: string, currentDate?: Date) {
  if (expression.trim().split(/\s+/).length !== 5) throw new Error('cron must have five fields');
  return CronExpressionParser.parse(expression, { currentDate });
}

async function declaredPath(dir: string, value: unknown, label: string, directory = false) {
  const name = string(value, label);
  if (isAbsolute(name)) throw new Error(`${label} must be relative: ${name}`);
  try {
    const path = await realpath(resolve(dir, name));
    const within = relative(dir, path);
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) {
      throw new Error('path must be inside plugin');
    }
    const info = await stat(path);
    if (directory ? !info.isDirectory() : !info.isFile()) throw new Error('wrong file type');
    if (!directory) await access(path, constants.X_OK);
    return path;
  } catch (error) {
    throw new Error(`${label} (${name}): ${error instanceof Error ? error.message : error}`);
  }
}

export async function loadPlugin(path: string, override?: Activation): Promise<Plugin> {
  const dir = await realpath(path);
  const manifest = join(dir, 'plugin.json');
  try {
    const data = object(JSON.parse(await readFile(manifest, 'utf8')), 'manifest');
    const allowed = ['apiVersion', 'id', 'version', 'description', 'skills', 'entrySkill',
      'activation', 'commands', 'hooks', 'config'];
    for (const key of Object.keys(data)) {
      if (!allowed.includes(key)) throw new Error(`Unknown field: ${key}`);
    }
    if (data.apiVersion !== 1) throw new Error('apiVersion must be 1');
    const id = pluginId(data.id);
    const version = string(data.version, 'version');
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) {
      throw new Error('version must be semver');
    }
    string(data.description, 'description');
    const mode = activation(data.activation === undefined ? 'auto' : data.activation);
    const selected = override ?? mode;
    const skills: string[] = [];
    let entry: string | undefined;
    if (data.skills !== undefined) {
      const folder = await declaredPath(dir, data.skills, 'skills', true);
      for (const child of await readdir(folder, { withFileTypes: true })) {
        if (!child.isDirectory() || !/^[a-z0-9][a-z0-9-]*$/.test(child.name)) {
          throw new Error(`skills must contain named skill directories: ${child.name}`);
        }
        const skill = join(folder, child.name);
        const info = await stat(join(skill, 'SKILL.md'));
        if (!info.isFile()) throw new Error(`Expected a file at ${skill}/SKILL.md`);
        skills.push(skill);
      }
      if (!skills.length) throw new Error('skills must contain at least one skill directory');
      if (data.entrySkill !== undefined || mode !== 'auto' || selected !== 'auto') {
        const name = string(data.entrySkill, 'entrySkill');
        entry = skills.find(skill => skill === join(folder, name) && !name.includes(sep));
        if (!entry) throw new Error(`Unknown entrySkill: ${name}`);
      }
    } else if (data.entrySkill !== undefined) {
      throw new Error('entrySkill requires skills');
    }
    const commands: Record<string, string> = Object.create(null);
    const hooks: Record<string, string> = Object.create(null);
    const schedule: Plugin['schedule'] = [];
    const config: Plugin['config'] = Object.create(null);
    for (const [name, value] of Object.entries(object(data.commands === undefined ? {} : data.commands, 'commands'))) {
      const command = object(value, `commands.${name}`);
      string(command.description, `commands.${name}.description`);
      commands[name] = await declaredPath(dir, command.run, `commands.${name}.run`);
    }
    for (const [name, value] of Object.entries(object(data.hooks === undefined ? {} : data.hooks, 'hooks'))) {
      if (name !== 'schedule') {
        hooks[name] = await declaredPath(dir, value, `hooks.${name}`);
        continue;
      }
      if (!Array.isArray(value)) throw new Error('hooks.schedule must be an array');
      for (const [index, item] of value.entries()) {
        const label = `hooks.schedule[${index}]`;
        const rule = object(item, label);
        const cron = string(rule.cron, `${label}.cron`);
        try { cronExpression(cron); } catch { throw new Error(`${label}: invalid cron expression ${cron}`); }
        schedule.push({ cron, run: await declaredPath(dir, rule.run, `${label}.run`) });
      }
    }
    for (const [name, value] of Object.entries(object(data.config === undefined ? {} : data.config, 'config'))) {
      const field = object(value, `config.${name}`);
      string(field.description, `config.${name}.description`);
      if (!['string', 'number', 'boolean'].includes(String(field.type)) ||
          ('default' in field && typeof field.default !== field.type)) {
        throw new Error(`config.${name}: invalid type or default`);
      }
      if ('default' in field) config[name] = field.default;
    }
    return { id, dir, activation: selected, skills, entry, commands, hooks, schedule, config };
  } catch (error) {
    throw new Error(`${manifest}: ${error instanceof Error ? error.message : error}`);
  }
}
