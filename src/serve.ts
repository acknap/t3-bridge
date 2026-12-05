import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Env, bridgeHome, configPath, readConfig, writeFileAtomic } from "./home.ts";
import { SCHEDULE_KEY } from "./manifest.ts";
import { callHook, dispatch, loadEnabled } from "./plugins.ts";
import { logLine } from "./protocol.ts";
import { Scheduler } from "./schedule.ts";
import { AuthRequired, McpClient, SUBSCRIPTIONS, pollEvents, readAuth, toMoment } from "./t3.ts";

const cursorPath = (env: Env) => join(bridgeHome(env), "cursor.json");

function readCursors(env: Env): Record<string, string | null> {
  const path = cursorPath(env);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, string | null>;
  } catch {
    return {};
  }
}

function writeCursors(cursors: Record<string, string | null>, env: Env): void {
  writeFileAtomic(cursorPath(env), `${JSON.stringify(cursors, null, 2)}\n`);
}

export interface ServeOptions {
  env?: Env;
  /** Override the T3 address stored by `connect`. */
  t3Url?: string;
  log?: (line: string) => void;
  signal?: AbortSignal;
  /** Milliseconds between schedule checks (tests shorten it). */
  tickMs?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/**
 * One poll of one T3 milestone: deliver its events to hooks and save the cursor.
 * Exported for tests. Returns how long to wait before the next poll.
 */
export async function pollOnce(client: McpClient, name: string, cursors: Record<string, string | null>, env: Env, log: (line: string) => void): Promise<number> {
  const result = await pollEvents(client, name, cursors[name] ?? null, { includeSubagentChildren: true });
  if (result.truncated) log(`T3 dropped some "${name}" events before t3-bridge read them (truncated)`);
  for (const occurrence of result.events) {
    const mapped = toMoment(occurrence);
    if (!mapped) continue;
    const results = await dispatch(readConfig(env), mapped.moment, mapped.event, { env });
    for (const r of results) if (!r.ok) log(`hook ${mapped.moment} of "${r.plugin}" failed: ${r.message}`);
  }
  cursors[name] = result.cursor;
  writeCursors(cursors, env);
  if (result.hasMore) return 0;
  return Math.min(Math.max(result.nextPollMs, 1_000), 30_000);
}

async function eventsLoop(options: ServeOptions, env: Env, log: (line: string) => void): Promise<void> {
  const signal = options.signal;
  let announced = false;
  while (!signal?.aborted) {
    const auth = readAuth(env);
    if (!auth) {
      if (!announced) log('not connected to T3: hooks on T3 events are off. Run "t3-bridge connect" to turn them on.');
      announced = true;
      await sleep(10_000, signal);
      continue;
    }
    announced = false;
    const client = new McpClient(options.t3Url ?? auth.t3Url, auth.accessToken);
    const cursors = readCursors(env);
    log(`listening for T3 events at ${client.t3Url}`);
    try {
      const waits: Record<string, number> = {};
      for (const name of Object.keys(SUBSCRIPTIONS)) waits[name] = 0;
      while (!signal?.aborted && readAuth(env)?.accessToken === auth.accessToken) {
        const now = Date.now();
        for (const name of Object.keys(waits)) {
          if (waits[name]! <= now) waits[name] = now + (await pollOnce(client, name, cursors, env, log));
        }
        const nextAt = Math.min(...Object.values(waits));
        await sleep(Math.max(nextAt - Date.now(), 0), signal);
      }
    } catch (error) {
      if (error instanceof AuthRequired) {
        log(error.message);
        logLine("errors.log", ["t3", error.message], env);
        // Wait for a new `t3-bridge connect`, which replaces the stored token.
        while (!signal?.aborted && readAuth(env)?.accessToken === auth.accessToken) await sleep(10_000, signal);
      } else {
        log(`T3 events: ${(error as Error).message}; retrying in 10 s`);
        await sleep(10_000, signal);
      }
    }
  }
}

async function scheduleLoop(options: ServeOptions, env: Env, log: (line: string) => void): Promise<void> {
  const signal = options.signal;
  const tickMs = options.tickMs ?? 1_000;
  let configStamp = -1;
  let scheduler = new Scheduler([], new Date());
  while (!signal?.aborted) {
    const stamp = statSync(configPath(env)).mtimeMs;
    if (stamp !== configStamp) {
      configStamp = stamp;
      const entries = loadEnabled(readConfig(env), env).flatMap((plugin) =>
        plugin.manifest.schedule.map((entry) => ({ pluginId: plugin.manifest.id, cron: entry.cron, run: entry.run })),
      );
      scheduler = new Scheduler(entries, new Date());
      if (entries.length > 0) log(`${entries.length} schedule entr${entries.length === 1 ? "y" : "ies"} loaded`);
    }
    for (const { job, scheduledAt } of scheduler.due(new Date())) {
      const plugin = loadEnabled(readConfig(env), env).find((p) => p.manifest.id === job.pluginId);
      if (!plugin) continue;
      void callHook(plugin, SCHEDULE_KEY, job.run, { cron: job.cron, scheduledAt: scheduledAt.toISOString() }, env).then((r) => {
        if (!r.ok) log(`schedule "${job.cron}" of "${job.pluginId}" failed: ${r.message}`);
      });
    }
    await sleep(tickMs, signal);
  }
}

/** Run schedules and T3 event hooks until the signal aborts. */
export async function serve(options: ServeOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  readConfig(env);
  log(`t3-bridge serve started (home ${bridgeHome(env)})`);
  await Promise.all([eventsLoop(options, env, log), scheduleLoop(options, env, log)]);
  log("t3-bridge serve stopped");
}
