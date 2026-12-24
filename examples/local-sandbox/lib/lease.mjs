// The lease of a sandbox: $T3_BRIDGE_HOME/data/local-sandbox/leases/<id>.json holds {createdAt, deadline} in epoch
// seconds. It is written before the container is created; the sandbox cannot see it. The reaper releases a sandbox whose
// deadline has passed or whose lease record is missing.
import { unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkId, dataDir, ensureDir, isObject, readJson, writeAtomic } from "./common.mjs";
import { ACTIVE, loadRun, runLock } from "./runs.mjs";
import { turnRunning } from "./sessions.mjs";

export const leasePath = (id, home) => join(dataDir(home), "leases", checkId(id) + ".json");

export function writeLease(id, lease, home) {
  ensureDir(dirname(leasePath(id, home)));
  writeAtomic(leasePath(id, home), JSON.stringify(lease) + "\n");
}

/** The lease record, or null when it is missing or unreadable. */
export function readLease(id, home) {
  try {
    const lease = readJson(leasePath(id, home));
    return isObject(lease) && Number.isFinite(lease.createdAt) && Number.isFinite(lease.deadline) ? lease : null;
  } catch {
    return null;
  }
}

export function removeLease(id, home) {
  try { unlinkSync(leasePath(id, home)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

/** Why the lease of the run `record` is not extended at `now` (epoch seconds), or null when it is due, whatever T3 says. */
function notDue(record, lease, now) {
  if (!ACTIVE.has(record.state)) return "the sandbox is not active";
  if (!lease) return "the lease record is missing";
  const { leaseSeconds, renewBelowSeconds, maxLifetimeSeconds } = record.lease;
  if (now >= lease.deadline) return "the deadline has passed";
  if (lease.deadline - now > renewBelowSeconds) return "not due";
  if (now + leaseSeconds > lease.createdAt + maxLifetimeSeconds) return "an extension would pass the maximum lifetime";
  return null;
}

/**
 * One renewal check of sandbox `id`: when renewBelowSeconds or less remain and a T3 thread bound to its instance is
 * running, the deadline becomes leaseSeconds from now. A renewal is not made when it would end later than
 * maxLifetimeSeconds after the sandbox's creation.
 * Returns {renewed, deadline} or {renewed: false, reason}.
 */
export async function renewLease(id, { home, now = Date.now() / 1000 } = {}) {
  const record = loadRun(id, home);
  const reason = notDue(record, readLease(id, home), now);
  if (reason) return { renewed: false, reason };
  const running = await turnRunning(record.instance, record.settingsPath);
  if (running !== true) return { renewed: false, reason: running === false ? "no bound thread is running" : "the status of its threads is unknown" };
  // Under the run lock that a release takes first, so a lease is never written for a sandbox that is being released.
  return runLock(id, "lease renewal of sandbox " + id, () => {
    const lease = readLease(id, home);
    const late = notDue(loadRun(id, home), lease, now);
    if (late) return { renewed: false, reason: late };
    const deadline = now + record.lease.leaseSeconds;
    writeLease(id, { createdAt: lease.createdAt, deadline }, home);
    return { renewed: true, deadline };
  }, home);
}
