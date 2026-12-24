// local-sandbox.list: every sandbox run this machine recorded.
import { readLease } from "./lease.mjs";
import { allRuns } from "./runs.mjs";

export function listRuns(home) {
  return allRuns(home).map(record => {
    const lease = readLease(record.sandbox, home);
    return {
      sandbox: record.sandbox,
      state: record.state ?? null,
      providerInstanceId: record.instance ?? null,
      model: record.model ?? null,
      created: record.created ?? null,
      deadline: lease ? new Date(lease.deadline * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") : null,
      ...(record.problems?.length ? { problems: record.problems } : {}),
    };
  });
}
