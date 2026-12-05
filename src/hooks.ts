import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { bridgeHome } from "./home.ts";
import type { Plugin } from "./manifest.ts";
import { enabledPlugins } from "./plugins.ts";
import { callExecutable, requestFor } from "./protocol.ts";

export interface HookOutcome {
  plugin: string;
  ok: boolean;
  message?: string;
}

export function log(line: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = join(bridgeHome(env), "logs");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "hooks.log"), `${new Date().toISOString()}\t${line}\n`);
}

/** Runs one hook. A failure is logged and returned, never thrown: hooks only react. */
export async function runHook(
  plugin: Plugin,
  name: string,
  file: string,
  event: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookOutcome> {
  const id = plugin.manifest.id;
  try {
    const response = await callExecutable(plugin, file, requestFor(plugin, "hook", name, event, env), env);
    if (!response.ok) {
      log(`${name}\t${id}\tfailed\t${response.error.message}`, env);
      return { plugin: id, ok: false, message: response.error.message };
    }
    return { plugin: id, ok: true };
  } catch (error) {
    const message = (error as Error).message;
    log(`${name}\t${id}\tfailed\t${message.replace(/\n/g, " ")}`, env);
    return { plugin: id, ok: false, message };
  }
}

/**
 * Announces a moment or custom event to every enabled plugin that declared a hook for it.
 * Hooks run in parallel; a failing or timed-out hook does not affect the others.
 */
export async function dispatch(name: string, event: unknown, env: NodeJS.ProcessEnv = process.env): Promise<HookOutcome[]> {
  const listeners = enabledPlugins(env).filter((plugin) => plugin.manifest.hooks[name] !== undefined);
  return Promise.all(listeners.map((plugin) => runHook(plugin, name, plugin.manifest.hooks[name]!, event, env)));
}
