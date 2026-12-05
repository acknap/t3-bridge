#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkPlugin } from "./check.ts";
import { listCommands, runCommand } from "./commands.ts";
import { connectionFromEnv, T3Events } from "./events.ts";
import { dispatch } from "./hooks.ts";
import { type Activation, BridgeError, loadConfig, packageRoot } from "./home.ts";
import { disable, enable, enabledPlugins, install, uninstall } from "./plugins.ts";
import { runThread } from "./run.ts";
import { newPlugin } from "./scaffold.ts";
import { serve } from "./serve.ts";

const HELP = `t3-bridge — plugins for T3 Code (unofficial)

Usage: t3-bridge <command> [options]

Setup
  install                          Create t3-bridge's own folder. Changes nothing else.
  uninstall                        Disable every plugin and remove everything t3-bridge added.
  list                             Show enabled plugins.

Plugins
  enable <path|example-id>         Enable a plugin (all projects by default).
      --activation always|auto|manual   Override the plugin's activation.
      --project <dir>              Enable for this project only (repeatable).
  disable <id>                     Disable a plugin and remove what it added.
  plugin new <id> [--dir <dir>]    Create a working plugin to start from.
  plugin check <dir>               Validate a plugin and run each executable once.

Using plugins
  call <command> [json]            Run a plugin command and print its output.
  commands                         List the commands of enabled plugins.
  emit <event> [json]              Send a custom event to every plugin that handles it.
  run --plugin <id> [--project <dir>] [--provider <id> --model <slug>] [--option k=v] [--wait] <task>
                                   Start a T3 thread whose first message holds the plugin's entry skill.
  serve [--t3-url <url>] [--no-events]
                                   Deliver T3 events and schedules to hooks until stopped.
  events                           List the T3 events this server offers (checks the connection).

Environment: T3_BRIDGE_HOME (default ~/.t3-bridge), T3_BRIDGE_T3_URL, T3_BRIDGE_T3_BIN,
T3_BRIDGE_T3_BASE_DIR, T3_BRIDGE_TIMEOUT_MS (default 30000).
`;

function parseJson(text: string | undefined, what: string): unknown {
  if (text === undefined) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BridgeError(`${what} must be JSON, got: ${text}`);
  }
}

function printNotes(notes: string[]): void {
  for (const note of notes) process.stderr.write(`note: ${note}\n`);
}

const ACTIVATIONS = ["always", "auto", "manual"];

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "--version":
    case "version": {
      const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));
      process.stdout.write(`${pkg.version}\n`);
      return 0;
    }
    case "install":
      process.stdout.write(install() ? "t3-bridge installed. No plugin is enabled.\n" : "t3-bridge is already installed.\n");
      return 0;
    case "uninstall":
      printNotes(await uninstall());
      process.stdout.write("t3-bridge uninstalled.\n");
      return 0;
    case "list": {
      const config = loadConfig();
      const plugins = enabledPlugins();
      if (plugins.length === 0) {
        process.stdout.write("No plugin is enabled.\n");
        return 0;
      }
      for (const plugin of plugins) {
        const scope = config.plugins[plugin.manifest.id]?.projects?.join(", ") ?? "all projects";
        process.stdout.write(`${plugin.manifest.id}\t${plugin.manifest.version}\t${plugin.activation}\t${scope}\t${plugin.dir}\n`);
      }
      return 0;
    }
    case "enable": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { activation: { type: "string" }, project: { type: "string", multiple: true } },
      });
      if (positionals.length !== 1) throw new BridgeError("usage: t3-bridge enable <path|example-id> [--activation m] [--project dir]");
      if (values.activation && !ACTIVATIONS.includes(values.activation)) {
        throw new BridgeError(`--activation must be one of ${ACTIVATIONS.join(", ")}`);
      }
      const notes = await enable(positionals[0]!, {
        activation: values.activation as Activation | undefined,
        projects: values.project,
      });
      printNotes(notes);
      process.stdout.write(`enabled ${positionals[0]}\n`);
      return 0;
    }
    case "disable": {
      if (rest.length !== 1) throw new BridgeError("usage: t3-bridge disable <id>");
      printNotes(await disable(rest[0]!));
      process.stdout.write(`disabled ${rest[0]}\n`);
      return 0;
    }
    case "call": {
      if (rest.length < 1 || rest.length > 2) throw new BridgeError("usage: t3-bridge call <command> [json]");
      const output = await runCommand(rest[0]!, parseJson(rest[1], "input"));
      if (output !== undefined) process.stdout.write(typeof output === "string" ? output.endsWith("\n") ? output : `${output}\n` : `${JSON.stringify(output, null, 2)}\n`);
      return 0;
    }
    case "commands":
      for (const info of listCommands()) process.stdout.write(`${info.name}\t${info.plugin}\t${info.description}\n`);
      return 0;
    case "emit": {
      if (rest.length < 1 || rest.length > 2) throw new BridgeError("usage: t3-bridge emit <event> [json]");
      const outcomes = await dispatch(rest[0]!, parseJson(rest[1], "event"));
      for (const outcome of outcomes) {
        process.stdout.write(`${outcome.plugin}\t${outcome.ok ? "ok" : `failed: ${outcome.message}`}\n`);
      }
      return outcomes.every((outcome) => outcome.ok) ? 0 : 1;
    }
    case "run": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          plugin: { type: "string" },
          project: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
          option: { type: "string", multiple: true },
          wait: { type: "boolean" },
        },
      });
      if (!values.plugin || positionals.length !== 1) throw new BridgeError('usage: t3-bridge run --plugin <id> [--project <dir>] "<task>"');
      return runThread({
        plugin: values.plugin,
        task: positionals[0]!,
        project: values.project ?? process.cwd(),
        provider: values.provider,
        model: values.model,
        options: values.option,
        wait: values.wait,
      });
    }
    case "serve": {
      const { values } = parseArgs({
        args: rest,
        options: { "t3-url": { type: "string" }, "no-events": { type: "boolean" } },
      });
      const controller = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
      process.stderr.write("t3-bridge serve: running (Ctrl+C to stop)\n");
      await serve({ url: values["t3-url"], noEvents: values["no-events"], signal: controller.signal });
      return 0;
    }
    case "events": {
      const result = await new T3Events(connectionFromEnv()).list();
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    case "plugin": {
      const [sub, ...args] = rest;
      if (sub === "new") {
        const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { dir: { type: "string" } } });
        if (positionals.length !== 1) throw new BridgeError("usage: t3-bridge plugin new <id> [--dir <dir>]");
        const created = newPlugin(positionals[0]!, values.dir ?? process.cwd());
        process.stdout.write(`created ${created}\nnext: t3-bridge plugin check ${created}\n`);
        return 0;
      }
      if (sub === "check") {
        if (args.length !== 1) throw new BridgeError("usage: t3-bridge plugin check <dir>");
        const problems = await checkPlugin(args[0]!);
        if (problems.length === 0) {
          process.stdout.write(`ok: ${args[0]}\n`);
          return 0;
        }
        for (const problem of problems) process.stderr.write(`problem: ${problem.where}: ${problem.message}\n`);
        return 1;
      }
      throw new BridgeError("usage: t3-bridge plugin new|check ...");
    }
    default:
      throw new BridgeError(`unknown command "${command}". Run: t3-bridge --help`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: Error) => {
    process.stderr.write(`t3-bridge: ${error.message}\n`);
    process.exit(error instanceof BridgeError ? 2 : 1);
  },
);
