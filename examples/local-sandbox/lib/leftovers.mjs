// Leftovers: what earlier versions kept for a finished sandbox, and what a release that was cut short left. Each start,
// each stop, each run of the reaper and the plugin.disabled hook remove them.
import { bridgeHome } from "./common.mjs";
import { allRuns, loadRun, RELEASED, removeRun } from "./runs.mjs";
import { removeStaleInstances, settingsPath } from "./settings.mjs";

/** Whether no run record of `id` exists; a record that cannot be read exists. */
function unrecorded(id, home) {
  try { loadRun(id, home); return false; }
  catch (error) { return error.code === "NO_RUN"; }
}

/**
 * Deletes every run record of a finished run with its run folder, then every provider instance this plugin created in this
 * bridge home that has no run record: `start` writes the record first, so a sandbox that exists always has one. Returns how many of each
 * it removed. Never throws: a problem is written to stderr, and the next pass tries again.
 */
export function removeLeftovers(home = bridgeHome()) {
  const removed = { records: 0, entries: 0 };
  const attempt = work => {
    try { work(); }
    catch (error) { process.stderr.write("Warning: leftovers of finished sandboxes were not all removed: " + error.message + "\n"); }
  };
  const finished = allRuns(home).filter(record => RELEASED.has(record.state));
  for (const { sandbox } of finished) attempt(() => { removeRun(sandbox, home); removed.records++; });
  // The settings file of this process's T3, and those the finished runs were started with.
  const files = new Set([settingsPath(), ...finished.map(record => record.settingsPath).filter(path => typeof path === "string")]);
  for (const path of files) attempt(() => { removed.entries += removeStaleInstances(path, id => unrecorded(id, home), home); });
  return removed;
}
