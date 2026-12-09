#!/usr/bin/env node
// Every boat-vm.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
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
  if (name === "boat-vm.start") return start(request.input, request.plugin?.config, request.plugin?.dir);
  return stopRun(request.input);
}

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));
try {
  respond({ ok: true, output: await run(JSON.parse(readFileSync(0, "utf8"))) });
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
