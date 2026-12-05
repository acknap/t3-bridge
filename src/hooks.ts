import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { home, readState, type Enabled } from './home.js';
import { loadPlugin, type Plugin } from './manifest.js';
import { execute } from './protocol.js';

export async function report(error: unknown) {
  const line = `${new Date().toISOString()} ${error instanceof Error ? error.message : error}\n`;
  process.stderr.write(line);
  try {
    const logs = join(home, 'logs');
    await mkdir(logs, { recursive: true, mode: 0o700 });
    await appendFile(join(logs, 'hooks.log'), line, { mode: 0o600 });
  } catch (loggingError) {
    console.error(`Could not write hook log: ${loggingError}`);
  }
}

export async function enabledPlugins(entries?: Enabled[]): Promise<Plugin[]> {
  const plugins = await Promise.all((entries ?? (await readState()).enabled).map(async entry => {
    try {
      const plugin = await loadPlugin(entry.dir, entry.activation);
      if (plugin.id !== entry.id) throw new Error(`Enabled plugin id changed at ${entry.dir}`);
      return plugin;
    } catch (error) {
      await report(error);
    }
  }));
  return plugins.filter(plugin => plugin !== undefined);
}

export async function invokeHook(plugin: Plugin, path: string, moment: string, event: unknown) {
  try {
    await execute(plugin, path, 'hook', moment, event, home);
  } catch (error) {
    await report(error);
  }
}

export async function dispatch(moment: string, event: unknown, plugins?: Plugin[]) {
  await Promise.all((plugins ?? await enabledPlugins()).flatMap(plugin => {
    const path = plugin.hooks[moment];
    return path ? [invokeHook(plugin, path, moment, event)] : [];
  }));
}

export function sampleEvent(moment: string) {
  const occurredAt = new Date().toISOString();
  const run = { threadId: 'sample-thread', projectId: 'sample-project', runId: 'sample-run', occurredAt };
  switch (moment) {
    case 'run.finished': return { ...run, outcome: 'completed' };
    case 'input.needed': return { ...run, requestId: 'sample-request', kind: 'question' };
    case 'schedule': return { occurredAt, cron: '* * * * *' };
    default: return { occurredAt };
  }
}
