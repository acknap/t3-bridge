import { setTimeout as delay } from 'node:timers/promises';
import { pollEvents } from './events.js';
import { enabledPlugins, invokeHook, report } from './hooks.js';
import { readState, withLock } from './home.js';
import { cronExpression } from './manifest.js';

const minute = 60_000;

export function scheduledAt(expression: string, time: number) {
  return cronExpression(expression, new Date(time - 1)).next().getTime() === time;
}

export async function dispatchSchedule(time: number) {
  const plugins = await enabledPlugins();
  await Promise.all(plugins.flatMap(plugin => plugin.schedule
    .filter(rule => scheduledAt(rule.cron, time))
    .map(rule => invokeHook(plugin, rule.run, 'schedule', {
      cron: rule.cron, occurredAt: new Date(time).toISOString(),
    }))));
}

async function schedule(signal: AbortSignal) {
  let last = Math.floor(Date.now() / minute);
  while (!signal.aborted) {
    const now = Math.floor(Date.now() / minute);
    if (now > last) {
      last = now;
      const time = now * minute;
      try {
        await dispatchSchedule(time);
      } catch (error) {
        await report(error);
      }
    }
    await delay(1_000, undefined, { signal }).catch(() => undefined);
  }
}

export async function serve(resource: string) {
  await readState();
  await withLock('serve', async () => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const jobs = [pollEvents(resource, controller.signal), schedule(controller.signal)];
    try {
      await Promise.all(jobs);
    } finally {
      stop();
      await Promise.allSettled(jobs);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  });
}
