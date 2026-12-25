// Releasing a run: its retirement on this machine (it starts nothing more, its T3 sessions are detached, its provider
// instance is disabled, its provider processes and relay end, each verified), and the deletion of its VM, confirmed by
// Boat. Both are recorded in the run record, each step's outcome before the next, so a release can always be resumed.
// A release that has completed both deletes the provider instance, the run folder and, last of all, the run record:
// nothing is kept for a finished run.
import { boat } from "./boat.mjs";
import { bridgeHome, checkVm, delay, isObject, now, setting, signalProcess } from "./common.mjs";
import { stopRelay } from "./relay.mjs";
import { loadRun, providers, releaseLock, removeRun, updateRun } from "./runs.mjs";
import { detachSessions } from "./sessions.mjs";
import { disableInstance, removeInstance } from "./settings.mjs";

const OPERATION = /^bdop_[a-zA-Z0-9]+$/;
const PENDING = new Set(["pending", "processing", "unconfirmed"]);

const save = (vm, purpose, changes, home) => updateRun(vm, purpose, changes, home);

/** Ends the run's provider processes: they get a grace period to exit, then SIGTERM, then SIGKILL; verified. */
export async function stopProviders(vm, home) {
  const grace = setting("GRACE", 15_000);
  for (const signal of [null, "SIGTERM", "SIGKILL"]) {
    if (signal) for (const process of providers(vm, home)) signalProcess(process, signal);
    const deadline = Date.now() + (signal === "SIGKILL" ? 2000 : grace);
    while (providers(vm, home).length && Date.now() < deadline) await delay(100);
    if (!providers(vm, home).length) return;
  }
  throw new Error("provider processes of " + vm + " are still running: PID " + providers(vm, home).map(process => process.pid).join(", "));
}

/**
 * The run's retirement on this machine. Every step is attempted even when an earlier one fails; the outcome is
 * recorded as `retirement` ({status: done | failed, at, problems}). `remove` (a failed start) removes the provider
 * instance instead of disabling it; `detach` detaches the run's T3 sessions first and returns warnings.
 */
export async function endRun(vm, { remove = false, detach, home = bridgeHome() } = {}) {
  const problems = [];
  const record = save(vm, "retirement of run " + vm, current => ({ state: "ended", ended: current.ended ?? now() }), home);
  if (detach) {
    try {
      for (const warning of await detach(record)) process.stderr.write("Warning: " + warning + "\n");
    } catch (error) {
      process.stderr.write("Warning: T3 sessions of " + record.instance + " were not detached: " + error.message + "\n");
    }
  }
  const steps = [
    () => (remove ? removeInstance : disableInstance)(record, home),
    () => stopProviders(vm, home),
    () => stopRelay(vm, home),
  ];
  for (const step of steps) {
    try { await step(); }
    catch (error) { problems.push(error.message); }
  }
  save(vm, "retirement record of run " + vm, { retirement: { status: problems.length ? "failed" : "done", at: now(), problems } }, home);
  return problems;
}

/** The deletion operation Boat reports in `stdout` for `vm` (and `operation`, when given): {id, status}; null otherwise. */
function reported(stdout, vm, operation) {
  try {
    const op = JSON.parse(stdout.toString("utf8")).operation;
    if (op.targetId !== vm || op.kind !== "sandbox" || typeof op.id !== "string" || !OPERATION.test(op.id)) return null;
    if (operation && op.id !== operation) return null;
    return { id: op.id, status: op.status };
  } catch {
    return null;
  }
}

/** Boat's answer about `vm`: true when it reports no such VM (404), false when it shows it, null otherwise. */
export function vmAbsent(vm) {
  const result = boat(["info", vm, "--json"], { timeout: 30_000 });
  let answer;
  try { answer = JSON.parse(result.stdout.toString("utf8")); } catch { return null; }
  if (!isObject(answer)) return null;
  if (result.status === 0) return answer.sandbox?.id === vm ? false : null;
  return answer.status === 404 && answer.code === "not_found" ? true : null;
}

function absentAnswer(stdout) {
  try {
    const answer = JSON.parse(stdout.toString("utf8"));
    return answer?.status === 404 && answer?.code === "not_found";
  } catch {
    return false;
  }
}

/**
 * Deletes the run's VM and waits until Boat confirms it; records every step in `deletion` ({status, operation, at,
 * previous, error?, evidence?}). A recorded operation is always resumed by its ID, so a confirmed deletion is never
 * requested again; a new request is made only when none was made, or Boat reported the last one `failed`. A request
 * whose operation ID is unknown is confirmed only by Boat reporting the VM gone. A VM Boat reports absent counts as
 * deleted. Throws when the deletion is not confirmed; the record then says how far it got.
 */
export async function confirmDeletion(vm, home = bridgeHome()) {
  const record = loadRun(vm, home);
  const deletion = isObject(record.deletion) ? record.deletion : null;
  if (deletion?.status === "confirmed") return deletion;
  const previous = Array.isArray(deletion?.previous) ? [...deletion.previous] : [];
  const put = fields => save(vm, "deletion record of run " + vm, { deletion: { previous, at: now(), ...fields } }, home).deletion;
  const confirmed = operation => put({ status: "confirmed", operation, evidence: operation ? "operation" : "absent" });
  const deadline = Date.now() + setting("DELETE_WAIT", 90_000);
  const poll = setting("POLL", 2000);

  /** Waits for operation `id`: returns "completed" or "failed"; throws when it stays pending or is unknown. */
  const follow = async (id, status) => {
    for (;;) {
      if (status === "completed" || status === "failed") {
        put({ status, operation: id });
        return status;
      }
      if (!PENDING.has(status)) {
        put({ status: "unknown", operation: id });
        throw new Error("The outcome of deletion " + id + " of " + vm + " is unknown (Boat reports a status that is neither completed, failed nor pending), so no new deletion is requested. Check: boat deletion status " + id);
      }
      put({ status, operation: id });
      if (Date.now() >= deadline) throw new Error("Deletion " + id + " of " + vm + " is still " + status + ". Run boat-vm.stop again to resume it; check: boat deletion status " + id);
      await delay(poll);
      const result = boat(["deletion", "status", id, "--json"], { timeout: 30_000 });
      const answer = result.status === 0 ? reported(result.stdout, vm, id) : null;
      status = answer ? answer.status : "unconfirmed";
    }
  };

  if (deletion?.operation && OPERATION.test(deletion.operation)) {
    const result = boat(["deletion", "status", deletion.operation, "--json"], { timeout: 30_000 });
    const answer = result.status === 0 ? reported(result.stdout, vm, deletion.operation) : null;
    if ((await follow(deletion.operation, answer ? answer.status : "unconfirmed")) === "completed") return confirmed(deletion.operation);
    previous.push(deletion.operation);
  } else if (deletion?.status === "requested") {
    const absent = vmAbsent(vm);
    if (absent) return confirmed(null);
    throw new Error("A deletion of " + vm + " was requested, but Boat never named its operation and " +
      (absent === false ? "still shows the VM" : "gave no answer about the VM") + ", so no second deletion is requested. Check " + vm + " in Boat, then run boat-vm.stop again");
  }
  put({ status: "requested", operation: null });
  const result = boat(["delete", "--yes", vm, "--json"], { timeout: 60_000 });
  const answer = result.status === 0 ? reported(result.stdout, vm) : null;
  if (!answer) {
    if (absentAnswer(result.stdout) && vmAbsent(vm)) return confirmed(null);
    put({ status: "requested", operation: null, error: "Boat did not answer the deletion request" });
    throw new Error("Boat did not answer the deletion request for " + vm + ". Run boat-vm.stop again");
  }
  // A failed operation stays recorded as the deletion's operation; the next stop moves it to `previous` and asks again.
  if ((await follow(answer.id, answer.status)) === "completed") return confirmed(answer.id);
  throw new Error("Boat reports that deletion " + answer.id + " of " + vm + " failed. Run boat-vm.stop again to request a new one");
}

/** Ends a completed release: deletes the run's provider instance, its folder and its record. */
function finish(record, home) {
  removeInstance(record, home);
  removeRun(record.vm, home);
}

/**
 * Undoes a start that failed after its VM was created: the instance is removed, the relay stopped and the VM deleted,
 * under the run's release lock. Never throws; what is left is recorded for boat-vm.stop.
 */
export async function rollBack(vm, error, home = bridgeHome()) {
  try {
    await releaseLock(vm, "rollback of the start of run " + vm, async () => {
      const record = save(vm, "rollback record of run " + vm, { rollback: { at: now(), error: error.message } }, home);
      const problems = await endRun(vm, { remove: true, home });
      let deleted = false;
      try {
        await confirmDeletion(vm, home);
        deleted = true;
      } catch (failure) {
        process.stderr.write("Warning: the deletion of " + vm + " is not confirmed (" + failure.message + "). Run: t3-bridge call boat-vm.stop '{\"vm\":\"" + vm + "\"}'\n");
      }
      for (const problem of problems) process.stderr.write("Warning: cleanup of " + vm + ": " + problem + "\n");
      if (deleted && !problems.length) finish(record, home);
    }, home);
  } catch (failure) {
    if (failure.code === "NO_RUN") return; // A stop released it meanwhile.
    process.stderr.write("Warning: the start of " + vm + " failed and was not rolled back: " + failure.message + "\n");
  }
}

/** A run's state as boat-vm.stop reports it. */
function summary(record) {
  const deletion = record.deletion;
  return {
    vm: record.vm, state: record.state, retirement: record.retirement?.status ?? null,
    deletion: !deletion ? null : deletion.status === "confirmed" ? "deleted:" + (deletion.operation ?? "vm-absent") : deletion.status + (deletion.operation ? ":" + deletion.operation : ""),
  };
}

/**
 * boat-vm.stop: releases run `vm`. Its retirement and its VM deletion are recorded separately and each is attempted even
 * when the other fails; running stop again finishes only what is left. One release of a run happens at a time.
 */
export async function stopRun(input, home = bridgeHome()) {
  const vm = isObject(input) && typeof input.vm === "string" ? checkVm(input.vm) : (() => { throw new Error('boat-vm.stop expects {"vm": "<vm id>"}'); })();
  loadRun(vm, home); // A run this machine knows, before any lock is taken for it.
  return releaseLock(vm, "release of run " + vm, async () => {
    let record = loadRun(vm, home); // Another release may have finished while this one waited for the lock.
    let problems = [];
    if (record.retirement?.status !== "done" || record.state !== "ended") problems = await endRun(vm, { detach: detachSessions, home });
    let deletionError = null;
    try { await confirmDeletion(vm, home); }
    catch (error) { deletionError = error; }
    record = loadRun(vm, home);
    if (record.retirement?.status === "done" && record.deletion?.status === "confirmed") {
      try { finish(record, home); }
      catch (error) { throw new Error(vm + " is not fully released; " + error.message + ". Run boat-vm.stop again"); }
      return summary({ ...record, state: "deleted" });
    }
    const left = [...(deletionError ? ["the deletion of the VM is not confirmed: " + deletionError.message] : []),
      ...(record.retirement?.status !== "done" ? ["its retirement on this machine is incomplete: " + (problems.length ? problems : record.retirement?.problems ?? []).join("; ")] : [])];
    throw new Error(vm + " is not fully released; " + left.join("; ") + ". Run boat-vm.stop again");
  }, home);
}
