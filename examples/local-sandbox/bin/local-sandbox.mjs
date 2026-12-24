#!/usr/bin/env node
// Every local-sandbox.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
import { listRuns } from "../lib/list.mjs";

process.umask(0o077);

async function run(request) {
  const name = request?.name;
  if (request?.type !== "command" || !/^local-sandbox\.(start|stop|list|status)$/.test(name)) {
    throw new Error("Unsupported local-sandbox invocation " + name);
  }
  if (name === "local-sandbox.list") return listRuns();
  if (isPluginCheck()) return { check: true, message: name + " did nothing under plugin check" };
  throw new Error(name + " is not implemented yet");
}

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));
try {
  respond({ ok: true, output: await run(JSON.parse(readFileSync(0, "utf8"))) });
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
