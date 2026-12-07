#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const roles = ["executor", "reviewer", "scout", "researcher", "arbiter"];
const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = value => typeof value === "string" && value.trim() !== "";

function checkEntry(role, entry) {
  const problem = message => { throw new Error("Invalid entry for " + role + ": " + message); };
  if (!isObject(entry)) problem("expected an object");
  const extra = Object.keys(entry).filter(key => !["providerInstanceId", "model", "options"].includes(key));
  if (extra.length) problem("unexpected field " + extra.join(", "));
  if (!isText(entry.providerInstanceId)) problem("providerInstanceId must be a non-empty string");
  if (!isText(entry.model)) problem("model must be a non-empty string");
  if (!isObject(entry.options)) problem("options must be an object");
  for (const [id, value] of Object.entries(entry.options)) {
    if (typeof value !== "string" && typeof value !== "boolean") problem("option " + id + " must be a string or a boolean");
  }
}

function load(file) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(file + ": " + error.message);
  }
  if (!isObject(saved)) throw new Error(file + ": expected an object");
  return saved;
}

function summary(saved) {
  const models = Object.fromEntries(roles.filter(role => role in saved).map(role => [role, saved[role]]));
  return { models, missing: roles.filter(role => !(role in saved)) };
}

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  const dir = join(process.env.T3_BRIDGE_HOME, "data", "mini-coding-team");
  const file = join(dir, "models.json");
  let output;
  if (request.type === "command" && request.name === "mini-coding-team.models") {
    output = summary(load(file));
  } else if (request.type === "command" && request.name === "mini-coding-team.set-models") {
    const input = request.input;
    if (!isObject(input)) throw new Error("Expected an object of role entries");
    for (const [role, entry] of Object.entries(input)) {
      if (!roles.includes(role)) throw new Error("Unknown role " + role + "; roles are " + roles.join(", "));
      checkEntry(role, entry);
    }
    const saved = load(file);
    if (Object.keys(input).length) {
      const next = { ...saved, ...input };
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temporary = file + "." + process.pid + ".tmp";
      writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      renameSync(temporary, file);
      output = summary(next);
    } else {
      output = summary(saved);
    }
  } else {
    throw new Error("Unsupported mini-coding-team invocation");
  }
  console.log(JSON.stringify({ ok: true, output }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: { message: error.message } }));
}
