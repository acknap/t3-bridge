#!/usr/bin/env node
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { authorize, endpoint } from "./auth.js";
import { lifecycle, diagnostic, dispatch } from "./hooks.js";
import { activation, builtinMoments, eventName } from "./manifest.js";
import { execute } from "./protocol.js";
import { checkPlugin, newPlugin } from "./scaffold.js";
import { serve } from "./serve.js";
import { disable, enable, enabled, home, install, status, uninstall } from "./state.js";

const help = [
  "Usage: t3-bridge <command>",
  "  install | uninstall | list",
  "  enable <path-or-id> [--activation always|auto|manual]",
  "  disable <id>",
  "  call <name> [json]",
  "  emit <custom-event> [json]",
  "  plugin new <id> [--dir <parent>] | plugin check <dir>",
  "  auth [--t3-url <url>] [--callback-port <port>]",
  "  serve [--t3-url <url> | --local]",
  "  run --plugin <id> [--project <dir-or-id>] [--provider <id> --model <slug>] [--option <id=value>] <task>",
].join("\n");
const string = { type: "string" } as const;

function expect(values: string[], min: number, max = min) {
  if (values.length < min || values.length > max) throw new Error("Invalid arguments. See t3-bridge --help.");
}

function payload(raw?: string): unknown {
  if (raw === undefined) return {};
  try { return JSON.parse(raw); }
  catch { throw new Error("Invalid JSON argument"); }
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function realpath(file: string) {
  try { return realpathSync(file); }
  catch { return undefined; }
}

/** The installed `t3-bridge` command that runs this script: the path it was started by, or the first match on PATH. */
function installedCommand() {
  const script = process.argv[1];
  if (script && basename(script) === "t3-bridge") return resolve(script);
  const self = script && realpath(script);
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, "t3-bridge");
    if (existsSync(candidate) && realpath(candidate) === self) return candidate;
  }
  return undefined;
}

/** A shell line that reports whether the PATH of the running T3 background service contains the command's directory. */
function serviceCheck(directory: string) {
  return "tr '\\0' '\\n' < /proc/\"$(systemctl --user show --property MainPID --value t3code.service)\"/environ" +
    " | sed -n 's/^PATH=//p' | tr ':' '\\n' | grep -qxF " + shellQuote(directory) +
    " && echo 't3-bridge: found on the PATH of t3code.service' || echo 't3-bridge: not found on the PATH of t3code.service'";
}

function t3Url(value?: string) {
  return endpoint(value ?? process.env.T3_BRIDGE_T3_URL ?? "http://127.0.0.1:3773");
}

async function main([command, ...args]: string[]) {
  if (!command || command === "--help" || command === "-h") {
    console.log(help);
    return;
  }
  if (command === "plugin") {
    const [subcommand, ...remaining] = args;
    const { values, positionals } = parseArgs({
      args: remaining, allowPositionals: true, options: subcommand === "new" ? { dir: string } : {},
    });
    expect(positionals, 1);
    if (subcommand === "check") {
      await checkPlugin(positionals[0]);
      console.log("Plugin check passed");
    } else if (subcommand === "new") console.log(newPlugin(positionals[0], typeof values.dir === "string" ? values.dir : process.cwd()));
    else throw new Error("Expected plugin new or plugin check");
    return;
  }
  if (command === "enable") {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { activation: string } });
    expect(positionals, 1);
    const mode = values.activation === undefined ? undefined : activation(values.activation, () => {
      throw new Error("Activation must be always, auto or manual");
    });
    const plugin = enable(positionals[0], mode, console.error);
    if (plugin) {
      const invocation = enabled(diagnostic).find(item => item.id === plugin.id);
      if (invocation) await lifecycle(invocation, "plugin.enabled");
      console.log("Enabled " + plugin.id);
    } else console.log("Plugin already enabled");
    return;
  }
  if (command === "run") {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { plugin: string, project: string, provider: string, model: string, option: { ...string, multiple: true } },
    });
    expect(positionals, 1);
    if (!values.plugin) throw new Error("run requires --plugin");
    if (Boolean(values.provider) !== Boolean(values.model) || (values.option?.length && !values.provider)) {
      throw new Error("Pass --provider and --model together, including when using --option");
    }
    const invocation = enabled(diagnostic).find(item => item.id === values.plugin);
    if (!invocation) throw new Error("Plugin is not enabled: " + values.plugin);
    const entry = invocation.plugin.skills.find(skill => skill.name === invocation.plugin.entrySkill);
    if (!entry) throw new Error(invocation.id + ": no entry skill");
    const flags = values.provider ? ["--provider", values.provider, "--model", values.model!] : [];
    for (const option of values.option ?? []) flags.push("--option", option);
    const skill = readFileSync(join(entry.path, "SKILL.md"), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
    const result = spawnSync(process.env.T3_BRIDGE_T3_BIN ?? "t3", [
      "thread", "start", ...flags, "--", values.project ?? process.cwd(), "-",
    ], { input: skill + "\n\n" + positionals[0], stdio: ["pipe", "inherit", "inherit"] });
    if (result.error) throw result.error;
    if (result.signal) throw new Error("t3 thread start terminated with " + result.signal);
    process.exitCode = result.status ?? 1;
    return;
  }
  if (command === "serve" || command === "auth") {
    const options = { "t3-url": string, local: { type: "boolean" } as const, "callback-port": string };
    const { values } = parseArgs({ args, options });
    if (command === "serve") {
      if (values["callback-port"] !== undefined || (values.local && values["t3-url"])) throw new Error("Invalid serve options");
      await serve(values.local ? undefined : t3Url(values["t3-url"]));
    } else {
      if (values.local) throw new Error("--local applies only to serve");
      const port = Number(values["callback-port"] ?? 0);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid callback port");
      await authorize(t3Url(values["t3-url"]), port);
    }
    return;
  }
  switch (command) {
    case "install":
      expect(args, 0);
      install();
      console.log("Installed in " + home);
      {
        const command = installedCommand();
        if (!command) console.log("The t3-bridge command is not on PATH. Install the package as the README says.");
        else {
          console.log("The t3-bridge command is " + command);
          console.log("If T3 runs as a background service, check that its agents find this command:");
          console.log("  " + serviceCheck(dirname(command)));
        }
      }
      break;
    case "uninstall":
      expect(args, 0);
      await uninstall(console.error, invocation => lifecycle(invocation, "plugin.disabled"));
      console.log("Uninstalled t3-bridge");
      break;
    case "list": {
      expect(args, 0);
      const plugins = status();
      if (!plugins.length) console.log("No plugins enabled");
      for (const plugin of plugins) console.log(plugin.id + "\t" + plugin.activation + "\t" + plugin.status + "\t" + plugin.dir);
      break;
    }
    case "disable": {
      expect(args, 1);
      const invocation = enabled(diagnostic).find(item => item.id === args[0]);
      const dir = disable(args[0], console.error);
      if (invocation && dir) await lifecycle(invocation, "plugin.disabled");
      console.log("Disabled " + args[0]);
      break;
    }
    case "call": {
      expect(args, 1, 2);
      const input = payload(args[1]);
      const candidates = enabled(diagnostic).filter(({ plugin }) => plugin.commands[args[0]]);
      if (!candidates.length) throw new Error("Command not found: " + args[0]);
      if (candidates.length > 1) throw new Error("Ambiguous command " + args[0] + " in " + candidates.map(candidate => candidate.id).join(", "));
      const invocation = candidates[0];
      const result = await execute(invocation, invocation.plugin.commands[args[0]].run, "command", args[0], input, home);
      if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result));
      break;
    }
    case "emit":
      expect(args, 1, 2);
      if (!eventName.test(args[0]) || builtinMoments.has(args[0])) throw new Error("Expected a custom event name");
      await dispatch(args[0], payload(args[1]));
      break;
    default:
      throw new Error("Unknown command " + command + ". See t3-bridge --help.");
  }
}

try { await main(process.argv.slice(2)); }
catch (error) {
  console.error("t3-bridge: " + (error as Error).message);
  process.exitCode = 1;
}
