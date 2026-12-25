// boat-vm.list: every run that exists: one that is starting or running, or whose release has not finished.
import { allRuns, RELEASED } from "./runs.mjs";

/** A deletion as one word: "-" (none requested), "<status>:<operation>", "deleted:<operation>" or "deleted:vm-absent". */
function deletionSummary(deletion) {
  if (!deletion) return null;
  if (deletion.status === "confirmed") return "deleted:" + (deletion.operation ?? "vm-absent");
  return deletion.status + (deletion.operation ? ":" + deletion.operation : "");
}

export function listRuns(home) {
  return allRuns(home).filter(record => !RELEASED.has(record.state)).map(record => ({
    vm: record.vm,
    state: record.state ?? null,
    providerInstanceId: record.instance ?? null,
    model: record.model ?? null,
    created: record.created ?? null,
    retirement: record.retirement?.status ?? null,
    deletion: deletionSummary(record.deletion),
  }));
}
