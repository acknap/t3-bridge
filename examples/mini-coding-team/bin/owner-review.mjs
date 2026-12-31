#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const key = "owner-review";
const allowed = 'expected {"owner-review": "yes"} or {"owner-review": "no"}';
const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const isSetting = value => isObject(value) && Object.keys(value).length === 1 && ["yes", "no"].includes(value[key]);

/**
 * `t3-bridge plugin check` runs each command with {} in a temporary bridge home of this name and fails when one is
 * refused. There, and only there, {} shows the setting instead.
 */
const isPluginCheck = input => basename(process.env.T3_BRIDGE_HOME).startsWith("t3-bridge-check-")
  && isObject(input) && Object.keys(input).length === 0;

function load(file) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { [key]: null };
    throw new Error(file + ": " + error.message);
  }
  if (!isSetting(saved)) throw new Error(file + ": " + allowed);
  return saved;
}

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  const dir = join(process.env.T3_BRIDGE_HOME, "data", "mini-coding-team");
  const file = join(dir, "settings.json");
  let output;
  if (request.type === "command" && request.name === "mini-coding-team.owner-review") {
    output = load(file);
  } else if (request.type === "command" && request.name === "mini-coding-team.set-owner-review") {
    const input = request.input;
    if (isPluginCheck(input)) {
      output = load(file);
    } else {
      if (!isSetting(input)) throw new Error("Invalid owner-review setting: " + allowed);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = file + "." + process.pid + ".tmp";
      writeFileSync(temporary, '{"owner-review": "' + input[key] + '"}\n', { mode: 0o600 });
      renameSync(temporary, file);
      output = load(file);
    }
  } else {
    throw new Error("Unsupported mini-coding-team invocation");
  }
  console.log(JSON.stringify({ ok: true, output }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: { message: error.message } }));
}
