// The usage source: the running sandboxes and the time left on their leases, in the quota format T3 reads over HTTP and
// shows under Usage → Limits. bin/sandbox-usage.mjs serves it.
import { instanceId, isoSeconds } from "./common.mjs";
import { readLease } from "./lease.mjs";
import { ACTIVE, allRuns } from "./runs.mjs";

function account({ sandbox, model, lease: { leaseSeconds } }, deadline, now) {
  const used = 100 * (1 - (deadline - now) / leaseSeconds);
  return {
    id: sandbox,
    label: sandbox + " · " + model,
    providerInstanceId: instanceId(sandbox),
    windows: [{ id: "lease", kind: "other", label: "Lease", usedPercent: Math.min(100, Math.max(0, used)), resetsAt: isoSeconds(deadline) }],
  };
}

/** T3's quota response at `now` (epoch seconds): one account for each starting or active sandbox that has a lease, the earliest deadline first. */
export function usageResponse(home, now = Date.now() / 1000) {
  const accounts = allRuns(home)
    .filter(record => ACTIVE.has(record.state))
    .map(record => ({ record, lease: readLease(record.sandbox, home) }))
    .filter(({ lease }) => lease)
    .sort((a, b) => a.lease.deadline - b.lease.deadline)
    .map(({ record, lease }) => account(record, lease.deadline, now));
  return { version: 1, accounts };
}
