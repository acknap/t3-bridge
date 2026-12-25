// boat-vm.start: one fresh Boat VM for one delegation, and the T3 provider instance that runs on it.
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { copySetup } from "./bootstrap.mjs";
import { createVm, remote } from "./boat.mjs";
import { bridgeHome, delay, instanceId, isObject, isText, now, setting } from "./common.mjs";
import { ensureRelay } from "./relay.mjs";
import { rollBack } from "./release.mjs";
import { ACTIVE, saveRun, updateRun } from "./runs.mjs";
import { readSettings, setInstance, settingsPath } from "./settings.mjs";
import { providerRows, rowModels } from "./t3.mjs";

/** How long a VM lives (seconds): renewed by `extendBy` when at most `renewBeforeExpiry` is left, never past `maxLifetime`. */
export const LIFETIME = { renewBeforeExpiry: 15 * 60, extendBy: 60 * 60, maxLifetime: 12 * 60 * 60 };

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

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The plugin config `start` needs: a non-empty Boat environment, T3's port and passEnv, the host variables the wrapper
 * passes to the VM (names separated by commas or spaces).
 */
export function parseConfig(config) {
  const environment = typeof config?.environment === "string" ? config.environment.trim() : "";
  if (!environment) {
    throw new Error("The boat-vm config environment is empty: set it to the name of your Boat environment in $T3_BRIDGE_HOME/config.json, for example {\"plugins\":{\"boat-vm\":{\"environment\":\"<name>\"}}}");
  }
  const t3Port = config?.t3Port ?? 3773;
  if (!Number.isInteger(t3Port) || t3Port < 1 || t3Port > 65535) throw new Error("The boat-vm config t3Port must be a TCP port number");
  const raw = config?.passEnv ?? "";
  if (typeof raw !== "string") throw new Error("The boat-vm config passEnv must be a string of environment variable names separated by commas or spaces");
  const passEnv = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  const invalid = passEnv.find(name => !ENV_NAME.test(name));
  if (invalid !== undefined) throw new Error("The boat-vm config passEnv holds " + JSON.stringify(invalid) + ", which is not an environment variable name");
  return { environment, t3Port, passEnv };
}

/** The source instance's driver and its binaryPath (null when unset): settings.json providerInstances, else T3's server.getConfig rows. */
export async function sourceInstance(instance, path, t3Port) {
  const entry = readSettings(path).providerInstances?.[instance];
  if (entry !== undefined) {
    if (!isText(entry?.driver)) throw new Error(path + ": provider instance " + instance + " has no driver");
    const binaryPath = isObject(entry.config) && isText(entry.config.binaryPath) ? entry.config.binaryPath.trim() : null;
    return { driver: entry.driver, binaryPath };
  }
  const row = (await providerRows(t3Port, 20_000)).find(row => row.instanceId === instance);
  if (!row) throw new Error("Provider instance " + instance + " is not found in " + path + " or in T3's provider list");
  if (!isText(row.driver)) throw new Error("T3 lists provider instance " + instance + " without a driver");
  return { driver: row.driver, binaryPath: null };
}

const COMMAND = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

/**
 * The command the wrapper runs on the VM: the base name of the source instance's binaryPath, else the bridge's
 * targets.providerCommands entry for its driver. A source that is itself a boat-vm instance is refused.
 */
export function commandName(instance, source, targets, home = bridgeHome()) {
  let command, origin;
  if (source.binaryPath !== null) {
    command = basename(source.binaryPath);
    if (command === "boat-provider.mjs") {
      throw new Error("Provider instance " + instance + " runs on a boat-vm VM itself (its binaryPath is boat-vm's wrapper); start from a provider instance of this machine");
    }
    origin = "the binaryPath of provider instance " + instance;
  } else {
    const commands = isObject(targets?.providerCommands) ? targets.providerCommands : {};
    if (!Object.hasOwn(commands, source.driver) || !isText(commands[source.driver])) {
      throw new Error("no command is known for T3 driver " + source.driver + ": add \"providerCommands\": {\"" + source.driver + "\": \"<command>\"} to " + join(home, "targets.json"));
    }
    command = commands[source.driver];
    origin = "providerCommands of T3 driver " + source.driver;
  }
  if (!COMMAND.test(command)) throw new Error("The command " + JSON.stringify(command) + " from " + origin + " is not a plain command name");
  return command;
}

export async function start(input, config, pluginDir, targets) {
  const target = parseTarget(input);
  const { environment, t3Port, passEnv } = parseConfig(config);
  const path = settingsPath();
  const source = await sourceInstance(target.providerInstanceId, path, t3Port);
  const driver = source.driver;
  const cli = commandName(target.providerInstanceId, source, targets);
  const name = "t3-boat-vm-" + randomBytes(6).toString("hex");
  const { vm, failure } = createVm(name, environment);
  const created = now();
  const record = {
    version: 1, vm, name, instance: instanceId(vm), source: target.providerInstanceId, driver, model: target.model,
    ...(target.options === undefined ? {} : { options: target.options }),
    environment, t3Port, settingsPath: path, secretsDir: join(dirname(path), "secrets", "files"),
    binaryPath: join(realpathSync(pluginDir), "bin", "boat-provider.mjs"),
    cli, passEnv,
    // The bridge's CLI, which the relay runs for a worker's `t3-bridge call` on the VM (the bridge sets T3_BRIDGE_CLI).
    bridgeCli: process.env.T3_BRIDGE_CLI ?? null,
    // The VM port its provider processes reach the run's relay on. One VM serves one run, so a fixed port is free;
    // it lies below Linux's default ephemeral range (32768-60999), so no outgoing connection on the VM holds it.
    remotePort: 21000 + randomBytes(2).readUInt16BE() % 8000,
    lifetime: LIFETIME, archiveAfter: Date.parse(created) / 1000 + 3600,
    state: "starting", created,
  };
  // Recorded before anything else happens to the VM, even when its creation failed, so a stop can always finish it.
  saveRun(record);
  try {
    if (failure) throw failure;
    copySetup(record, targets);
    await ensureRelay(vm);
    await waitForTunnel(record);
    saveWhileStarting(vm, "activation", { state: "active" });
    setInstance(record, true);
    await waitReady(record);
  } catch (error) {
    await rollBack(vm, error);
    // No record any more: a stop released the run meanwhile.
    throw error.code === "NO_RUN" ? endedMeanwhile(vm) : error;
  }
  return { vm, target: { ...target, providerInstanceId: record.instance } };
}

const endedMeanwhile = vm => new Error("The run " + vm + " was ended while it started; nothing more is started for it");

/** Saves `changes` to the starting run's record, unless a stop has ended the run meanwhile. */
function saveWhileStarting(vm, step, changes) {
  updateRun(vm, step + " of run " + vm, current => {
    if (!ACTIVE.has(current.state)) throw endedMeanwhile(vm);
    return changes;
  });
}

/** The VM reaches the run's relay: an unauthenticated /mcp request on the VM is refused by the relay (403). */
async function waitForTunnel(record) {
  const check = "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:" + record.remotePort + "/mcp";
  const deadline = Date.now() + setting("TUNNEL_WAIT", 45_000);
  do {
    try {
      if (remote(record.vm, check, { timeout: 30_000, what: "The tunnel check" }).stdout.toString().trim() === "403") return;
    } catch {}
    await delay(Math.min(1000, setting("POLL", 1000)));
  } while (Date.now() < deadline);
  throw new Error("The VM " + record.vm + " cannot reach the run's relay");
}

const authStatus = row => isObject(row.auth) ? row.auth.status : undefined;
/** T3's row before its first check of an instance: no version, status warning and auth unknown, whatever its models. */
const unchecked = row => (row.version ?? null) === null && row.status === "warning" && authStatus(row) === "unknown";
const quoted = value => JSON.stringify(value ?? null);

/**
 * Waits for T3's finished check of the run's instance: listed as enabled and installed, with the requested model and
 * a checkedAt, past T3's unchecked placeholder. Fails at once when T3 reports it logged out, and when T3 reports status
 * error for it once it is installed with the model and a checkedAt; then `start` rolls back. T3's message is quoted.
 */
async function waitReady(record) {
  const deadline = Date.now() + setting("READY_WAIT", 120_000);
  const failed = (row, what) => new Error("T3 reports provider instance " + record.instance + " " + what + ": " + quoted(row.message) + ". Check that the Boat environment " + record.environment + " supplies the " + record.cli + " command and its login");
  let seen = "it is not listed";
  do {
    let row;
    try {
      row = (await providerRows(record.t3Port, 20_000)).find(row => row.instanceId === record.instance);
    } catch (error) {
      seen = error.message;
    }
    if (row) {
      const models = rowModels(row);
      if (authStatus(row) === "unauthenticated") throw failed(row, "as logged out on the VM (auth unauthenticated)");
      const checked = row.enabled === true && row.installed === true && models.includes(record.model) && isText(row.checkedAt);
      if (checked && row.status === "error") throw failed(row, "with status error");
      if (checked && !unchecked(row)) return;
      seen = "it is listed with enabled " + row.enabled + ", installed " + row.installed + ", status " + quoted(row.status) +
        ", auth " + quoted(authStatus(row)) + ", message " + quoted(row.message) + " and " + models.length + " models";
    }
    await delay(setting("POLL", 2000));
  } while (Date.now() < deadline);
  throw new Error("T3 did not list provider instance " + record.instance + " as installed and enabled with model " + record.model + " and a finished check in time (" + seen + "); check the " + record.cli + " command on the VM");
}
