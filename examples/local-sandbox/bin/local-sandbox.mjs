#!/usr/bin/env -S node --single-threaded
// Every local-sandbox.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
// --single-threaded: at exit Node can wait forever for a V8 background thread (nodejs/node#54918, seen after `setup` had
// already answered); with the flag there are no background tasks.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
import { parseConfig } from "../lib/config.mjs";
import { removeLeftovers } from "../lib/leftovers.mjs";
import { listRuns } from "../lib/list.mjs";
import { beginStatusFile, tryWriteStatus } from "../lib/page.mjs";
import { stopRun } from "../lib/release.mjs";
import { allRuns, RELEASED } from "../lib/runs.mjs";
import { addSecret, listSecrets, removeSecret } from "../lib/secrets.mjs";
import { listLogins, readInput, setUp } from "../lib/setup.mjs";
import { start } from "../lib/start.mjs";
import { status } from "../lib/status.mjs";

process.umask(0o077);

async function run(request) {
  const name = request?.name;
  if (request?.type !== "command" || !/^local-sandbox\.(start|stop|list|status|setup|logins|secret-add|secrets|secret-remove)$/.test(name)) {
    throw new Error("Unsupported local-sandbox invocation " + name);
  }
  if (name === "local-sandbox.list") return listRuns();
  // The programs a user runs directly get the bridge's targets this way (lib/bridge.mjs).
  if (name === "local-sandbox.logins") {
    if (request.input?.targets === true) return request.targets;
    return { drivers: listLogins(request.targets), githubToken: request.targets?.githubToken };
  }
  if (isPluginCheck()) return { check: true, message: name + " did nothing under plugin check" };
  if (name === "local-sandbox.secret-add") return addSecret(request.input);
  if (name === "local-sandbox.secrets") return listSecrets();
  if (name === "local-sandbox.secret-remove") return removeSecret(request.input);
  if (name === "local-sandbox.start" || name === "local-sandbox.stop") {
    // Whatever comes of it: a start that failed has released its sandbox, and a stop may have done part of its work.
    try { return await startOrStop(request); }
    finally { beginStatusFile(); }
  }
  const config = parseConfig(request.plugin?.config);
  return name === "local-sandbox.status" ? status(config) : setUp(readInput(request.input), config, request.targets);
}

async function startOrStop({ name, input, plugin, targets }) {
  removeLeftovers();
  return name === "local-sandbox.stop" ? stopRun(input) : start(input, parseConfig(plugin?.config), plugin?.dir, targets);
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
  await tryWriteStatus();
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
