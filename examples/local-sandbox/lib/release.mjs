// Releasing a sandbox. `stop`, the reaper, a failed start and the disable hook share it. It is a list of steps, each
// recorded in the run record (`release`) once done; every step is tried even when an earlier one fails, and running the
// release again does only what is left. The container goes whatever state T3 is in. A release that has completed every
// step deletes the provider instance and, last of all, the run record: nothing is kept for a finished sandbox.
import { rmSync } from "node:fs";
import { bridgeHome, checkId, delay, isObject, now, setting, signalProcess } from "./common.mjs";
import { containerName, LABEL } from "./container.mjs";
import { docker, dockerOk } from "./engine.mjs";
import { removeLease } from "./lease.mjs";
import { stopRelay } from "./relay.mjs";
import { loadRun, providers, releaseLock, removeRun, runDir, updateRun } from "./runs.mjs";
import { detachSessions } from "./sessions.mjs";
import { disableInstance, removeInstance } from "./settings.mjs";

/** Removes a sandbox's container with its volumes, and verifies that neither is left. */
export function removeContainer(id) {
  const name = containerName(id);
  const removal = docker(["rm", "-f", "-v", name]);
  const left = dockerOk("Looking for the container", ["ps", "-a", "--filter", "name=^/" + name + "$", "--format", "{{.Names}}"]).trim();
  if (left) throw new Error("the container " + name + " was not removed: " + removal.stderr.trim().slice(0, 300));
  const volumes = () => dockerOk("Looking for volumes", ["volume", "ls", "-q", "--filter", "label=" + LABEL + "=" + id]).split("\n").filter(Boolean);
  const found = volumes();
  if (found.length) dockerOk("Removing the volumes of " + name, ["volume", "rm", ...found]);
}

/** Ends the sandbox's provider wrappers: they get a grace period to exit, then SIGTERM, then SIGKILL; verified. */
async function stopProviders(id, home) {
  const grace = setting("GRACE", 10_000);
  for (const signal of [null, "SIGTERM", "SIGKILL"]) {
    if (signal) for (const process of providers(id, home)) signalProcess(process, signal);
    const deadline = Date.now() + (signal === "SIGKILL" ? 2000 : grace);
    while (providers(id, home).length && Date.now() < deadline) await delay(100);
    if (!providers(id, home).length) return;
  }
  throw new Error("provider processes of sandbox " + id + " are still running: PID " + providers(id, home).map(process => process.pid).join(", "));
}

/**
 * The steps of a release, in order. The provider instance is disabled first, so that T3 starts nothing more for it, and
 * removed when every step is done; `remove` (a failed start, which handed its instance to no thread) removes it at once.
 */
function steps(id, { remove, home }) {
  return {
    // Before the provider ends, so that T3 records no provider error on a thread whose turn completed. It is the one step
    // that needs T3.
    sessions: async record => {
      if (remove) return;
      for (const warning of await detachSessions(record)) process.stderr.write("Warning: " + warning + "\n");
    },
    instance: record => (remove ? removeInstance : disableInstance)(record, home),
    providers: () => stopProviders(id, home),
    relay: () => stopRelay(id, home),
    container: () => removeContainer(id),
    data: () => {
      rmSync(runDir(id, home), { recursive: true, force: true });
      removeLease(id, home);
    },
  };
}

/**
 * Runs the steps that are not done yet, under the run's release lock, which the caller holds. The data folder goes only
 * after everything that uses it has ended. Returns the problems; none means the release is complete and nothing of the
 * sandbox is kept. With a problem the run record stays, so that the release can be run again.
 */
async function release(id, options) {
  const { home } = options;
  let record = updateRun(id, "release of sandbox " + id, { state: "ended" }, home);
  const problems = [];
  for (const [name, step] of Object.entries(steps(id, options))) {
    if (record.release?.[name]) continue;
    if (name === "data" && ["providers", "relay", "container"].some(needed => !record.release?.[needed])) continue;
    try { await step(record); }
    catch (error) { problems.push(error.message); continue; }
    record = updateRun(id, "release record of sandbox " + id, current => ({ release: { ...current.release, [name]: now() } }), home);
  }
  if (!problems.length) {
    try {
      removeInstance(record, home);
      removeRun(id, home);
      return problems;
    } catch (error) { problems.push(error.message); }
  }
  updateRun(id, "release record of sandbox " + id, { problems }, home);
  return problems;
}

/** Undoes a start that failed, under the run's release lock. Never throws; the reaper finishes what is left. */
export async function rollBack(id, error, home = bridgeHome()) {
  try {
    await releaseLock(id, "rollback of the start of sandbox " + id, async () => {
      updateRun(id, "rollback record of sandbox " + id, { error: error.message }, home);
      const problems = await release(id, { remove: true, home });
      for (const problem of problems) process.stderr.write("Warning: cleanup of sandbox " + id + ": " + problem + "\n");
    }, home);
  } catch (failure) {
    if (failure.code === "NO_RUN") return; // A stop or the reaper released it meanwhile.
    process.stderr.write("Warning: the start of sandbox " + id + " failed and was not rolled back: " + failure.message + "\n");
  }
}

/** local-sandbox.stop: releases the sandbox; done when it returns state "deleted". One release of a run happens at a time. */
export async function stopRun(input, home = bridgeHome(), waitMs) {
  if (!isObject(input) || typeof input.sandbox !== "string") throw new Error('local-sandbox.stop expects {"sandbox": "<id>"}');
  const id = checkId(input.sandbox);
  loadRun(id, home); // A run this machine knows, before any lock is taken for it.
  return releaseLock(id, "release of sandbox " + id, async () => {
    loadRun(id, home); // Another release may have finished while this one waited for the lock.
    const problems = await release(id, { home });
    if (problems.length) throw new Error("the sandbox " + id + " is not fully released: " + problems.join("; ") + ". Run local-sandbox.stop again");
    return { sandbox: id, state: "deleted" };
  }, home, waitMs);
}
