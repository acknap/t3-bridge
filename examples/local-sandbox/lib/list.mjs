// local-sandbox.list: every sandbox that exists: one that is starting or running, or whose release has not finished.
import { isoSeconds } from "./common.mjs";
import { readLease } from "./lease.mjs";
import { allRuns, RELEASED } from "./runs.mjs";

export function listRuns(home) {
  return allRuns(home).filter(record => !RELEASED.has(record.state)).map(record => {
    const lease = readLease(record.sandbox, home);
    return {
      sandbox: record.sandbox,
      state: record.state ?? null,
      providerInstanceId: record.instance ?? null,
      model: record.model ?? null,
      created: record.created ?? null,
      deadline: lease ? isoSeconds(lease.deadline) : null,
      ...(record.problems?.length ? { problems: record.problems } : {}),
    };
  });
}
