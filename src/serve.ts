import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { connectionFromEnv, pollOnce, T3Events } from "./events.ts";
import { dispatch, log } from "./hooks.ts";
import { bridgeHome, requireInstalled } from "./home.ts";
import { enabledPlugins } from "./plugins.ts";
import { startSchedules } from "./schedule.ts";

export interface ServeOptions {
  url?: string;
  /** Skip the T3 event loop (schedules and custom events still work). */
  noEvents?: boolean;
  signal?: AbortSignal;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/**
 * Runs until the signal aborts: delivers T3 events to hooks and fires schedules.
 * Schedules are re-read when the configuration changes, so enabling a plugin needs no restart.
 */
export async function serve(options: ServeOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  requireInstalled(env);
  const configFile = join(bridgeHome(env), "config.json");
  const configStamp = () => (existsSync(configFile) ? statSync(configFile).mtimeMs : 0);
  let stamp = configStamp();
  let stopSchedules = startSchedules(enabledPlugins(env), env);
  const watcher = setInterval(() => {
    const now = configStamp();
    if (now === stamp) return;
    stamp = now;
    stopSchedules();
    try {
      stopSchedules = startSchedules(enabledPlugins(env), env);
    } catch (error) {
      log(`serve\t-\tcannot reload plugins\t${(error as Error).message}`, env);
      stopSchedules = () => {};
    }
  }, 5000);

  try {
    if (options.noEvents) {
      await sleep(2 ** 31 - 1, options.signal);
      return;
    }
    const client = new T3Events(connectionFromEnv(env, options.url));
    let backoff = 1000;
    while (!options.signal?.aborted) {
      try {
        const wait = await pollOnce(client, (moment, event) => dispatch(moment, event, env), env);
        backoff = 1000;
        await sleep(wait, options.signal);
      } catch (error) {
        const message = (error as Error).message;
        log(`serve\t-\tT3 events unavailable\t${message}`, env);
        process.stderr.write(`t3-bridge: T3 events unavailable (${message}); retrying in ${backoff / 1000}s\n`);
        await sleep(backoff, options.signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  } finally {
    clearInterval(watcher);
    stopSchedules();
  }
}
