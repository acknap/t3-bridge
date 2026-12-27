// T3's settings file, ${T3CODE_HOME:-~/.t3}/userdata/settings.json, which T3 watches and applies live. Every write
// replaces the whole file atomically (a temporary file in the same folder, then one rename) and keeps every other key:
// T3 drops all provider instances while the file is truncated or invalid.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDir, INSTANCE_PREFIX, isObject, RUN_ENV, SANDBOX_ID, withLock, wrapperPath, writeAtomic } from "./common.mjs";

export function settingsPath() {
  return join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "settings.json");
}

/** The parsed settings (an empty object when the file does not exist); throws when it is not a JSON object. */
export function readSettings(path) {
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(path + " cannot be read: " + error.message);
  }
  let settings;
  try { settings = JSON.parse(text); }
  catch (error) { throw new Error(path + " is not valid JSON: " + error.message); }
  if (!isObject(settings)) throw new Error(path + ": expected a JSON object");
  if (settings.providerInstances !== undefined && !isObject(settings.providerInstances)) {
    throw new Error(path + ": providerInstances must be an object");
  }
  return settings;
}

/** Runs `change(settings)` on the file under this plugin's settings lock and writes the result when it returns true. */
function edit(path, purpose, change, home) {
  return withLock(join(dataDir(home), "settings.lock"), purpose, 10_000, () => {
    const settings = readSettings(path);
    if (!change(settings)) return;
    let mode = 0o600;
    try { mode = statSync(path).mode & 0o777; } catch {}
    writeAtomic(path, JSON.stringify(settings, null, 2) + "\n", mode);
  });
}

/** Whether `entry` is the instance this plugin created for sandbox `id`: its environment names the run. */
function owned(entry, id) {
  return isObject(entry) && Array.isArray(entry.environment) &&
    entry.environment.some(row => isObject(row) && row.name === RUN_ENV && row.value === id);
}

function foreign(path, record) {
  return new Error(path + ": provider instance " + record.instance + " was not created by local-sandbox for sandbox " + record.sandbox + "; it was left as it is");
}

export function instanceEntry(record, enabled) {
  return {
    driver: record.driver,
    displayName: "Sandbox " + record.sandbox,
    enabled,
    environment: [{ name: RUN_ENV, value: record.sandbox, sensitive: false }],
    config: { binaryPath: record.binaryPath },
  };
}

/** Adds or updates the run's provider instance; a same-named instance this plugin did not create for the run is refused. */
export function setInstance(record, enabled, home) {
  edit(record.settingsPath, "provider instance update of sandbox " + record.sandbox, settings => {
    const instances = settings.providerInstances ??= {};
    const current = instances[record.instance];
    if (current !== undefined && !owned(current, record.sandbox)) throw foreign(record.settingsPath, record);
    instances[record.instance] = instanceEntry(record, enabled);
    return true;
  }, home);
}

/** Disables the run's provider instance, if it exists, so that T3 starts nothing more for it while it is released. */
export function disableInstance(record, home) {
  edit(record.settingsPath, "provider instance retirement of sandbox " + record.sandbox, settings => {
    const current = settings.providerInstances?.[record.instance];
    if (current === undefined) return false;
    if (!owned(current, record.sandbox)) throw foreign(record.settingsPath, record);
    if (current.enabled === false) return false;
    current.enabled = false;
    return true;
  }, home);
}

/** Removes the run's provider instance, if it exists. */
export function removeInstance(record, home) {
  edit(record.settingsPath, "provider instance removal of sandbox " + record.sandbox, settings => {
    const current = settings.providerInstances?.[record.instance];
    if (current === undefined) return false;
    if (!owned(current, record.sandbox)) throw foreign(record.settingsPath, record);
    delete settings.providerInstances[record.instance];
    return true;
  }, home);
}

/**
 * Removes, in one write, every provider instance this plugin created in the bridge home `home` whose sandbox is
 * `stale(id)`; returns how many. An instance that runs another wrapper than this home's belongs to another bridge home
 * that uses the same T3, which alone knows whether its sandbox still exists.
 */
export function removeStaleInstances(path, stale, home) {
  const wrapper = wrapperPath(home);
  let count = 0;
  edit(path, "removal of the provider instances of finished sandboxes", settings => {
    for (const [key, entry] of Object.entries(settings.providerInstances ?? {})) {
      const id = key.startsWith(INSTANCE_PREFIX) ? key.slice(INSTANCE_PREFIX.length) : "";
      if (!SANDBOX_ID.test(id) || !owned(entry, id) || entry.config?.binaryPath !== wrapper || !stale(id)) continue;
      delete settings.providerInstances[key];
      count++;
    }
    return count > 0;
  }, home);
  return count;
}
