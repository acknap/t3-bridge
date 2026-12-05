import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  atomicWrite, ensureDirectory, errorCode, home, readOptional, removeEmptyDirectory,
  saveState, type Artifact, type Enabled, type State,
} from './home.js';
import { object, string, type Plugin } from './manifest.js';

async function targets() {
  const defaults = object(JSON.parse(await readFile(
    new URL('../config/targets.default.json', import.meta.url), 'utf8')), 'default targets');
  const custom = await readOptional(join(home, 'targets.json'));
  const config = custom ? { ...defaults, ...object(JSON.parse(custom.toString()), 'targets') } : defaults;
  function paths(key: string) {
    const values = config[key];
    if (!Array.isArray(values)) throw new Error(`${key} must be an array`);
    return [...new Set(values.map(value => {
      const expanded = string(value, key).replace(/\$\{([A-Z_][A-Z_0-9]*):-([^}]+)\}/g,
        (_, variable: string, fallback: string) => process.env[variable] || fallback);
      return resolve(expanded.replace(/^~(?=\/|$)/, homedir()));
    }))];
  }
  return { skills: paths('skillFolders'), instructions: paths('instructionFiles') };
}

function hash(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

async function fileInfo(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`Expected regular file: ${path}`);
    return info;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

async function copySkill(source: string, destination: string, entry: Enabled, state: State) {
  await ensureDirectory(dirname(destination), state.directories);
  await ensureDirectory(destination, state.directories);
  for (const child of await readdir(source, { withFileTypes: true })) {
    const from = join(source, child.name);
    const to = join(destination, child.name);
    if (child.isDirectory()) {
      await copySkill(from, to, entry, state);
    } else if (child.isFile()) {
      const data = await readFile(from);
      await writeFile(to, data, { flag: 'wx', mode: (await lstat(from)).mode & 0o777 });
      entry.artifacts.push({ kind: 'skill', path: to, hash: hash(data) });
    } else {
      throw new Error(`Unsupported skill file: ${from}`);
    }
  }
}

export async function applyPlugin(plugin: Plugin, state: State) {
  if (state.enabled.some(entry => entry.id === plugin.id)) {
    throw new Error(`Plugin already enabled: ${plugin.id}`);
  }
  const entry: Enabled = { id: plugin.id, dir: plugin.dir, activation: plugin.activation, artifacts: [] };
  try {
    if (plugin.activation !== 'manual' && plugin.skills.length) {
      const config = await targets();
      for (const folder of config.skills) {
        for (const skill of plugin.skills) {
          const destination = join(folder, basename(skill));
          const exists = await lstat(destination).then(() => true, error => {
            if (errorCode(error) === 'ENOENT') return false;
            throw error;
          });
          if (exists) throw new Error(`Skill destination already exists: ${destination}`);
          await copySkill(skill, destination, entry, state);
        }
      }
      if (plugin.activation === 'always' && plugin.entry) {
        for (const path of config.instructions) {
          await ensureDirectory(dirname(path), state.directories);
          const info = await fileInfo(path);
          const original = info ? await readFile(path) : Buffer.alloc(0);
          const start = `<!-- t3-bridge:${plugin.id}:start -->`;
          if (original.includes(start)) throw new Error(`Instruction block already exists: ${path}`);
          const block = `\n${start}\nLoad the ${JSON.stringify(basename(plugin.entry))} skill before handling the task.\n<!-- t3-bridge:${plugin.id}:end -->\n`;
          await atomicWrite(path, Buffer.concat([original, Buffer.from(block)]), info?.mode);
          if (!info) state.instructions.push(path);
          entry.artifacts.push({ kind: 'instruction', path, block });
        }
      }
    }
    state.enabled.push(entry);
    await saveState(state);
  } catch (error) {
    state.enabled = state.enabled.filter(item => item !== entry);
    await cleanArtifacts(entry.artifacts);
    await cleanCreatedPaths(state);
    throw error;
  }
}

async function cleanArtifacts(artifacts: Artifact[]) {
  for (const artifact of [...artifacts].reverse()) {
    const info = await fileInfo(artifact.path);
    if (!info) continue;
    const data = await readFile(artifact.path);
    if (artifact.kind === 'skill') {
      if (hash(data) === artifact.hash) await rm(artifact.path);
      else console.error(`Preserving edited skill file: ${artifact.path}`);
      continue;
    }
    const block = Buffer.from(artifact.block);
    const index = data.indexOf(block);
    if (index >= 0) {
      await atomicWrite(artifact.path,
        Buffer.concat([data.subarray(0, index), data.subarray(index + block.length)]), info.mode);
    } else {
      console.error(`Preserving instruction file without exact bridge block: ${artifact.path}`);
    }
  }
}

async function cleanCreatedPaths(state: State) {
  const activeInstructions = new Set(state.enabled.flatMap(entry =>
    entry.artifacts.filter(artifact => artifact.kind === 'instruction').map(artifact => artifact.path)));
  const instructions: string[] = [];
  for (const path of state.instructions) {
    if (activeInstructions.has(path)) instructions.push(path);
    else if ((await fileInfo(path))?.size === 0) await rm(path);
  }
  state.instructions = instructions;
  const directories: string[] = [];
  for (const path of [...state.directories].reverse()) {
    if (!await removeEmptyDirectory(path)) directories.unshift(path);
  }
  state.directories = directories;
}

export async function removePlugin(entry: Enabled, state: State) {
  await cleanArtifacts(entry.artifacts);
  state.enabled = state.enabled.filter(item => item !== entry);
  await cleanCreatedPaths(state);
  await saveState(state);
}
