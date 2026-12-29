// The status file of the page in page/: $T3_BRIDGE_HOME/data/local-sandbox/page/status.json, with this machine's free
// memory, disk space and load and every sandbox that exists. The reaper writes it on each run; after a start or a
// stop, and when T3 has bound a new worker's thread (bin/sandbox-relay.mjs), a process of its own writes it
// (bin/write-status.mjs), because T3 takes seconds to tell a thread's title and status, and none of them waits for
// that. A figure that cannot be read is null.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, dataDir, now, writeAtomic } from "./common.mjs";
import { docker } from "./engine.mjs";
import { readLease } from "./lease.mjs";
import { allRuns, RELEASED } from "./runs.mjs";
import { bindings, databasePath, isRunning, showThread } from "./sessions.mjs";
import { diskFigures, DOCKER_ROOT, load1, memoryFigures } from "./status.mjs";

const WRITER = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "write-status.mjs");
export const pageDir = home => join(dataDir(home), "page");
/** How long T3 is asked about threads for one file: the reaper runs every 60 s, and its next run must not be missed. */
const THREADS_MS = 30_000;
/** Threads asked about at the same time. Each question starts T3's command, which takes seconds of processor time. */
const AT_ONCE = 4;

const figure = read => { try { return read(); } catch { return null; } };
const existing = home => allRuns(home).filter(record => !RELEASED.has(record.state));

function disk() {
  const root = docker(DOCKER_ROOT, { timeout: 10_000 });
  return root.status === 0 ? figure(() => diskFigures(root.stdout.trim())) : null;
}

/**
 * The T3 thread bound to the run's provider instance as {title, working}, or null when none is bound or the bindings
 * cannot be read. Of several bound threads it is one that is running, if any. What T3 does not tell by `deadline` is null.
 */
async function boundThread(record, deadline) {
  let ids;
  try { ids = [...new Set((await bindings(record.instance, databasePath(record.settingsPath))).map(row => row.thread))]; }
  catch { return null; }
  let found = null;
  for (const id of ids) {
    const left = Math.min(20_000, deadline - Date.now());
    const shown = left > 0 ? await showThread(id, left) : null;
    const thread = { title: shown?.title ?? null, working: shown && isRunning(shown.status) };
    if (thread.working) return thread;
    if (!found || (found.working === null && shown)) found = thread;
  }
  return found;
}

async function boundThreads(records) {
  const deadline = Date.now() + THREADS_MS;
  const threads = new Map(), waiting = [...records];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let record; (record = waiting.shift());) threads.set(record.sandbox, await boundThread(record, deadline));
  }));
  return threads;
}

/** Writes status.json into `folder`. Reads everything else of the bridge home and changes nothing there. */
export async function writeStatus(home = bridgeHome(), folder = pageDir(home)) {
  // Not its parents: a data folder that `start` or the setup has not made, or that was removed, is not made here.
  try { mkdirSync(folder, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const space = disk();
  const threads = await boundThreads(existing(home));
  // The slow answers are in. The sandboxes are read now, right before the write, so that a file whose writer began
  // before a start or a stop does not undo what that command changed.
  const sandboxes = existing(home).map(({ sandbox, model, state, created }) => ({
    sandbox, model: model ?? null, state, created: created ?? null, deadline: readLease(sandbox, home)?.deadline ?? null, thread: threads.get(sandbox) ?? null,
  }));
  writeAtomic(join(folder, "status.json"), JSON.stringify({
    version: 1, written: now(), memory: figure(memoryFigures), disk: space, load1: figure(load1), cpus: cpus().length, sandboxes,
  }) + "\n");
}

/** Begins to write the status file in a process of its own. Returns at once and never throws. */
export function beginStatusFile(home = bridgeHome()) {
  try {
    const child = spawn(process.execPath, [WRITER], { detached: true, stdio: "ignore", cwd: "/", env: { ...process.env, T3_BRIDGE_HOME: home } });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

/** Writes the status file; a problem is of no concern to the caller and is not reported. */
export async function tryWriteStatus(home) {
  try { await writeStatus(home); } catch {}
}
