// local-sandbox.start: one fresh container for one delegation, and the T3 provider instance that runs in it.
import { randomInt } from "node:crypto";
import { chmodSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { copySetup, copyTemplate } from "./bootstrap.mjs";
import { bridgeHome, COMMAND_NAME, delay, ensureDir, exists, instanceId, isObject, isText, now, setting, WRAPPER } from "./common.mjs";
import { containerName, createArgs, LABEL, program, SOCKET_DIR } from "./container.mjs";
import { docker, dockerOk } from "./engine.mjs";
import { rebuildImage } from "./image.mjs";
import { writeLease } from "./lease.mjs";
import { requireCommand, requireHost, templateDir } from "./prereq.mjs";
import { ensureRelay } from "./relay.mjs";
import { rollBack } from "./release.mjs";
import { ACTIVE, recordPath, runDir, saveRun, updateRun } from "./runs.mjs";
import { deliverSecrets, namedSecrets } from "./secrets.mjs";
import { readSettings, setInstance, settingsPath } from "./settings.mjs";
import { providerRows, rowModels } from "./t3.mjs";

/** T3 runs these drivers inside its own process, so no command of theirs can run in a sandbox. */
const IN_PROCESS = new Set(["cursor", "acpRegistry"]);

/** The delegation target `start` was given: {providerInstanceId, model, options?}; options keep their form. */
export function parseTarget(input) {
  const target = isObject(input) ? input.target : undefined;
  if (!isObject(target)) throw new Error('local-sandbox.start expects {"target": {"providerInstanceId", "model", "options"}}: target must be an object');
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

/**
 * The command the wrapper runs in the sandbox: the base name of the source instance's binaryPath, else the bridge's
 * targets.providerCommands entry for its driver. A source that is itself a sandbox's instance is refused.
 */
export function commandName(instance, source, targets, home = bridgeHome()) {
  let command, origin;
  if (source.binaryPath !== null) {
    command = basename(source.binaryPath);
    if (command === WRAPPER) {
      throw new Error("Provider instance " + instance + " runs in a sandbox itself (its binaryPath is this plugin's wrapper); start from a provider instance of this machine");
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
  if (!COMMAND_NAME.test(command)) throw new Error("The command " + JSON.stringify(command) + " from " + origin + " is not a plain command name");
  return command;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

function newId() {
  for (;;) {
    const id = "sb_" + Array.from({ length: 10 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
    if (!exists(recordPath(id))) return id;
  }
}

const endedMeanwhile = id => new Error("The sandbox " + id + " was ended while it started; nothing more is started for it");

/** `config` is the parsed plugin config (lib/config.mjs). */
export async function start(input, config, pluginDir, targets) {
  const target = parseTarget(input);
  const secrets = namedSecrets(input.secrets);
  const path = settingsPath();
  const source = await sourceInstance(target.providerInstanceId, path, config.t3Port);
  if (IN_PROCESS.has(source.driver)) {
    throw new Error("T3 driver " + source.driver + " runs inside T3's own process, not as a command of its own, so it cannot run in a sandbox; use a provider instance of another driver");
  }
  const cli = commandName(target.providerInstanceId, source, targets);
  const noImage = requireHost(config.image);
  requireCommand(cli, source.driver, targets);
  if (noImage) await rebuildImage();
  const id = newId();
  const createdAt = Math.floor(Date.now() / 1000);
  const record = {
    version: 1, sandbox: id, instance: instanceId(id), source: target.providerInstanceId, driver: source.driver, model: target.model,
    ...(target.options === undefined ? {} : { options: target.options }),
    image: config.image, dns: config.dns, t3Port: config.t3Port, settingsPath: path, secretsDir: join(dirname(path), "secrets", "files"),
    binaryPath: join(realpathSync(pluginDir), "bin", WRAPPER),
    // A named secret wins over a variable of its name on this machine.
    cli, passEnv: config.passEnv.filter(name => !secrets.some(({ variable }) => variable === name)),
    // Their names only: the values go into the sandbox and nowhere else.
    secrets: secrets.map(({ name }) => name),
    // The bridge's CLI, which the relay runs for a worker's `t3-bridge call` (the bridge sets T3_BRIDGE_CLI).
    bridgeCli: process.env.T3_BRIDGE_CLI ?? null,
    // The sandbox's loopback port its provider processes reach the relay on. It lies below Linux's default ephemeral
    // range (32768-60999), so no outgoing connection in the sandbox holds it.
    port: randomInt(21000, 29000),
    lease: config.lease, state: "starting", created: now(),
  };
  // The lease comes first, so the reaper never sees a run without one; both come before the container, so that
  // whatever happens to this process, the reaper finds and releases what it made.
  writeLease(id, { createdAt, deadline: createdAt + Math.min(config.lease.leaseSeconds, config.lease.maxLifetimeSeconds) });
  saveRun(record);
  try {
    // The sandbox's user reaches the relay's socket through this folder, whatever its uid; the folders above it keep
    // every other user of this machine out.
    const sockets = ensureDir(join(runDir(id), "sock"));
    chmodSync(sockets, 0o755);
    const container = containerName(id);
    dockerOk("Creating the container", createArgs({
      name: container, label: LABEL + "=" + id, image: config.image, dns: config.dns,
      mount: "type=bind,src=" + sockets + ",dst=" + SOCKET_DIR + ",readonly",
      main: ["node", "-e", program("listener.cjs"), String(record.port), SOCKET_DIR + "/relay.sock"],
    }));
    dockerOk("Starting the container", ["start", container]);
    await copyTemplate(container, templateDir());
    copySetup(record, targets);
    deliverSecrets(container, secrets);
    await ensureRelay(id);
    await waitForRelay(record);
    updateRun(id, "activation of sandbox " + id, current => {
      if (!ACTIVE.has(current.state)) throw endedMeanwhile(id);
      return { state: "active" };
    });
    setInstance(record, true);
    await waitReady(record);
  } catch (error) {
    await rollBack(id, error);
    // No record any more: a stop or the reaper released the sandbox meanwhile.
    throw error.code === "NO_RUN" ? endedMeanwhile(id) : error;
  }
  return { sandbox: id, target: { ...target, providerInstanceId: record.instance } };
}

/** The sandbox reaches its relay: an unauthenticated /mcp request from inside is refused by the relay (403). */
async function waitForRelay(record) {
  const check = ["exec", containerName(record.sandbox), "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:" + record.port + "/mcp"];
  const deadline = Date.now() + setting("TUNNEL_WAIT", 30_000);
  do {
    if (docker(check, { timeout: 30_000 }).stdout.trim() === "403") return;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error("The sandbox " + record.sandbox + " cannot reach its relay");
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
  const failed = (row, what) => new Error("T3 reports provider instance " + record.instance + " " + what + ": " + quoted(row.message) + ". Check that the template holds the " + record.cli + " command and its login (bin/template.mjs)");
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
      if (authStatus(row) === "unauthenticated") throw failed(row, "as logged out in the sandbox (auth unauthenticated)");
      const checked = row.enabled === true && row.installed === true && models.includes(record.model) && isText(row.checkedAt);
      if (checked && row.status === "error") throw failed(row, "with status error");
      if (checked && !unchecked(row)) return;
      seen = "it is listed with enabled " + row.enabled + ", installed " + row.installed + ", status " + quoted(row.status) +
        ", auth " + quoted(authStatus(row)) + ", message " + quoted(row.message) + " and " + models.length + " models";
    }
    await delay(setting("POLL", 2000));
  } while (Date.now() < deadline);
  throw new Error("T3 did not list provider instance " + record.instance + " as installed and enabled with model " + record.model + " and a finished check in time (" + seen + "); check the " + record.cli + " command in the template");
}
