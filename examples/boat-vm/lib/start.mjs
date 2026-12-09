// boat-vm.start: one fresh Boat VM for one delegation, and the T3 provider instance that runs on it.
import { isObject, isText } from "./common.mjs";
import { providerEntry } from "./providers.mjs";
import { readSettings, settingsPath } from "./settings.mjs";
import { providerRows } from "./t3.mjs";

/** The delegation target `start` was given: {providerInstanceId, model, options?}; options keep their form. */
export function parseTarget(input) {
  const target = isObject(input) ? input.target : undefined;
  if (!isObject(target)) throw new Error('boat-vm.start expects {"target": {"providerInstanceId", "model", "options"}}: target must be an object');
  if (!isText(target.providerInstanceId)) throw new Error("target.providerInstanceId must be a non-empty string");
  if (!isText(target.model)) throw new Error("target.model must be a non-empty string");
  const options = target.options;
  const scalar = value => typeof value === "string" || typeof value === "boolean" || typeof value === "number";
  if (options !== undefined) {
    const valid = isObject(options) ? Object.values(options).every(scalar)
      : Array.isArray(options) && options.every(row => isObject(row) && isText(row.id) && scalar(row.value));
    if (!valid) throw new Error("target.options must be an object of option values or a list of {id, value}");
  }
  return { providerInstanceId: target.providerInstanceId, model: target.model, ...(options === undefined ? {} : { options }) };
}

/** The plugin config `start` needs: a non-empty Boat environment and T3's port. */
export function parseConfig(config) {
  const environment = typeof config?.environment === "string" ? config.environment.trim() : "";
  if (!environment) {
    throw new Error("The boat-vm config environment is empty: set it to the name of your Boat environment in $T3_BRIDGE_HOME/config.json, for example {\"plugins\":{\"boat-vm\":{\"environment\":\"<name>\"}}}");
  }
  const t3Port = config?.t3Port ?? 3773;
  if (!Number.isInteger(t3Port) || t3Port < 1 || t3Port > 65535) throw new Error("The boat-vm config t3Port must be a TCP port number");
  return { environment, t3Port };
}

/** The driver of the source instance: settings.json providerInstances, else T3's server.getConfig rows. */
export async function sourceDriver(instance, path, t3Port) {
  const entry = readSettings(path).providerInstances?.[instance];
  if (entry !== undefined) {
    if (!isText(entry?.driver)) throw new Error(path + ": provider instance " + instance + " has no driver");
    return entry.driver;
  }
  const row = (await providerRows(t3Port, 20_000)).find(row => row.instanceId === instance);
  if (!row) throw new Error("Provider instance " + instance + " is not found in " + path + " or in T3's provider list");
  if (!isText(row.driver)) throw new Error("T3 lists provider instance " + instance + " without a driver");
  return row.driver;
}

export async function start(input, config, pluginDir) {
  const target = parseTarget(input);
  const { environment, t3Port } = parseConfig(config);
  const path = settingsPath();
  const driver = await sourceDriver(target.providerInstanceId, path, t3Port);
  const provider = providerEntry(driver);
  throw new Error("VM creation is not implemented yet");
}
