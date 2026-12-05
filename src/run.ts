import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { entrySkillOf } from "./activation.ts";
import { BridgeError } from "./home.ts";
import { enabledPlugins } from "./plugins.ts";

export interface RunOptions {
  plugin: string;
  task: string;
  project: string;
  provider?: string;
  model?: string;
  options?: string[];
  wait?: boolean;
}

/** The first message of a `run --plugin` thread: the entry skill's text, then the task. */
export function firstMessage(pluginId: string, task: string, env: NodeJS.ProcessEnv = process.env): string {
  const plugin = enabledPlugins(env).find((candidate) => candidate.manifest.id === pluginId);
  if (!plugin) throw new BridgeError(`plugin ${pluginId} is not enabled`);
  const skill = entrySkillOf(plugin, "manual");
  if (!skill) throw new BridgeError(`plugin ${pluginId} has no skills to start a thread with`);
  const body = readFileSync(join(plugin.dir, plugin.manifest.skills!, skill, "SKILL.md"), "utf8").trim();
  return `${body}\n\n---\n\n${task}`;
}

/** Builds the documented `t3 thread start` arguments. */
export function threadStartArgs(options: RunOptions, message: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const args = ["thread", "start"];
  if (options.provider || options.model) {
    if (!options.provider || !options.model) throw new BridgeError("--provider and --model must be given together");
    args.push("--provider", options.provider, "--model", options.model);
    for (const option of options.options ?? []) args.push("--option", option);
  }
  if (options.wait) args.push("--wait");
  if (env.T3_BRIDGE_T3_BASE_DIR) args.push("--base-dir", env.T3_BRIDGE_T3_BASE_DIR);
  args.push(options.project, message);
  return args;
}

/** Starts a T3 thread through the `t3` CLI and returns its exit code. */
export function runThread(options: RunOptions, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const args = threadStartArgs(options, firstMessage(options.plugin, options.task, env), env);
  return new Promise((resolve, reject) => {
    const child = spawn(env.T3_BRIDGE_T3_BIN ?? "t3", args, { stdio: "inherit", env });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}
