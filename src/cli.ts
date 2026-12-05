#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { applyPlugin, removePlugin } from './activation.js';
import { authorize } from './auth.js';
import { dispatch, enabledPlugins } from './hooks.js';
import { errorCode, home, install, readState, removeEmptyDirectory, withLock, type Enabled } from './home.js';
import { activation, loadPlugin, pluginId, string } from './manifest.js';
import { endpoint } from './mcp.js';
import { execute } from './protocol.js';
import { checkPlugin, scaffold } from './scaffold.js';
import { serve } from './serve.js';

const help = `t3-bridge install | uninstall | list
t3-bridge enable <path-or-id> [--activation always|auto|manual]
t3-bridge disable <id>
t3-bridge call <name> [json]
t3-bridge emit <name> [json]
t3-bridge auth | serve [--t3-url <url>]
t3-bridge run --plugin <id> [--project <path>] [--provider <id> --model <slug>] [--option id=value] "<task>"
t3-bridge plugin new <id> [--dir <parent>]
t3-bridge plugin check <dir>`;

function args(input: string[], min: number, max = min) {
  if (input.length < min || input.length > max) throw new Error('Unexpected number of arguments');
  return input;
}

function json(input?: string): unknown {
  if (input === undefined) return {};
  try {
    return JSON.parse(input);
  } catch {
    throw new Error('Expected valid JSON input');
  }
}

async function findPlugin(pathOrId: string, override?: ReturnType<typeof activation>) {
  try {
    return await loadPlugin(pathOrId, override);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT' || !/^[a-z0-9][a-z0-9-]*$/.test(pathOrId)) throw error;
  }
  const candidate = await loadPlugin(join(home, 'plugins', pathOrId), override);
  if (candidate.id !== pathOrId) throw new Error(`Plugin id differs from installed folder: ${pathOrId}`);
  return candidate;
}

async function lifecycle(entry: Enabled, moment: string) {
  const plugins = await enabledPlugins([entry]);
  await dispatch(moment, { pluginId: entry.id, occurredAt: new Date().toISOString() }, plugins);
}

async function disable(id: string) {
  const entry = await withLock('state', async () => {
    const state = await readState();
    const plugin = state.enabled.find(item => item.id === id);
    if (!plugin) throw new Error(`Plugin is not enabled: ${id}`);
    await removePlugin(plugin, state);
    return plugin;
  });
  await lifecycle(entry, 'plugin.disabled');
}

async function uninstall() {
  await readState();
  await withLock('serve', async () => {
    await withLock('state', async () => {
      const state = await readState();
      for (const entry of [...state.enabled]) {
        await removePlugin(entry, state);
        await lifecycle(entry, 'plugin.disabled');
      }
      for (const name of ['cursor.json', 'mcp-auth.json', 'config.json', 'logs', 'data']) {
        await rm(join(home, name), { force: true, recursive: name === 'logs' || name === 'data' });
      }
    });
  });
  await removeEmptyDirectory(home);
}

async function startThread(id: string, project: string, task: string, options: string[]) {
  const entry = (await readState()).enabled.find(item => item.id === id);
  if (!entry) throw new Error(`Plugin is not enabled: ${id}`);
  const plugin = await loadPlugin(entry.dir, entry.activation);
  if (plugin.id !== id || !plugin.entry) throw new Error(`Plugin ${id} requires a matching id and entrySkill`);
  const skill = await readFile(join(plugin.entry, 'SKILL.md'), 'utf8');
  const message = `Use this skill for the task below.\n\n${skill}\n\nTask:\n${task}`;
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.env.T3_BRIDGE_T3_BIN ?? 't3',
      ['thread', 'start', ...options, '--', project, message], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`t3 thread start exited with ${signal ?? code}`));
    });
  });
}

async function main([command, ...input]: string[]) {
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
    case 'help':
      console.log(help);
      return;
    case 'install':
      args(input, 0);
      await install();
      return;
    case 'uninstall':
      args(input, 0);
      await uninstall();
      return;
    case 'list':
      args(input, 0);
      for (const entry of (await readState()).enabled) {
        console.log(`${entry.id}\t${entry.activation}\t${entry.dir}`);
      }
      return;
    case 'enable': {
      const { positionals, values } = parseArgs({
        args: input, allowPositionals: true, options: { activation: { type: 'string' } },
      });
      const [path] = args(positionals, 1);
      const plugin = await findPlugin(path, values.activation === undefined ? undefined : activation(values.activation));
      await withLock('state', async () => applyPlugin(plugin, await readState()));
      await dispatch('plugin.enabled', { pluginId: plugin.id, occurredAt: new Date().toISOString() }, [plugin]);
      return;
    }
    case 'disable':
      await disable(pluginId(args(input, 1)[0]));
      return;
    case 'call': {
      const [name, raw] = args(input, 1, 2);
      const payload = json(raw);
      const plugins = (await enabledPlugins()).filter(plugin => Object.hasOwn(plugin.commands, name));
      if (plugins.length === 0) throw new Error(`Command not found: ${name}`);
      if (plugins.length > 1) throw new Error(`Ambiguous command ${name}: ${plugins.map(plugin => plugin.id).join(', ')}`);
      const [plugin] = plugins;
      const result = await execute(plugin, plugin.commands[name], 'command', name, payload, home);
      if (result !== undefined) console.log(typeof result === 'string' ? result : JSON.stringify(result));
      return;
    }
    case 'emit': {
      const [name, raw] = args(input, 1, 2);
      if (['schedule', 'plugin.enabled', 'plugin.disabled', 'run.finished', 'input.needed'].includes(name)) {
        throw new Error(`Built-in moment cannot be emitted: ${name}`);
      }
      await dispatch(string(name, 'event name'), json(raw));
      return;
    }
    case 'auth':
    case 'serve': {
      const { values } = parseArgs({ args: input, options: { 't3-url': { type: 'string' } } });
      const resource = endpoint(values['t3-url'] ?? process.env.T3_BRIDGE_T3_URL ?? 'http://127.0.0.1:3773');
      if (command === 'serve') await serve(resource);
      else {
        await readState();
        await authorize(resource);
      }
      return;
    }
    case 'run': {
      const { positionals, values } = parseArgs({
        args: input, allowPositionals: true, options: {
          plugin: { type: 'string' }, project: { type: 'string', default: process.cwd() },
          provider: { type: 'string' }, model: { type: 'string' }, option: { type: 'string', multiple: true },
        },
      });
      const [task] = args(positionals, 1);
      if (Boolean(values.provider) !== Boolean(values.model) || (values.option?.length && !values.provider)) {
        throw new Error('--provider and --model must be used together. --option requires both.');
      }
      const flags = values.provider && values.model ? ['--provider', values.provider, '--model', values.model] : [];
      for (const option of values.option ?? []) flags.push('--option', option);
      await startThread(pluginId(values.plugin), values.project, string(task, 'task'), flags);
      return;
    }
    case 'plugin': {
      const [action, ...rest] = input;
      if (action === 'check') {
        await checkPlugin(args(rest, 1)[0]);
        console.log('Plugin check passed');
      } else if (action === 'new') {
        const { positionals, values } = parseArgs({
          args: rest, allowPositionals: true, options: { dir: { type: 'string', default: process.cwd() } },
        });
        console.log(await scaffold(args(positionals, 1)[0], values.dir));
      } else {
        throw new Error('Expected plugin new or plugin check');
      }
      return;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`t3-bridge: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
