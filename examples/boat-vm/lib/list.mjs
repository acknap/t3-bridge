// boat-vm.list: every run this machine recorded.
import { allRuns } from "./runs.mjs";

/** A deletion as one word: "-" (none requested), "<status>:<operation>", "deleted:<operation>" or "deleted:vm-absent". */
function deletionSummary(deletion) {
  if (!deletion) return null;
  if (deletion.status === "confirmed") return "deleted:" + (deletion.operation ?? "vm-absent");
  return deletion.status + (deletion.operation ? ":" + deletion.operation : "");
}

export function listRuns(home) {
  return allRuns(home).map(record => ({
    vm: record.vm,
    state: record.state ?? null,
    providerInstanceId: record.instance ?? null,
    model: record.model ?? null,
    created: record.created ?? null,
    retirement: record.retirement?.status ?? null,
    deletion: deletionSummary(record.deletion),
  }));
}
