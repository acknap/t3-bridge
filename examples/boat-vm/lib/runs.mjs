// Run records: $T3_BRIDGE_HOME/data/boat-vm/runs/<vm>.json, and the run's own folder runs/<vm>/ for its provider process
// records, its relay's identity, control socket and log. A completed release deletes both, the record last. The locks
// are in locks/, so that a release can hold them while it deletes that folder. Files 0600, folders 0700.
import { readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { checkVm, dataDir, ensureDir, identity, isObject, readJson, runsDir, sameProcess, setting, withLock, writeAtomic } from "./common.mjs";

export const ACTIVE = new Set(["starting", "active"]);
/** States of a finished run that an earlier version recorded; a release now deletes the record instead. */
export const RELEASED = new Set(["deleted", "rolled-back"]);

export const recordPath = (vm, home) => join(runsDir(home), checkVm(vm) + ".json");
export const runDir = (vm, home) => join(runsDir(home), checkVm(vm));

export function loadRun(vm, home) {
  let record;
  try {
    record = readJson(recordPath(vm, home));
  } catch (error) {
    if (error.code === "ENOENT") throw Object.assign(new Error("No VM " + vm + " exists on this machine. A VM whose stop finished is no longer listed"), { code: "NO_RUN" });
    throw new Error(recordPath(vm, home) + ": cannot be read: " + error.message);
  }
  if (!isObject(record) || record.vm !== vm) throw new Error(recordPath(vm, home) + ": not a run record for " + vm);
  return record;
}

export function saveRun(record, home) {
  ensureDir(runDir(record.vm, home));
  writeAtomic(recordPath(record.vm, home), JSON.stringify(record, null, 2) + "\n");
}

export function allRuns(home) {
  let names;
  try { names = readdirSync(runsDir(home)); }
  catch { return []; }
  return names.filter(name => /^bx_[a-zA-Z0-9]+\.json$/.test(name)).sort().flatMap(name => {
    try { return [loadRun(name.slice(0, -5), home)]; }
    catch { return []; }
  });
}

/** The run's short lock: record reads and writes, provider admission and launch, relay start, retirement. */
export function runLock(vm, purpose, fn, home) {
  return withLock(join(dataDir(home), "locks", checkVm(vm) + ".run"), purpose, setting("RUN_LOCK", 10_000), fn);
}

/** The run's release lock, held by a stop or a rollback for its whole release, across waits and Boat calls. */
export function releaseLock(vm, purpose, fn, home) {
  return withLock(join(dataDir(home), "locks", checkVm(vm) + ".release"), purpose, setting("RELEASE_LOCK", 240_000), fn);
}

/** Reads the saved record under the run lock, applies `changes` (an object or a function of the record) and saves it. */
export function updateRun(vm, purpose, changes, home) {
  return runLock(vm, purpose, () => {
    const record = loadRun(vm, home);
    Object.assign(record, typeof changes === "function" ? changes(record) : changes);
    saveRun(record, home);
    return record;
  }, home);
}

/** Deletes the run's folder and then its record, under the run lock, so that no update writes the record again. */
export function removeRun(vm, home) {
  runLock(vm, "removal of the record of run " + vm, () => {
    rmSync(runDir(vm, home), { recursive: true, force: true });
    rmSync(recordPath(vm, home), { force: true });
  }, home);
}

// Provider processes ----------------------------------------------------------------------------------------------

const procsDir = (vm, home) => join(runDir(vm, home), "procs");

/** Admits provider process `pid`: under the run lock, the run must be active, and its identity is recorded. */
export function admit(vm, pid, home) {
  loadRun(vm, home); // A run this machine knows, before any lock is taken for it.
  return runLock(vm, "admission of provider process " + pid + " to run " + vm, () => {
    const record = loadRun(vm, home);
    if (record.state !== "active") throw new Error(ended(vm));
    const process = identity(pid);
    if (!process) throw new Error("provider process " + pid + " is not running");
    writeAtomic(join(ensureDir(procsDir(vm, home)), String(pid)), JSON.stringify(process) + "\n");
    return record;
  }, home);
}

export function untrack(vm, pid, home) {
  try { unlinkSync(join(procsDir(vm, home), String(pid))); } catch {}
}

/** The run's provider processes that still run, as identities; records of exited processes are removed. */
export function providers(vm, home) {
  let names;
  try { names = readdirSync(procsDir(vm, home)); }
  catch { return []; }
  const alive = [];
  for (const name of names.filter(name => /^\d+$/.test(name))) {
    const path = join(procsDir(vm, home), name);
    let process = null;
    try { process = JSON.parse(readFileSync(path, "utf8")); } catch {}
    if (sameProcess(process)) alive.push(process);
    else try { unlinkSync(path); } catch {}
  }
  return alive;
}

export const ended = vm => "the boat-vm run " + vm + " has ended and its VM was released; nothing runs for this provider";
