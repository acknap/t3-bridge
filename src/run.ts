import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { BridgeError, type Config, type Env } from "./home.ts";
import { skillBody } from "./manifest.ts";
import { loadEnabled } from "./plugins.ts";

export interface RunOptions {
  pluginId: string;
  task: string;
  project: string;
  provider?: string;
  model?: string;
  options?: string[];
  wait?: boolean;
  t3BaseDir?: string;
  env?: Env;
}

/** The first message of a `t3-bridge run` thread: the plugin's entry skill, then the task. */
export function firstMessage(config: Config, pluginId: string, task: string, env: Env = process.env): string {
  const plugin = loadEnabled(config, env).find((p) => p.manifest.id === pluginId);
  if (!plugin) throw new BridgeError(`plugin "${pluginId}" is not enabled`);
  const { manifest } = plugin;
  const entry = manifest.skills.find((s) => s.name === manifest.entrySkill) ?? (manifest.skills.length === 1 ? manifest.skills[0] : undefined);
  if (!entry) throw new BridgeError(`plugin "${pluginId}" has no entry skill to start a thread with`);
  return [`Follow the skill \`${entry.name}\` from the t3-bridge plugin \`${pluginId}\`:`, "", skillBody(entry), "", "---", "", task].join("\n");
}

/** Arguments for `t3 thread start`, the documented T3 CLI. */
export function threadStartArgs(options: RunOptions, message: string): string[] {
  const args = ["thread", "start"];
  if (options.t3BaseDir) args.push("--base-dir", options.t3BaseDir);
  if (options.provider) args.push("--provider", options.provider);
  if (options.model) args.push("--model", options.model);
  for (const option of options.options ?? []) args.push("--option", option);
  if (options.wait) args.push("--wait");
  args.push(resolve(options.project), message);
  return args;
}

/** Start a T3 thread whose first message carries the plugin's entry skill. Resolves with t3's exit code. */
export function runThread(config: Config, options: RunOptions): Promise<number> {
  const env = options.env ?? process.env;
  if ((options.provider === undefined) !== (options.model === undefined)) {
    throw new BridgeError("--provider and --model go together (T3 requires both or neither)");
  }
  const message = firstMessage(config, options.pluginId, options.task, env);
  const t3 = env.T3_BRIDGE_T3_BIN && env.T3_BRIDGE_T3_BIN !== "" ? env.T3_BRIDGE_T3_BIN : "t3";
  return new Promise((resolvePromise, reject) => {
    const child = spawn(t3, threadStartArgs(options, message), { stdio: "inherit", env });
    child.on("error", (error) => reject(new BridgeError(`cannot run "${t3}": ${error.message}`)));
    child.on("close", (code) => resolvePromise(code ?? 1));
  });
}
