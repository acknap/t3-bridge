import { setTimeout as delay } from "node:timers/promises";
import { acquireLock } from "./files.js";
import { watchEvents } from "./events.js";
import { diagnostic, hook } from "./hooks.js";
import { Schedules } from "./schedule.js";
import { enabled, home, status } from "./state.js";

async function watchSchedules(signal: AbortSignal) {
  const schedules = new Schedules();
  const running = new Set<string>();
  const pending = new Set<Promise<void>>();
  try {
    while (!signal.aborted) {
      const current = enabled(diagnostic).flatMap(invocation => invocation.plugin.schedule.map(({ cron, run }, index) => {
        const key = JSON.stringify([invocation.plugin.id, index, cron, run]);
        return {
          key, cron,
          fire: (due: number) => {
            if (running.has(key)) {
              diagnostic("Skipping overlapping schedule for " + invocation.plugin.id + ": " + cron);
              return;
            }
            running.add(key);
            const task = hook(invocation, "schedule", run, { cron, occurredAt: new Date(due).toISOString() })
              .finally(() => { running.delete(key); pending.delete(task); });
            pending.add(task);
          },
        };
      }));
      schedules.tick(Date.now(), current);
      await delay(500, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  } finally {
    await Promise.all(pending);
  }
}

export async function serve(url?: URL) {
  const release = acquireLock(home, true);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    status();
    const tasks = [watchSchedules(controller.signal)];
    if (url) tasks.push(watchEvents(url, controller.signal));
    console.log("t3-bridge is serving" + (url ? " with T3 events from " + url.href : " local schedules"));
    try { await Promise.all(tasks); }
    finally {
      stop();
      await Promise.allSettled(tasks);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    release();
  }
}
