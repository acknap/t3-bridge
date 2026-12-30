#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";

const key = "owner-review";
const isSetting = value => typeof value === "object" && value !== null && !Array.isArray(value)
  && Object.keys(value).length === 1 && ["yes", "no"].includes(value[key]);

function load(file) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return { [key]: null };
    throw new Error(file + ": " + error.message);
  }
  if (!isSetting(saved)) throw new Error(file + ': expected {"owner-review": "yes"} or {"owner-review": "no"}');
  return saved;
}

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  const dir = join(process.env.T3_BRIDGE_HOME, "data", "mini-coding-team");
  const file = join(dir, "settings.json");
  let output;
  if (request.type === "command" && request.name === "mini-coding-team.owner-review") {
    output = load(file);
  } else {
    throw new Error("Unsupported mini-coding-team invocation");
  }
  console.log(JSON.stringify({ ok: true, output }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: { message: error.message } }));
}
