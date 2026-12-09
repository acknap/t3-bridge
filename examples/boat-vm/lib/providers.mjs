// The user's provider data: $T3_BRIDGE_HOME/data/boat-vm/providers.json, one entry per T3 driver kind.
import { join } from "node:path";
import { dataDir, isObject, isText, readJson } from "./common.mjs";

export const providersPath = home => join(dataDir(home), "providers.json");
const CLI = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FIELDS = ["cli", "loginCheck", "instructionFile", "skillFolder", "passEnv"];

/** A path on the host and on the VM: absolute, or `~/...` relative to each machine's home. */
function checkPath(value) {
  return isText(value) && !value.includes("\0") && !value.includes("\n") &&
    (value.startsWith("/") || value.startsWith("~/")) && !value.split("/").includes("..");
}

/** The entry for T3 driver `driver`: {cli, loginCheck, instructionFile, skillFolder, passEnv}. Throws a clear error otherwise. */
export function providerEntry(driver, home) {
  const path = providersPath(home);
  let data;
  try {
    data = readJson(path);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(path + " does not exist: boat-vm needs an entry for driver " + driver + " there (see the boat-vm README)");
    throw new Error(path + " cannot be read: " + error.message);
  }
  if (!isObject(data)) throw new Error(path + ": expected an object keyed by T3 driver kind");
  if (!Object.hasOwn(data, driver)) throw new Error(path + " has no entry for driver " + driver + "; add one (see the boat-vm README)");
  const entry = data[driver];
  const problem = field => { throw new Error(path + ": the entry for driver " + driver + " " + field); };
  if (!isObject(entry)) problem("must be an object");
  for (const key of Object.keys(entry)) if (!FIELDS.includes(key)) problem("has the unknown field " + key);
  if (typeof entry.cli !== "string" || !CLI.test(entry.cli)) problem("needs cli: the command name of the provider CLI on the VM, without spaces or path");
  if (!isText(entry.loginCheck) || entry.loginCheck.includes("\0")) problem("needs loginCheck: a shell command that exits 0 when the CLI is logged in");
  if (!checkPath(entry.instructionFile)) problem("needs instructionFile: an absolute path or one that starts with ~/");
  if (!checkPath(entry.skillFolder)) problem("needs skillFolder: an absolute path or one that starts with ~/");
  const passEnv = entry.passEnv ?? [];
  if (!Array.isArray(passEnv) || !passEnv.every(name => typeof name === "string" && ENV_NAME.test(name))) {
    problem("has a passEnv that is not a list of environment variable names");
  }
  return { cli: entry.cli, loginCheck: entry.loginCheck, instructionFile: entry.instructionFile, skillFolder: entry.skillFolder, passEnv: [...new Set(passEnv)] };
}
