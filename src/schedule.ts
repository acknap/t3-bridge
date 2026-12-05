import { CronExpressionParser } from "cron-parser";
import { runHook } from "./hooks.ts";
import type { EnabledPlugin } from "./plugins.ts";

/** Throws when the expression is not a valid cron expression. */
export function validateCron(expression: string): void {
  CronExpressionParser.parse(expression);
}

export function nextRun(expression: string, after: Date): Date {
  return CronExpressionParser.parse(expression, { currentDate: after }).next().toDate();
}

const MAX_TIMER_MS = 2_147_483_647;

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Fires every `schedule` entry of the given plugins at its cron times until stopped.
 * Each entry keeps its own timer; a slow or failing hook never delays the others.
 */
export function startSchedules(
  plugins: EnabledPlugin[],
  env: NodeJS.ProcessEnv = process.env,
  clock: Clock = systemClock,
): () => void {
  const handles = new Set<unknown>();
  let stopped = false;
  for (const plugin of plugins) {
    for (const entry of plugin.manifest.schedule) {
      const arm = () => {
        if (stopped) return;
        const due = nextRun(entry.cron, new Date(clock.now())).getTime();
        const delay = due - clock.now();
        if (delay > MAX_TIMER_MS) {
          // Timers cannot wait longer than about 24 days; wait that long, then look again.
          const handle = clock.setTimeout(() => {
            handles.delete(handle);
            arm();
          }, MAX_TIMER_MS);
          handles.add(handle);
          return;
        }
        const handle = clock.setTimeout(() => {
          handles.delete(handle);
          void runHook(plugin, "schedule", entry.run, { cron: entry.cron, scheduledFor: new Date(due).toISOString() }, env);
          arm();
        }, Math.max(0, due - clock.now()));
        handles.add(handle);
      };
      arm();
    }
  }
  return () => {
    stopped = true;
    for (const handle of handles) clock.clearTimeout(handle);
    handles.clear();
  };
}
