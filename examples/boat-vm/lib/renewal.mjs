// How long a run's VM lives. Every VM starts with 3600 s (`boat new --ttl 3600`). While a T3 thread bound to the run's
// instance is running, the run's relay renews it: once at most `renewBeforeExpiry` seconds are left, `boat extend VM
// --ttl <extendBy>` sets the time left to `extendBy`, never past `maxLifetime` after creation, which bounds the cost.
import { boatSpawn } from "./boat.mjs";
import { bridgeHome } from "./common.mjs";
import { ACTIVE, loadRun, runLock, updateRun } from "./runs.mjs";
import { turnRunning } from "./sessions.mjs";

/** Why the run's VM is not due for renewal at `now` (epoch seconds), or null when it is due, whatever T3 says. */
export function notDue(record, now) {
  const lifetime = record.lifetime;
  if (!ACTIVE.has(record.state) || !lifetime || typeof record.archiveAfter !== "number") return "the run is not active";
  const created = Date.parse(record.created) / 1000;
  if (now - created >= lifetime.maxLifetime) return "the VM reached its maximum lifetime";
  const left = record.archiveAfter - now;
  if (!(left > 0 && left <= lifetime.renewBeforeExpiry)) return "not due";
  return null;
}

function expiryOf(vm, stdout) {
  try {
    const sandbox = JSON.parse(stdout).sandbox;
    if (sandbox.id !== vm) return null;
    const time = Date.parse(sandbox.archiveAfter);
    return Number.isFinite(time) ? time / 1000 : null;
  } catch { return null; }
}

/**
 * One renewal check of run `vm`: returns {renewed, reason}. `onChild(child)` is told the `boat extend` process, so a
 * stopping relay can end it.
 */
export async function checkRenewal(vm, { home = bridgeHome(), now = Date.now() / 1000, onChild } = {}) {
  const record = loadRun(vm, home);
  const reason = notDue(record, now);
  if (reason) return { renewed: false, reason };
  const running = await turnRunning(record.instance, record.settingsPath);
  if (running !== true) return { renewed: false, reason: running === false ? "no bound thread is running" : "the turn status is unknown" };
  // Started under the run lock that retirement takes, so a retirement either ends the run first or comes after.
  const child = runLock(vm, "VM renewal of run " + vm, () => {
    const current = loadRun(vm, home);
    if (notDue(current, now)) return null;
    return boatSpawn(["extend", vm, "--ttl", String(current.lifetime.extendBy), "--json"], { stdio: ["ignore", "pipe", "ignore"] });
  }, home);
  if (!child) return { renewed: false, reason: "no longer due" };
  onChild?.(child);
  let out = "";
  child.stdout.on("data", data => { out += data; });
  const status = await new Promise(resolve => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", code => { clearTimeout(timer); resolve(code); });
  });
  if (status !== 0) return { renewed: false, reason: "boat extend " + (status === null ? "did not answer" : "exited with status " + status) };
  const expiry = expiryOf(vm, out) ?? now + record.lifetime.extendBy;
  updateRun(vm, "VM renewal record of run " + vm, current => ACTIVE.has(current.state) ? { archiveAfter: expiry } : {}, home);
  return { renewed: true, reason: "extended by " + record.lifetime.extendBy + " s", expiry };
}
