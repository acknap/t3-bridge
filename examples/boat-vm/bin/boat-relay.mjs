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
import { bridgeHome } from "../lib/common.mjs";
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
