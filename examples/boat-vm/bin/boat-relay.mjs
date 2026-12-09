#!/usr/bin/env node
// The relay of one boat-vm run, started detached by `start` or by the run's first provider process:
//   boat-relay.mjs <vm>      (with T3_BRIDGE_HOME set)
// It holds the run's only reverse forward (`boat forward --reverse`): the VM's port remotePort reaches a loopback proxy
// here that accepts only /mcp. It stops by itself once the run is no longer starting or active, or on SIGTERM.
import { appendFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { join } from "node:path";
import { boatSpawn } from "../lib/boat.mjs";
import { bridgeHome, identity, sameProcess } from "../lib/common.mjs";
import { OPAQUE } from "../lib/frames.mjs";
import { recordRelay, socketPath } from "../lib/relay.mjs";
import { ACTIVE, loadRun, runDir } from "../lib/runs.mjs";

process.umask(0o077);
const vm = process.argv[2];
const home = bridgeHome();
const folder = runDir(vm, home);
const log = message => {
  try { appendFileSync(join(folder, "relay.log"), new Date().toISOString() + " " + message + "\n"); } catch {}
};

let record = loadRun(vm, home);
let stopping = false;
let forward = null;
let timer = null;

/**
 * Opaque credentials of the run's live provider processes, each mapped to that process's T3 token. An owner is a
 * process incarnation: a credential dies with its process, and a later process that reuses the PID never inherits it.
 * The control socket is 0600 in the run's 0700 folder, so only this user's processes register.
 */
const credentials = new Map(); // opaque -> {token, owner}
const ownerKey = owner => owner.pid + ":" + owner.start + ":" + owner.boot;

function register(pid, mapping) {
  const owner = identity(pid);
  if (!owner || typeof mapping !== "object" || mapping === null || Array.isArray(mapping) || !Object.keys(mapping).length) return false;
  for (const [opaque, token] of Object.entries(mapping)) {
    if (!OPAQUE.test(opaque) || typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token) || OPAQUE.test(token)) return false;
    const current = credentials.get(opaque);
    if (current && ownerKey(current.owner) !== ownerKey(owner)) return false;
  }
  for (const [opaque, token] of Object.entries(mapping)) credentials.set(opaque, { token, owner, sessions: new Map() });
  return true;
}

function releaseOwner(pid) {
  const owner = identity(pid);
  for (const [opaque, entry] of credentials) {
    if (entry.owner.pid === pid && (!owner || ownerKey(entry.owner) === ownerKey(owner))) credentials.delete(opaque);
  }
}

/** The entry of a credential whose owner still runs; an exited owner's credentials are revoked at once. */
function live(opaque) {
  const entry = credentials.get(opaque);
  if (!entry) return null;
  if (sameProcess(entry.owner)) return entry;
  for (const [key, other] of credentials) if (ownerKey(other.owner) === ownerKey(entry.owner)) credentials.delete(key);
  return null;
}

function prune() {
  for (const opaque of [...credentials.keys()]) live(opaque);
}

function deny(response, status) {
  response.writeHead(status, { "content-length": 0 });
  response.end();
}

const proxy = createServer((request, response) => {
  request.resume();
  if (request.url !== "/mcp") return deny(response, 404);
  deny(response, 403);
});

const control = createSocketServer(socket => {
  let data = "";
  socket.on("error", () => {});
  socket.on("data", chunk => {
    data += chunk;
    let at;
    while ((at = data.indexOf("\n")) >= 0) {
      const line = data.slice(0, at);
      data = data.slice(at + 1);
      let reply = { ok: false };
      try {
        const message = JSON.parse(line);
        if (message?.op === "ping") reply = { ok: true, port: proxy.address().port };
        else if (message?.op === "register" && Number.isSafeInteger(message.owner) && register(message.owner, message.credentials)) reply = { ok: true };
        else if (message?.op === "release" && Number.isSafeInteger(message.owner)) { releaseOwner(message.owner); reply = { ok: true }; }
      } catch {}
      socket.write(JSON.stringify(reply) + "\n");
    }
  });
});

function startForward() {
  const port = proxy.address().port;
  forward = boatSpawn(["forward", vm, "--reverse", "--json", "--bind", "127.0.0.1", "--local", String(record.remotePort), "--remote", String(port)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  forward.on("error", () => {});
  let rest = "";
  forward.stdout.on("data", chunk => {
    rest += chunk;
    let at;
    while ((at = rest.indexOf("\n")) >= 0) {
      let event = null;
      try { event = JSON.parse(rest.slice(0, at)); } catch {}
      rest = rest.slice(at + 1);
      if (event?.event !== "forward") continue;
      // With --reverse, Boat reports the VM's port as sandboxPort and this machine's as localPort.
      if ((event.id ?? vm) === vm && event.sandboxPort === record.remotePort && event.localPort === port) {
        log("reverse forward ready: VM 127.0.0.1:" + record.remotePort + " -> relay");
      } else {
        log("reverse forward refused: Boat reported other ports than the run's; relay stops");
        stop();
      }
    }
  });
  log("reverse forward started: VM 127.0.0.1:" + record.remotePort + " -> relay");
}

function tick() {
  try { record = loadRun(vm, home); } catch { record = { state: "unknown" }; }
  if (!ACTIVE.has(record.state)) return stop();
  prune();
  if (!forward || forward.exitCode !== null || forward.signalCode !== null) {
    if (forward) log("reverse forward exited with status " + (forward.exitCode ?? forward.signalCode) + "; restarting");
    startForward();
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  const finish = () => {
    proxy.closeAllConnections?.();
    proxy.close();
    control.close();
    try { unlinkSync(socketPath(vm, home)); } catch {}
    log("relay stopped");
    process.exit(0);
  };
  if (forward && forward.exitCode === null && forward.signalCode === null) {
    const kill = setTimeout(() => forward.kill("SIGKILL"), 5000);
    forward.once("exit", () => { clearTimeout(kill); finish(); });
    forward.kill("SIGTERM");
  } else finish();
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", () => {});

recordRelay(vm, process.pid, home);
try { unlinkSync(socketPath(vm, home)); } catch (error) {
  if (error.code !== "ENOENT") { log("relay cannot use its control socket: " + error.code); process.exit(1); }
}
proxy.listen(0, "127.0.0.1", () => {
  control.listen(socketPath(vm, home), () => {
    log("relay ready");
    tick();
    timer = setInterval(tick, 2000);
  });
});
control.on("error", error => { log("relay control socket failed: " + error.code); process.exit(1); });
