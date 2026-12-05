#!/usr/bin/env node
import { parseArgs, type ParseArgsConfig } from "node:util";
import { blockedText, disablePlugin, enablePlugin, interruptedNote, pendingCleanup, uninstallAll, type EnableOptions, type Report } from "./activation.ts";
import { checkPlugin } from "./check.ts";
import { runCommand } from "./commands.ts";
import { newPlugin } from "./scaffold.ts";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { bridgeHome, install, readConfig, type Cleanup } from "./home.ts";
import { ACTIVATIONS, loadManifest, type Activation } from "./manifest.ts";

/** Exit codes: 0 success, 1 the operation failed, 2 the command line is wrong. */
export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

const USAGE = `t3-bridge — plugins of skills, commands and hooks for T3 Code (unofficial).

Usage:
  t3-bridge install                      Create t3-bridge's own folder and configuration.
  t3-bridge uninstall                    Disable every plugin and remove everything t3-bridge added.
  t3-bridge list                         Show the enabled plugins, and any cleanup that is still pending.
  t3-bridge enable <path-or-id> [--activation always|auto|manual]
                                         Enable a plugin for every project.
  t3-bridge disable <id>                 Disable a plugin and remove exactly what enabling added; for a disabled
                                         plugin whose cleanup is pending, retry that cleanup.
  t3-bridge call <name> [json]           Run a command of an enabled plugin with a JSON input.
  t3-bridge plugin new <id> [--dir <dir>]
                                         Create a working plugin with one skill, one command and one hook.
  t3-bridge plugin check <dir>           Validate a plugin and run each executable once with a sample request.

Options:
  -h, --help                             Show this help.
  -v, --version                          Show the version.

Environment:
  T3_BRIDGE_HOME                         t3-bridge's folder (default ~/.t3-bridge).
  T3_BRIDGE_TIMEOUT_MS                   Timeout of each plugin call in milliseconds (default 30000).
`;

export class UsageError extends Error {}

type Handler = (args: string[]) => Promise<number> | number;

const handlers = new Map<string, Handler>([
  ["install", cmdInstall],
  ["uninstall", cmdUninstall],
  ["list", cmdList],
  ["enable", cmdEnable],
  ["disable", cmdDisable],
  ["call", cmdCall],
  ["plugin", cmdPlugin],
]);

async function cmdPlugin(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "new") {
    const { values, positionals } = parse({ args: rest, allowPositionals: true, options: { dir: { type: "string" } } });
    if (positionals.length !== 1) throw new UsageError("expected one plugin id");
    const dir = newPlugin(positionals[0]!, values.dir ?? process.cwd());
    process.stdout.write(`Created ${dir}\nNext: t3-bridge plugin check ${dir}\n`);
    return EXIT_OK;
  }
  if (sub === "check") {
    const { positionals } = parse({ args: rest, allowPositionals: true, options: {} });
    if (positionals.length !== 1) throw new UsageError("expected one plugin folder");
    const dir = resolve(positionals[0]!);
    process.stdout.write(`Checking ${dir}\n`);
    const problems = await checkPlugin(dir, { onNote: (line) => process.stdout.write(`  ${line}\n`) });
    if (problems.length === 0) {
      process.stdout.write(`OK: plugin "${loadManifest(dir).id}" passed all checks.\n`);
      return EXIT_OK;
    }
    for (const problem of problems) {
      const line = problem.message.includes(problem.path) ? problem.message : `${problem.path}: ${problem.message}`;
      process.stdout.write(`  error: ${line}\n`);
    }
    process.stdout.write(`FAILED: ${problems.length} problem${problems.length === 1 ? "" : "s"} in ${dir}\n`);
    return EXIT_FAILURE;
  }
  throw new UsageError(sub === undefined ? "expected new or check" : `unknown plugin command: ${sub}`);
}

/**
 * The operands of `call`, which takes no options: a word that starts with "-" and a digit is a JSON number
 * (for example -1, -0.5 or -2e3), not an option. Every word after "--" is an operand; any other word that
 * starts with "-" is an unknown option.
 */
function callOperands(args: string[]): string[] {
  const operands: string[] = [];
  for (const [index, arg] of args.entries()) {
    if (arg === "--") return [...operands, ...args.slice(index + 1)];
    if (arg.startsWith("-") && arg !== "-" && !/^-\d/.test(arg)) {
      parse({ args: [arg], allowPositionals: true, options: {} }); // throws parseArgs' usage error for the option
      throw new UsageError(`unknown option: ${arg}`);
    }
    operands.push(arg);
  }
  return operands;
}

async function cmdCall(args: string[]): Promise<number> {
  const positionals = callOperands(args);
  if (positionals.length < 1 || positionals.length > 2) throw new UsageError("expected a command name and an optional JSON input");
  const [name, json] = positionals as [string, string | undefined];
  let input: unknown = {};
  if (json !== undefined) {
    try {
      input = JSON.parse(json);
    } catch (error) {
      throw new UsageError(`input must be JSON: ${(error as Error).message}`);
    }
  }
  const output = await runCommand(name, input);
  if (output === undefined) return EXIT_OK;
  const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  return EXIT_OK;
}

function printReport(report: Report): void {
  for (const note of report.notes) process.stdout.write(`  ${note}\n`);
  for (const warning of report.warnings) process.stderr.write(`warning: ${warning}\n`);
}

function cmdEnable(args: string[]): number {
  const { values, positionals } = parse({
    args,
    allowPositionals: true,
    options: { activation: { type: "string" } },
  });
  if (positionals.length !== 1) throw new UsageError("expected one plugin folder or id");
  const activation = values.activation;
  if (activation !== undefined && !(ACTIVATIONS as readonly string[]).includes(activation)) {
    throw new UsageError(`--activation must be one of ${ACTIVATIONS.join(", ")}`);
  }
  const options: EnableOptions = {};
  if (activation !== undefined) options.activation = activation as Activation;
  const report = enablePlugin(positionals[0]!, options);
  process.stdout.write(`Enabled ${report.id}.\n`);
  printReport(report);
  return EXIT_OK;
}

function cmdDisable(args: string[]): number {
  const { positionals } = parse({ args, allowPositionals: true, options: {} });
  if (positionals.length !== 1) throw new UsageError("expected one plugin id");
  const id = positionals[0]!;
  const report = disablePlugin(id);
  if (!report.retried) process.stdout.write(`Disabled ${id}.\n`);
  else if (report.cleanup === undefined) process.stdout.write(`Finished the cleanup of ${id}; it is disabled.\n`);
  else process.stdout.write(`Retried the cleanup of ${id}; it is disabled.\n`);
  printReport(report);
  if (report.cleanup === undefined) return EXIT_OK;
  // The plugin is disabled, but part of its cleanup is blocked: the command fails and says how to retry.
  process.stderr.write(
    `t3-bridge disable: "${id}" is disabled, but t3-bridge could not remove everything it added: ${blockedText(report.cleanup)}; ` +
      `it keeps its records of these, so make them readable and writable and run "t3-bridge disable ${id}" again\n`,
  );
  return EXIT_FAILURE;
}

/** The pending cleanup of disabled plugins, for `list` and `install`. */
function printCleanup(pending: Cleanup[]): void {
  for (const { plugin, blocked } of pending) {
    process.stdout.write(
      `Cleanup pending for ${plugin} (disabled): t3-bridge could not remove what it added at these paths; ` +
        `run "t3-bridge disable ${plugin}" (or "t3-bridge uninstall") again once they are accessible:\n`,
    );
    for (const item of blocked) process.stdout.write(`  ${item.path} (${item.error})\n`);
  }
}

function noArguments(args: string[]): void {
  const { positionals } = parse({ args, allowPositionals: true, options: {} });
  if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
}

function cmdInstall(args: string[]): number {
  noArguments(args);
  const { result, notes } = install();
  if (result === "installed") process.stdout.write(`Installed t3-bridge in ${bridgeHome()}. No plugin is enabled.\n`);
  else if (result === "finished") process.stdout.write(`Finished the interrupted install of t3-bridge in ${bridgeHome()}. No plugin is enabled.\n`);
  else {
    process.stdout.write(`t3-bridge is already installed in ${bridgeHome()}.\n`);
    printCleanup(pendingCleanup());
  }
  printReport({ notes, warnings: [] });
  return EXIT_OK;
}

function cmdUninstall(args: string[]): number {
  noArguments(args);
  // Fails with a clear message when not installed.
  const { left, existedBefore, redirected, createdAs, finished } = uninstallAll(
    (id, report) => {
      process.stdout.write(`Disabled ${id}.\n`);
      printReport(report);
    },
    process.env,
    printReport,
  );
  if (redirected !== undefined) {
    process.stdout.write(
      `Removed t3-bridge's configuration. Kept ${redirected.at}: it is now a symbolic link to ${redirected.to}, ` +
        `so t3-bridge removes nothing through it.\n`,
    );
  } else if (createdAs !== undefined) {
    process.stdout.write(
      `Removed t3-bridge's configuration. Kept ${bridgeHome()}: install created ${createdAs}, which does not name this ` +
        `folder now, so t3-bridge does not remove it${left.length > 0 ? `; it holds ${left.join(", ")}` : ""}.\n`,
    );
  } else if (left.length > 0) {
    process.stdout.write(
      `Removed t3-bridge's configuration. Kept ${bridgeHome()} because it holds files t3-bridge did not add: ${left.join(", ")}\n`,
    );
  } else if (existedBefore) {
    process.stdout.write(`Uninstalled t3-bridge; kept the empty folder ${bridgeHome()}, which existed before install.\n`);
  } else if (finished === "install") {
    const where = existsSync(bridgeHome()) ? "in" : "next to";
    process.stdout.write(`Removed what an interrupted install left ${where} ${bridgeHome()}; t3-bridge is not installed.\n`);
  } else if (finished === "uninstall" && !existsSync(bridgeHome())) {
    process.stdout.write(`Finished the interrupted uninstall. Uninstalled t3-bridge; removed ${bridgeHome()}.\n`);
  } else process.stdout.write(`Uninstalled t3-bridge; removed ${bridgeHome()}.\n`);
  return EXIT_OK;
}

function cmdList(args: string[]): number {
  noArguments(args);
  const config = readConfig();
  const entries = Object.entries(config.plugins).sort(([a], [b]) => a.localeCompare(b));
  const enabled = entries.filter(([, entry]) => entry.enabled);
  const disabled = entries.filter(([, entry]) => !entry.enabled);
  if (enabled.length === 0) process.stdout.write("No plugins enabled.\n");
  for (const [id, entry] of enabled) {
    process.stdout.write(`${id}\t${entry.version}\tactivation: ${entry.applied}\tglobal\t${entry.dir}\n`);
  }
  if (disabled.length > 0) process.stdout.write(`Disabled: ${disabled.map(([id]) => id).join(", ")}\n`);
  printCleanup(pendingCleanup());
  const interrupted = interruptedNote();
  if (interrupted !== undefined) process.stdout.write(`${interrupted}\n`);
  return EXIT_OK;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined) {
    process.stderr.write(USAGE);
    return EXIT_USAGE;
  }
  if (command === "-h" || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return EXIT_OK;
  }
  if (command === "-v" || command === "--version") {
    process.stdout.write(`${await packageVersion()}\n`);
    return EXIT_OK;
  }
  const handler = handlers.get(command);
  if (handler === undefined) {
    process.stderr.write(`t3-bridge: unknown command: ${command}\nRun "t3-bridge --help" for usage.\n`);
    return EXIT_USAGE;
  }
  try {
    return await handler(rest);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`t3-bridge ${command}: ${error.message}\nRun "t3-bridge --help" for usage.\n`);
      return EXIT_USAGE;
    }
    process.stderr.write(`t3-bridge ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_FAILURE;
  }
}

async function packageVersion(): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

/** parseArgs that turns its errors into usage errors. */
export function parse<T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

process.exitCode = await main(process.argv.slice(2));
