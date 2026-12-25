#!/usr/bin/env node
// Every local-sandbox.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
import { parseConfig } from "../lib/config.mjs";
import { removeLeftovers } from "../lib/leftovers.mjs";
import { listRuns } from "../lib/list.mjs";
import { stopRun } from "../lib/release.mjs";
import { allRuns, RELEASED } from "../lib/runs.mjs";
import { start } from "../lib/start.mjs";
import { status } from "../lib/status.mjs";

process.umask(0o077);

async function run(request) {
  const name = request?.name;
  if (request?.type !== "command" || !/^local-sandbox\.(start|stop|list|status)$/.test(name)) {
    throw new Error("Unsupported local-sandbox invocation " + name);
  }
  if (name === "local-sandbox.list") return listRuns();
  if (isPluginCheck()) return { check: true, message: name + " did nothing under plugin check" };
  if (name !== "local-sandbox.status") removeLeftovers();
  if (name === "local-sandbox.stop") return stopRun(request.input);
  const config = parseConfig(request.plugin?.config);
  if (name === "local-sandbox.status") return status(config);
  return start(request.input, config, request.plugin?.dir, request.targets);
}

/** `local-sandbox.mjs release-all` (started by the plugin.disabled hook): stops every sandbox not yet released, then removes leftovers. */
async function releaseAll() {
  const line = message => process.stdout.write(new Date().toISOString() + " " + message + "\n");
  const pending = allRuns().filter(record => !RELEASED.has(record.state));
  for (const { sandbox } of pending) {
    try { line(sandbox + " " + (await stopRun({ sandbox })).state); }
    catch (error) { line(sandbox + " not released: " + error.message); }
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
