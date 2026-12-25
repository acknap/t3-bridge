// Run records: $T3_BRIDGE_HOME/data/local-sandbox/runs/<id>.json, and the run's own folder runs/<id>/ for its provider
// process records, its relay's identity, sockets and log. A completed release deletes both, the record last. The locks
// are in locks/, so that a release can hold them while it deletes that folder. Files 0600, folders 0700.
import { readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkId, dataDir, ensureDir, identity, isObject, readJson, runsDir, sameProcess, setting, withLock, writeAtomic } from "./common.mjs";

export const ACTIVE = new Set(["starting", "active"]);
/** States of a finished run that an earlier version recorded; a release now deletes the record instead. */
export const RELEASED = new Set(["deleted", "rolled-back"]);

export const recordPath = (id, home) => join(runsDir(home), checkId(id) + ".json");
export const runDir = (id, home) => join(runsDir(home), checkId(id));

export function loadRun(id, home) {
  let record;
  try {
    record = readJson(recordPath(id, home));
  } catch (error) {
    if (error.code === "ENOENT") throw Object.assign(new Error("No sandbox " + id + " exists on this machine. A sandbox whose stop finished is no longer listed"), { code: "NO_RUN" });
    throw new Error(recordPath(id, home) + ": cannot be read: " + error.message);
  }
  if (!isObject(record) || record.sandbox !== id) throw new Error(recordPath(id, home) + ": not a run record for " + id);
  return record;
}

export function saveRun(record, home) {
  ensureDir(runsDir(home));
  writeAtomic(recordPath(record.sandbox, home), JSON.stringify(record, null, 2) + "\n");
}

export function allRuns(home) {
  let names;
  try { names = readdirSync(runsDir(home)); }
  catch { return []; }
  return names.filter(name => /^sb_[a-z0-9]{10}\.json$/.test(name)).sort().flatMap(name => {
    try { return [loadRun(name.slice(0, -5), home)]; }
    catch { return []; }
  });
}

/** The run's short lock: record reads and writes, provider admission and launch, relay start, retirement. */
export function runLock(id, purpose, fn, home) {
  return withLock(join(dataDir(home), "locks", checkId(id) + ".run"), purpose, setting("RUN_LOCK", 10_000), fn);
}

/** The run's release lock, held by a stop, a rollback or the reaper for its whole release, across waits and engine calls. */
export function releaseLock(id, purpose, fn, home, waitMs = setting("RELEASE_LOCK", 240_000)) {
  return withLock(join(dataDir(home), "locks", checkId(id) + ".release"), purpose, waitMs, fn);
}

/** Reads the saved record under the run lock, applies `changes` (an object or a function of the record) and saves it. */
export function updateRun(id, purpose, changes, home) {
  return runLock(id, purpose, () => {
    const record = loadRun(id, home);
    Object.assign(record, typeof changes === "function" ? changes(record) : changes);
    saveRun(record, home);
    return record;
  }, home);
}

/** Deletes the run's folder and then its record, under the run lock, so that no update writes the record again. */
export function removeRun(id, home) {
  runLock(id, "removal of the record of sandbox " + id, () => {
    rmSync(runDir(id, home), { recursive: true, force: true });
    rmSync(recordPath(id, home), { force: true });
  }, home);
}

// Provider processes ----------------------------------------------------------------------------------------------

const procsDir = (id, home) => join(runDir(id, home), "procs");

/** Admits provider process `pid`: under the run lock, the run must be active, and its identity is recorded. */
export function admit(id, pid, home) {
  loadRun(id, home); // A run this machine knows, before any lock is taken for it.
  return runLock(id, "admission of provider process " + pid + " to sandbox " + id, () => {
    const record = loadRun(id, home);
    if (record.state !== "active") throw new Error(ended(id));
    const process = identity(pid);
    if (!process) throw new Error("provider process " + pid + " is not running");
    writeAtomic(join(ensureDir(procsDir(id, home)), String(pid)), JSON.stringify(process) + "\n");
    return record;
  }, home);
}

export function untrack(id, pid, home) {
  try { unlinkSync(join(procsDir(id, home), String(pid))); } catch {}
}

/** The run's provider processes that still run, as identities; records of exited processes are removed. */
export function providers(id, home) {
  let names;
  try { names = readdirSync(procsDir(id, home)); }
  catch { return []; }
  const alive = [];
  for (const name of names.filter(name => /^\d+$/.test(name))) {
    const path = join(procsDir(id, home), name);
    let process = null;
    try { process = JSON.parse(readFileSync(path, "utf8")); } catch {}
    if (sameProcess(process)) alive.push(process);
    else try { unlinkSync(path); } catch {}
  }
  return alive;
}

export const ended = id => "the sandbox " + id + " has ended; nothing runs for this provider";
