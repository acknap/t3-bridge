#!/usr/bin/env node
// The reaper: t3-sandbox-reaper.timer starts it every 60 s as the user who installed it. It releases, as
// local-sandbox.stop does, every sandbox whose deadline has passed, whose lease record is missing or whose container is
// not running, finishes releases that failed, and removes a sandbox's container that no run record names. Before that it
// removes the leftovers of finished sandboxes. It leaves a run that `start` is still creating alone until its deadline.
// It prints one line for each sandbox it acts on. Whatever came of that, it then writes the status file of the page.
import { bridgeHome, SANDBOX_ID } from "../lib/common.mjs";
import { LABEL } from "../lib/container.mjs";
import { dockerOk } from "../lib/engine.mjs";
import { readLease } from "../lib/lease.mjs";
import { removeLeftovers } from "../lib/leftovers.mjs";
import { tryWriteStatus } from "../lib/page.mjs";
import { removeContainer, stopRun } from "../lib/release.mjs";
import { allRuns, loadRun, RELEASED } from "../lib/runs.mjs";

process.umask(0o077);
const home = bridgeHome();
/** A release that another process is doing is left to it. */
const LOCK_WAIT = 500;

/** Why the run `record` has to be released, or null. */
function reason(record, running) {
  if (record.state !== "starting" && record.state !== "active") return "its release is not complete";
  const lease = readLease(record.sandbox, home);
  if (!lease) return "its lease record is missing";
  if (lease.deadline <= Date.now() / 1000) return "its lease has expired";
  return record.state === "active" && !running.has(record.sandbox) ? "its container is not running" : null;
}

let failed = false;
async function act(id, why, work) {
  try {
    await work();
    console.log(id + " released: " + why);
  } catch (error) {
    if (error.code === "LOCKED" || error.code === "NO_RUN") return; // Another process is releasing it, or has.
    failed = true;
    console.error(id + " not released (" + why + "): " + error.message);
  }
}

async function sweep() {
  removeLeftovers(home);

  // The records are read before the containers: a run recorded as active then already had a running container.
  const runs = allRuns(home).filter(record => !RELEASED.has(record.state));
  const containers = dockerOk("Listing the sandboxes", ["ps", "-a", "--filter", "label=" + LABEL, "--format", '{{.Label "' + LABEL + '"}} {{.State}}'])
    .split("\n").filter(Boolean).map(line => line.split(" "));
  const running = new Set(containers.filter(([, state]) => state === "running").map(([id]) => id));
  const due = runs.map(record => [record.sandbox, reason(record, running)]).filter(([, why]) => why);
  await Promise.all(due.map(([id, why]) => act(id, why, () => stopRun({ sandbox: id }, home, LOCK_WAIT))));

  const handled = new Set(due.map(([id]) => id));
  for (const [id] of containers.filter(([id]) => SANDBOX_ID.test(id) && !handled.has(id))) {
    // Read now, not from the list above: a start may have recorded its run since.
    let known = true;
    try { known = !RELEASED.has(loadRun(id, home).state); }
    catch (error) { known = error.code !== "NO_RUN"; }
    if (!known) await act(id, "no active run names its container", async () => removeContainer(id));
  }
}

try { await sweep(); }
finally { await tryWriteStatus(home); }
process.exitCode = failed ? 1 : 0;
