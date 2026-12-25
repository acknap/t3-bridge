#!/usr/bin/env node
// Every boat-vm.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
import { removeLeftovers } from "../lib/leftovers.mjs";
import { listRuns } from "../lib/list.mjs";
import { stopRun } from "../lib/release.mjs";
import { start } from "../lib/start.mjs";

process.umask(0o077);

async function run(request) {
  const name = request?.name;
  if (request?.type !== "command" || !["boat-vm.start", "boat-vm.stop", "boat-vm.list"].includes(name)) {
    throw new Error("Unsupported boat-vm invocation " + name);
  }
  if (name === "boat-vm.list") return listRuns();
  if (isPluginCheck()) return { check: true, message: name + " created and deleted no VM under plugin check" };
  removeLeftovers();
  if (name === "boat-vm.start") return start(request.input, request.plugin?.config, request.plugin?.dir, request.targets);
  return stopRun(request.input);
}

/** `boat-vm.mjs release-all` (started by the plugin.disabled hook): boat-vm.stop for every run not yet released, then leftovers. */
async function releaseAll() {
  const { allRuns, RELEASED } = await import("../lib/runs.mjs");
  const line = message => process.stdout.write(new Date().toISOString() + " " + message + "\n");
  const pending = allRuns().filter(record => !RELEASED.has(record.state));
  line("release-all: " + (pending.length ? pending.map(record => record.vm).join(", ") : "no run to release"));
  for (const { vm } of pending) {
    try {
      const result = await stopRun({ vm });
      line(vm + " " + result.state + " (retirement " + result.retirement + ", deletion " + result.deletion + ")");
    } catch (error) {
      line(vm + " not released: " + error.message);
    }
  }
  removeLeftovers();
}

if (process.argv[2] === "release-all") {
  await releaseAll();
  process.exit(0);
}

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));
try {
  respond({ ok: true, output: await run(JSON.parse(readFileSync(0, "utf8"))) });
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
