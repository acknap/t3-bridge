#!/usr/bin/env node
// The plugin.enabled hook: when a prerequisite is missing, it writes one line to stderr, which `t3-bridge enable` shows:
// what is missing and the next command to run.
import { readFileSync } from "node:fs";
import { isPluginCheck } from "../lib/common.mjs";
import { parseConfig } from "../lib/config.mjs";
import { driverCommands, prerequisites } from "../lib/prereq.mjs";

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));

try {
  const { plugin, targets } = JSON.parse(readFileSync(0, "utf8"));
  if (!isPluginCheck()) {
    const missing = prerequisites(parseConfig(plugin?.config).image, () => driverCommands(targets)).filter(item => !item.ok);
    // The command of the Template line does the host setup and the image too; only Docker comes before it.
    const next = missing.find(item => item.name === "Docker") ?? missing.find(item => item.name === "Template") ?? missing[0];
    if (next) console.error("local-sandbox: " + next.line);
  }
  respond({ ok: true, output: {} });
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
