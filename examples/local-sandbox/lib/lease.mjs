// The lease of a sandbox: $T3_BRIDGE_HOME/data/local-sandbox/leases/<id>.json holds {createdAt, deadline} in epoch
// seconds. It is written before the container is created; the sandbox cannot see it. The reaper releases a sandbox whose
// deadline has passed or whose lease record is missing.
import { unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkId, dataDir, ensureDir, isObject, readJson, writeAtomic } from "./common.mjs";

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
