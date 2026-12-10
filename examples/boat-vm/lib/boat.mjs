// Every call of the `boat` CLI. Each runs with BOAT_NO_UPDATE=1, so the CLI never updates itself in the middle of a run.
import { spawn, spawnSync } from "node:child_process";
import { checkVm, isObject, setting, sleep, VM_ID } from "./common.mjs";

export const boatEnv = (env = process.env) => ({ ...env, BOAT_NO_UPDATE: "1" });

/** Runs `boat args`; returns {status, stdout, stderr} (stdout and stderr as Buffers). Never throws for a non-zero exit. */
export function boat(args, { input, timeout = 120_000 } = {}) {
  const result = spawnSync("boat", args, {
    env: boatEnv(), input, timeout, maxBuffer: 64 << 20, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (result.error && result.error.code === "ENOENT") throw new Error("The boat CLI is not on PATH");
  return { status: result.error ? null : result.status, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0), error: result.error };
}

/** Starts `boat args` as a child process with the same environment. */
export function boatSpawn(args, options = {}) {
  return spawn("boat", args, { ...options, env: boatEnv(options.env) });
}

/**
 * Runs `command` on the VM with `boat ssh`; throws (with Boat's stderr, which never holds a secret of ours) on failure.
 * `what` names the step for the message.
 */
export function remote(vm, command, { input, timeout = 300_000, what = "a command" } = {}) {
  const result = boat(["ssh", checkVm(vm), command], { input, timeout });
  if (result.status !== 0) {
    const detail = result.stderr.toString("utf8").trim().split("\n").slice(-3).join(" / ").slice(0, 400);
    throw Object.assign(new Error(what + " on " + vm + " failed" + (result.status === null ? " (no answer in time)" : " with exit status " + result.status) + (detail ? ": " + detail : "")), { status: result.status });
  }
  return result;
}

function lines(buffer) {
  return buffer.toString("utf8").split("\n").flatMap(line => {
    try { return [JSON.parse(line)]; }
    catch { return []; }
  });
}

/** The ID of the one VM named `name` in `boat list --json`; retried a few times, since Boat may list it late. */
export function findByName(name) {
  const deadline = Date.now() + setting("LOOKUP_WAIT", 7_000);
  for (let attempt = 0; ; attempt++) {
    const result = boat(["list", "--json"], { timeout: 60_000 });
    try {
      const ids = JSON.parse(result.stdout.toString("utf8")).sandboxes.filter(vm => vm?.name === name).map(vm => vm.id);
      if (ids.length === 1 && VM_ID.test(ids[0])) return ids[0];
      if (ids.length > 1) break;
    } catch {}
    if (Date.now() >= deadline) break;
    sleep(Math.min(1000 * 2 ** attempt, Math.max(0, deadline - Date.now())));
  }
  throw new Error("Boat did not report which VM it created: check Boat for a VM named " + name + " and delete it with boat delete --yes <id>");
}

/**
 * Creates a VM: returns {vm, failure}. `boat new` gets at most 360 s, so a start with its later waits (tunnel 45 s,
 * readiness 120 s) and its rollback stays within the command's 600 s timeout. The ID comes from Boat's events even when `boat new` exits non-zero after it
 * created the VM, else from a lookup by name; `failure` is the error to raise once that VM has been dealt with.
 */
export function createVm(name, environment) {
  const result = boat(["new", "--json", "--type", "small", "--ttl", "3600", "--no-snapshots", "--name", name, "--environment", environment], { timeout: 360_000 });
  let vm = null;
  for (const event of lines(result.stdout)) {
    if (isObject(event) && (event.event === "created" || event.event === "ready") && typeof event.id === "string" && VM_ID.test(event.id)) vm = event.id;
  }
  vm ??= findByName(name);
  if (result.status !== 0) {
    const detail = result.stderr.toString("utf8").trim().split("\n").slice(-2).join(" / ").slice(0, 300);
    return { vm, failure: new Error("boat new failed" + (result.status === null ? " (no answer in time)" : " with exit status " + result.status) + (detail ? ": " + detail : "")) };
  }
  return { vm, failure: null };
}
