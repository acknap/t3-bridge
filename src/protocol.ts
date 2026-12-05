import { spawn } from 'node:child_process';
import { object, string, type Plugin } from './manifest.js';

export function execute(plugin: Plugin, executable: string, type: 'command' | 'hook',
  name: string, payload: unknown, bridgeHome: string): Promise<unknown> {
  const timeout = Number(process.env.T3_BRIDGE_TIMEOUT_MS ?? 30_000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
    throw new Error('T3_BRIDGE_TIMEOUT_MS must be an integer from 1 to 2147483647');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(executable, {
      cwd: plugin.dir,
      detached: true,
      env: { ...process.env, T3_BRIDGE_HOME: bridgeHome },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const fail = (reason: unknown) =>
      reject(new Error(`${plugin.id} ${name} (${executable}): ${reason}`));
    const kill = (reason: string) => {
      fail(reason);
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* process already ended */ }
      }
      child.stdout.destroy();
      child.stdin.destroy();
    };
    const timer = setTimeout(() => kill(`timed out after ${timeout} ms`), timeout);
    child.once('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) kill('JSON response exceeds 1 MiB');
      else chunks.push(chunk);
    });
    child.stdin.on('error', fail);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) return fail(`exited with ${signal ?? code}`);
      try {
        const response = object(JSON.parse(Buffer.concat(chunks).toString('utf8')), 'response');
        if (response.ok === true) resolve(response.output);
        else if (response.ok === false) fail(string(object(response.error, 'error').message, 'error.message'));
        else fail('JSON response must include boolean ok');
      } catch (error) {
        fail(`invalid JSON response: ${error}`);
      }
    });
    child.stdin.end(JSON.stringify({
      apiVersion: 1, type, name,
      plugin: { id: plugin.id, dir: plugin.dir, config: plugin.config },
      [type === 'command' ? 'input' : 'event']: payload,
    }) + '\n');
  });
}
