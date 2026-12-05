import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPlugin, pluginId } from './manifest.js';
import { execute } from './protocol.js';
import { sampleEvent } from './hooks.js';

export async function scaffold(name: string, directory: string) {
  const id = pluginId(name);
  const path = resolve(directory, id);
  await mkdir(path);
  try {
    const skills = join(path, 'skills', id);
    await mkdir(skills, { recursive: true });
    await writeFile(join(skills, 'SKILL.md'), `---
name: ${id}
description: Run the ${id} command when asked to try the sample plugin.
---

Run \`t3-bridge call ${id}.hello\`.
`);
    await writeFile(join(path, 'hello.mjs'), `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify({ ok: true, output: request.type === 'command' ? 'Hello from ${id}!' : undefined }));
`, { mode: 0o755 });
    await writeFile(join(path, 'plugin.json'), JSON.stringify({
      apiVersion: 1, id, version: '0.1.0', description: 'Sample plugin', skills: 'skills',
      entrySkill: id, activation: 'auto',
      commands: { [id + '.hello']: { run: 'hello.mjs', description: 'Say hello' } },
      hooks: { 'plugin.enabled': 'hello.mjs' },
    }, null, 2) + '\n');
    return path;
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}

export async function checkPlugin(directory: string) {
  const plugin = await loadPlugin(directory);
  const scratch = await mkdtemp(join(tmpdir(), 't3-bridge-check-'));
  try {
    const calls = [
      ...Object.entries(plugin.commands).map(([name, path]) =>
        execute(plugin, path, 'command', name, {}, scratch)),
      ...Object.entries(plugin.hooks).map(([name, path]) =>
        execute(plugin, path, 'hook', name, sampleEvent(name), scratch)),
      ...plugin.schedule.map(rule =>
        execute(plugin, rule.run, 'hook', 'schedule', { ...sampleEvent('schedule'), cron: rule.cron }, scratch)),
    ];
    const failures = (await Promise.allSettled(calls)).flatMap(result =>
      result.status === 'rejected' ? [String(result.reason)] : []);
    if (failures.length) throw new Error(failures.join('\n'));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
