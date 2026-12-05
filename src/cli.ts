#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyPlugin, removeItems } from "./activation.ts";
import { checkPlugin } from "./check.ts";
import {
  ACTIVATIONS,
  type Activation,
  BridgeError,
  type Config,
  type ConfigValue,
  PACKAGE_ROOT,
  type PluginRecord,
  bridgeHome,
  isInstalled,
  readConfig,
  readLedger,
  writeConfig,
  writeLedger,
} from "./home.ts";
import { MOMENTS, ManifestError, SCHEDULE_KEY, loadManifest, parseConfigAssignment } from "./manifest.ts";
import { dispatch, runCommand } from "./plugins.ts";
import { runThread } from "./run.ts";
import { newPlugin } from "./scaffold.ts";
import { serve } from "./serve.ts";
import { DEFAULT_T3_URL, connect, disconnect, readAuth } from "./t3.ts";
import { loadTargets } from "./targets.ts";

const VERSION = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string }).version;

const HELP = `t3-bridge ${VERSION} — plugins for T3 Code (unofficial)

Usage: t3-bridge <command> [options]

Setup
  install                         Create t3-bridge's own folder (${"$"}T3_BRIDGE_HOME, default ~/.t3-bridge). Changes nothing else.
  uninstall                       Disable every plugin and remove everything t3-bridge added.
  connect [--t3-url URL] [--browser-url URL]
                                  Sign in to T3 once so hooks receive T3 events (you approve it in T3).
  disconnect                      Forget the T3 sign-in.

Plugins
  list                            Show known plugins and whether they are enabled.
  enable <path-or-id> [--activation always|auto|manual] [--project DIR]... [--config KEY=VALUE]...
                                  Enable a plugin: everywhere by default, or only in the given projects.
  disable <id>                    Disable a plugin and remove exactly what it added.
  plugin new <id> [--dir DIR]     Create a working plugin to start from.
  plugin check <dir>              Validate a plugin and run each of its executables once with a sample request.

Use
  call <command> [JSON]           Run a plugin command (agents call this from the shell).
  emit <event> [JSON]             Send a custom event to every plugin that declares a hook for it.
  run --plugin <id> [--project DIR] [--provider ID --model SLUG] [--option ID=VALUE]... [--wait] "<task>"
                                  Start a T3 thread whose first message carries the plugin's entry skill.
  serve [--t3-url URL]            Run schedules and hooks on T3 events until stopped.

Options
  -h, --help                      Show this help.
  -v, --version                   Show the version.
`;

class UsageError extends Error {}

function parseJsonArg(text: string | undefined, what: string): unknown {
  if (text === undefined) return {};
  const source = text === "-" ? readFileSync(0, "utf8") : text;
  try {
    return JSON.parse(source);
  } catch {
    throw new UsageError(`${what} must be JSON, for example '{"limit": 5}'`);
  }
}

function print(output: unknown): void {
  if (output === undefined || output === null) return;
  process.stdout.write(typeof output === "string" ? (output.endsWith("\n") ? output : `${output}\n`) : `${JSON.stringify(output, null, 2)}\n`);
}

function warn(line: string): void {
  process.stderr.write(`${line}\n`);
}

function cmdInstall(): void {
  if (isInstalled()) {
    console.log(`t3-bridge is already installed in ${bridgeHome()}.`);
    return;
  }
  mkdirSync(bridgeHome(), { recursive: true, mode: 0o700 });
  writeConfig({ version: 1, plugins: {} });
  writeLedger({ version: 1, plugins: {} });
  console.log(`Installed t3-bridge in ${bridgeHome()}. No plugin is enabled, so T3 works exactly as before.`);
  console.log('Next: "t3-bridge enable <plugin folder>", or "t3-bridge plugin new <id>" to write your own.');
}

async function disablePlugin(config: Config, id: string): Promise<string[]> {
  const record = config.plugins[id];
  if (!record?.enabled) throw new BridgeError(`plugin "${id}" is not enabled`);
  const results = await dispatch(config, "plugin.disabled", { pluginId: id }, { only: id });
  for (const r of results) if (!r.ok) warn(`warning: plugin.disabled hook of "${id}" failed: ${r.message}`);
  const ledger = readLedger();
  const warnings = removeItems(id, ledger.plugins[id] ?? [], ledger);
  delete ledger.plugins[id];
  writeLedger(ledger);
  record.enabled = false;
  writeConfig(config);
  return warnings;
}

async function cmdUninstall(): Promise<void> {
  if (!isInstalled()) {
    console.log(`t3-bridge is not installed in ${bridgeHome()}; nothing to do.`);
    return;
  }
  const config = readConfig();
  for (const record of Object.values(config.plugins)) {
    if (!record.enabled) continue;
    for (const w of await disablePlugin(config, record.id)) warn(`warning: ${w}`);
    console.log(`Disabled ${record.id}.`);
  }
  const ledger = readLedger();
  for (const [id, items] of Object.entries(ledger.plugins)) for (const w of removeItems(id, items, ledger)) warn(`warning: ${w}`);
  if (readAuth()) await disconnect();
  rmSync(bridgeHome(), { recursive: true, force: true });
  console.log(`Removed ${bridgeHome()}. t3-bridge is uninstalled.`);
}

function cmdList(): void {
  const config = readConfig();
  const records = Object.values(config.plugins).sort((a, b) => a.id.localeCompare(b.id));
  const enabled = records.filter((r) => r.enabled);
  if (enabled.length === 0) console.log("No plugin is enabled.");
  for (const record of records) {
    let version = "?";
    let activation: string = record.activation ?? "?";
    try {
      const manifest = loadManifest(record.dir);
      version = manifest.version;
      activation = record.activation ?? manifest.activation;
    } catch {
      version = "invalid";
    }
    const scope = record.projects.length === 0 ? "global" : `projects: ${record.projects.join(", ")}`;
    console.log(`${record.enabled ? "enabled " : "disabled"}  ${record.id}@${version}  ${activation}  ${scope}  ${record.dir}`);
  }
  console.log(readAuth() ? `T3 events: connected (${readAuth()?.t3Url}).` : 'T3 events: not connected ("t3-bridge connect").');
}

function resolvePluginDir(config: Config, target: string): string {
  const asPath = resolve(target);
  if (existsSync(join(asPath, "plugin.json"))) return asPath;
  const known = config.plugins[target];
  if (known) return known.dir;
  const example = join(PACKAGE_ROOT, "examples", target);
  if (existsSync(join(example, "plugin.json"))) return example;
  throw new BridgeError(`"${target}" is neither a plugin folder, a known plugin id, nor a bundled example`);
}

async function cmdEnable(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { activation: { type: "string" }, project: { type: "string", multiple: true }, config: { type: "string", multiple: true } },
  });
  if (positionals.length !== 1) throw new UsageError("enable takes one plugin folder or id");
  if (values.activation !== undefined && !(ACTIVATIONS as readonly string[]).includes(values.activation)) {
    throw new UsageError(`--activation must be one of ${ACTIVATIONS.join(", ")}`);
  }
  const config = readConfig();
  const dir = resolvePluginDir(config, positionals[0]!);
  const manifest = loadManifest(dir);
  const activation = (values.activation as Activation | undefined) ?? manifest.activation;
  if (manifest.skills.length > 0 && activation !== "auto" && manifest.entrySkill === undefined) {
    throw new BridgeError(`activation "${activation}" needs "entrySkill" in ${join(dir, "plugin.json")} (the skill an agent loads first)`);
  }
  const existing = config.plugins[manifest.id];
  if (existing?.enabled) throw new BridgeError(`plugin "${manifest.id}" is already enabled (from ${existing.dir}); disable it first`);

  const projects = (values.project ?? []).map((p) => resolve(p));
  for (const project of projects) {
    if (!existsSync(project) || !statSync(project).isDirectory()) throw new BridgeError(`project folder ${project} does not exist`);
  }
  const configValues: Record<string, ConfigValue> = { ...(existing?.config ?? {}) };
  for (const assignment of values.config ?? []) {
    const [key, value] = parseConfigAssignment(manifest, assignment);
    configValues[key] = value;
  }
  const record: PluginRecord = {
    id: manifest.id,
    dir,
    enabled: true,
    ...(values.activation !== undefined ? { activation: values.activation as Activation } : {}),
    projects,
    config: configValues,
  };
  const ledger = readLedger();
  const report = applyPlugin(record, manifest, loadTargets(), ledger);
  ledger.plugins[manifest.id] = report.items;
  writeLedger(ledger);
  config.plugins[manifest.id] = record;
  writeConfig(config);

  console.log(`Enabled ${manifest.id}@${manifest.version} (${report.activation}, ${projects.length === 0 ? "all projects" : projects.join(", ")}).`);
  for (const path of report.changed) console.log(`  added   ${path}`);
  for (const skip of report.skipped) console.log(`  skipped ${skip.path}: ${skip.reason}`);
  if (report.activation === "manual" && manifest.skills.length > 0) {
    console.log(`  manual activation: start a thread with "t3-bridge run --plugin ${manifest.id} \\"<task>\\"".`);
  }
  const results = await dispatch(config, "plugin.enabled", { pluginId: manifest.id }, { only: manifest.id });
  for (const r of results) if (!r.ok) warn(`warning: plugin.enabled hook of "${manifest.id}" failed: ${r.message}`);
  const timed = Object.keys(manifest.hooks).some((name) => name === "run.finished" || name === "input.needed") || manifest.schedule.length > 0;
  if (timed) console.log('  this plugin has hooks on T3 events or a schedule: keep "t3-bridge serve" running.');
}

async function cmdDisable(args: string[]): Promise<void> {
  if (args.length !== 1) throw new UsageError("disable takes one plugin id");
  const config = readConfig();
  const warnings = await disablePlugin(config, args[0]!);
  for (const w of warnings) warn(`warning: ${w}`);
  console.log(`Disabled ${args[0]}; everything it added was removed.`);
}

async function cmdPlugin(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "new") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { dir: { type: "string" } } });
    if (positionals.length !== 1) throw new UsageError("plugin new takes one plugin id");
    const { dir, files } = newPlugin(positionals[0]!, values.dir ?? ".");
    console.log(`Created ${dir}:`);
    for (const file of files) console.log(`  ${file}`);
    console.log(`Next: "t3-bridge plugin check ${dir}", then "t3-bridge enable ${dir}".`);
    return 0;
  }
  if (sub === "check") {
    if (rest.length !== 1) throw new UsageError("plugin check takes one plugin folder");
    const report = await checkPlugin(rest[0]!);
    for (const line of report.calls) console.log(`  ${line}`);
    if (report.problems.length === 0) {
      console.log(`OK: ${resolve(rest[0]!)} is a valid t3-bridge plugin.`);
      return 0;
    }
    for (const problem of report.problems) console.log(`  problem: ${problem.field}: ${problem.message}`);
    console.log(`FAILED: ${report.problems.length} problem${report.problems.length === 1 ? "" : "s"}.`);
    return 1;
  }
  throw new UsageError('use "plugin new <id>" or "plugin check <dir>"');
}

async function cmdCall(args: string[]): Promise<void> {
  if (args.length < 1 || args.length > 2) throw new UsageError("call takes a command name and optional JSON input");
  print(await runCommand(readConfig(), args[0]!, parseJsonArg(args[1], "the input"), process.cwd()));
}

async function cmdEmit(args: string[]): Promise<number> {
  if (args.length < 1 || args.length > 2) throw new UsageError("emit takes an event name and optional JSON");
  const name = args[0]!;
  if ((MOMENTS as readonly string[]).includes(name) || name === SCHEDULE_KEY) {
    throw new UsageError(`"${name}" is announced by t3-bridge itself; emit a custom event name instead`);
  }
  const event = parseJsonArg(args[1], "the event");
  if (event === null || typeof event !== "object" || Array.isArray(event)) throw new UsageError("the event must be a JSON object");
  const results = await dispatch(readConfig(), name, event as Record<string, unknown>);
  if (results.length === 0) console.log(`No enabled plugin handles "${name}".`);
  for (const r of results) console.log(`${r.ok ? "ok    " : "failed"}  ${r.plugin}${r.message ? `: ${r.message}` : ""}`);
  return 0;
}

async function cmdRun(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      plugin: { type: "string" },
      project: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      option: { type: "string", multiple: true },
      wait: { type: "boolean" },
      "t3-base-dir": { type: "string" },
    },
  });
  if (!values.plugin) throw new UsageError("run needs --plugin <id>");
  if (positionals.length !== 1) throw new UsageError('run takes the task as one argument, for example "fix the failing test"');
  return runThread(readConfig(), {
    pluginId: values.plugin,
    task: positionals[0]!,
    project: values.project ?? process.cwd(),
    ...(values.provider !== undefined ? { provider: values.provider } : {}),
    ...(values.model !== undefined ? { model: values.model } : {}),
    options: values.option ?? [],
    wait: values.wait === true,
    ...(values["t3-base-dir"] !== undefined ? { t3BaseDir: values["t3-base-dir"] } : {}),
  });
}

async function cmdServe(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "t3-url": { type: "string" } } });
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
  await serve({ signal: controller.signal, ...(values["t3-url"] !== undefined ? { t3Url: values["t3-url"] } : {}) });
}

async function cmdConnect(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { "t3-url": { type: "string" }, "browser-url": { type: "string" }, port: { type: "string" } } });
  readConfig();
  const auth = await connect({
    t3Url: values["t3-url"] ?? process.env.T3_BRIDGE_T3_URL ?? DEFAULT_T3_URL,
    ...(values["browser-url"] !== undefined ? { browserUrl: values["browser-url"] } : {}),
    ...(values.port !== undefined ? { port: Number(values.port) } : {}),
    print: (line) => console.log(line),
    input: process.stdin,
  });
  console.log(`Connected to T3 at ${auth.t3Url}${auth.expiresAt ? ` (access valid until ${auth.expiresAt})` : ""}.`);
  console.log('Run "t3-bridge serve" to deliver T3 events to plugin hooks.');
  process.stdin.pause();
}

async function cmdDisconnect(): Promise<void> {
  readConfig();
  console.log((await disconnect()) ? "Disconnected from T3." : "t3-bridge was not connected to T3.");
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case undefined:
      case "-h":
      case "--help":
      case "help":
        process.stdout.write(HELP);
        return 0;
      case "-v":
      case "--version":
        console.log(VERSION);
        return 0;
      case "install":
        cmdInstall();
        return 0;
      case "uninstall":
        await cmdUninstall();
        return 0;
      case "list":
        cmdList();
        return 0;
      case "enable":
        await cmdEnable(args);
        return 0;
      case "disable":
        await cmdDisable(args);
        return 0;
      case "plugin":
        return await cmdPlugin(args);
      case "call":
        await cmdCall(args);
        return 0;
      case "emit":
        return await cmdEmit(args);
      case "run":
        return await cmdRun(args);
      case "serve":
        await cmdServe(args);
        return 0;
      case "connect":
        await cmdConnect(args);
        return 0;
      case "disconnect":
        await cmdDisconnect();
        return 0;
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (error) {
    if (error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      warn(`t3-bridge: ${(error as Error).message}\nRun "t3-bridge --help" for usage.`);
      return 2;
    }
    if (error instanceof BridgeError || error instanceof ManifestError || error instanceof Error) {
      warn(`t3-bridge: ${error.message}`);
      return 1;
    }
    warn(`t3-bridge: ${String(error)}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
