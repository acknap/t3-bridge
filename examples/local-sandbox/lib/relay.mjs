// Control of a run's relay (bin/sandbox-relay.mjs) from the other programs: start it, ask it, stop it.
import { spawn } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, delay, identity, sameProcess, setting, signalProcess, writeAtomic } from "./common.mjs";
import { ACTIVE, loadRun, runDir, runLock } from "./runs.mjs";

const RELAY = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "sandbox-relay.mjs");
/** The relay's control socket, for this machine only, and the socket the sandbox reaches it on. */
export const socketPath = (id, home) => join(runDir(id, home), "control.sock");
export const sandboxSocket = (id, home) => join(runDir(id, home), "sock", "relay.sock");
const pidPath = (id, home) => join(runDir(id, home), "relay.pid");

/** Sends one control request to the run's relay; resolves with its reply, or null when no relay answers. */
export function callRelay(id, request, timeoutMs = 10_000, home) {
  return new Promise(resolve => {
    let socket;
    try { socket = connect(socketPath(id, home)); } catch { resolve(null); return; }
    let data = "";
    const done = value => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on("error", () => done(null));
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", chunk => {
      data += chunk;
      const at = data.indexOf("\n");
      if (at < 0) return;
      try { done(JSON.parse(data.slice(0, at))); } catch { done(null); }
    });
    socket.on("end", () => done(null));
  });
}

export function recordedRelay(id, home) {
  try { return JSON.parse(readFileSync(pidPath(id, home), "utf8")); }
  catch { return null; }
}

export function recordRelay(id, pid, home) {
  const process = identity(pid);
  if (process) writeAtomic(pidPath(id, home), JSON.stringify(process) + "\n");
}

/**
 * Makes sure the run's relay runs: starts it detached (its own session, no shared output) when none answers. It is
 * started under the run lock and only while the run is starting or active, so a retirement never misses it.
 */
export async function ensureRelay(id, { home = bridgeHome(), waitMs = setting("RELAY_WAIT", 30_000), cancelled } = {}) {
  let reply = await callRelay(id, { op: "ping" }, 2000, home);
  if (reply?.ok) return reply;
  const started = runLock(id, "relay start of sandbox " + id, () => {
    if (!ACTIVE.has(loadRun(id, home).state)) throw new Error("the sandbox " + id + " has ended; its relay is not started");
    const recorded = recordedRelay(id, home);
    if (sameProcess(recorded)) return { recorded, child: null };
    const child = spawn(process.execPath, [RELAY, id], {
      detached: true, stdio: "ignore", cwd: "/", env: { ...process.env, T3_BRIDGE_HOME: home },
    });
    child.unref();
    recordRelay(id, child.pid, home);
    return { recorded: identity(child.pid), child };
  }, home);
  let exited = false;
  started.child?.once("exit", () => { exited = true; });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (cancelled?.()) throw new Error("the provider was stopped while the relay of sandbox " + id + " was starting");
    reply = await callRelay(id, { op: "ping" }, 1000, home);
    if (reply?.ok) return reply;
    if (started.child ? exited : !sameProcess(started.recorded)) {
      throw new Error("The relay of sandbox " + id + " exited before it answered; see " + join(runDir(id, home), "relay.log"));
    }
    await delay(100);
  }
  throw new Error("The relay of sandbox " + id + " did not answer within " + waitMs + " ms; see " + join(runDir(id, home), "relay.log"));
}

/** Stops the run's relay and verifies that it has stopped: its recorded process is gone and nothing answers its socket. */
export async function stopRelay(id, home = bridgeHome(), waitMs = 10_000) {
  const process = recordedRelay(id, home);
  if (process) signalProcess(process, "SIGTERM");
  const deadline = Date.now() + waitMs;
  for (;;) {
    const running = sameProcess(process);
    const answering = (await callRelay(id, { op: "ping" }, 1000, home)) !== null;
    if (!running && !answering) {
      try { unlinkSync(pidPath(id, home)); } catch {}
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("the relay of sandbox " + id + " is still running" + (running ? " (PID " + process.pid + ")" : " and answers on its control socket"));
    }
    await delay(200);
  }
}
