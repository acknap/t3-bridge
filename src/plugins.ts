import { resolve, sep } from "node:path";
import { BridgeError, type Config, type Env, type PluginRecord, enabledPlugins } from "./home.ts";
import { type Manifest, effectiveConfig, inspectPlugin } from "./manifest.ts";
import { type CommandRequest, type HookRequest, callExecutable, logLine, pluginInfo } from "./protocol.ts";

export interface LoadedPlugin {
  record: PluginRecord;
  manifest: Manifest;
}

/** Enabled plugins whose manifest is still valid. Invalid ones are reported once in the log and skipped. */
export function loadEnabled(config: Config, env: Env = process.env): LoadedPlugin[] {
  const loaded: LoadedPlugin[] = [];
  for (const record of enabledPlugins(config)) {
    const { manifest, problems } = inspectPlugin(record.dir);
    if (manifest === undefined || problems.length > 0) {
      logLine("errors.log", [record.id, `plugin.json is no longer valid: ${problems.map((p) => `${p.field}: ${p.message}`).join("; ")}`], env);
      continue;
    }
    loaded.push({ record, manifest });
  }
  return loaded;
}

export function inScope(record: PluginRecord, cwd: string): boolean {
  if (record.projects.length === 0) return true;
  const dir = resolve(cwd);
  return record.projects.some((project) => dir === project || dir.startsWith(project + sep));
}

/** Run a plugin command by name. Returns the command's output. */
export async function runCommand(config: Config, name: string, input: unknown, cwd: string, env: Env = process.env): Promise<unknown> {
  const plugins = loadEnabled(config, env);
  const owners = plugins.filter((p) => name in p.manifest.commands);
  if (owners.length === 0) throw new BridgeError(`command "${name}" not found among enabled plugins`);
  if (owners.length > 1) {
    throw new BridgeError(`command "${name}" is declared by several plugins: ${owners.map((o) => o.manifest.id).join(", ")}`);
  }
  const owner = owners[0] as LoadedPlugin;
  if (!inScope(owner.record, cwd)) {
    throw new BridgeError(`command "${name}" belongs to plugin "${owner.manifest.id}", which is enabled only for ${owner.record.projects.join(", ")}`);
  }
  const spec = owner.manifest.commands[name]!;
  const request: CommandRequest = {
    apiVersion: 1,
    type: "command",
    name,
    plugin: pluginInfo(owner.manifest, effectiveConfig(owner.manifest, owner.record.config), env),
    cwd: resolve(cwd),
    input,
  };
  const { response } = await callExecutable(resolve(owner.manifest.dir, spec.run), request, { cwd: resolve(cwd), env });
  if (!response.ok) throw new BridgeError(`${owner.manifest.id}: ${response.error.message}`);
  return response.output;
}

export interface HookResult {
  plugin: string;
  ok: boolean;
  message?: string;
}

export async function callHook(plugin: LoadedPlugin, name: string, file: string, event: Record<string, unknown>, env: Env): Promise<HookResult> {
  const request: HookRequest = {
    apiVersion: 1,
    type: "hook",
    name,
    plugin: pluginInfo(plugin.manifest, effectiveConfig(plugin.manifest, plugin.record.config), env),
    event,
  };
  try {
    const { response } = await callExecutable(resolve(plugin.manifest.dir, file), request, { env });
    if (response.ok) return { plugin: plugin.manifest.id, ok: true };
    logLine("hooks.log", [plugin.manifest.id, name, `error: ${response.error.message}`], env);
    return { plugin: plugin.manifest.id, ok: false, message: response.error.message };
  } catch (error) {
    const message = (error as Error).message;
    logLine("hooks.log", [plugin.manifest.id, name, `failed: ${message}`], env);
    return { plugin: plugin.manifest.id, ok: false, message };
  }
}

/**
 * Call every hook declared for `name`, in parallel. Hooks only react: one failing or timing out never
 * stops the others, and failures are logged to $T3_BRIDGE_HOME/logs/hooks.log.
 */
export async function dispatch(
  config: Config,
  name: string,
  event: Record<string, unknown>,
  options: { env?: Env; only?: string } = {},
): Promise<HookResult[]> {
  const env = options.env ?? process.env;
  const targets = loadEnabled(config, env).filter(
    (p) => (options.only === undefined || p.manifest.id === options.only) && name in p.manifest.hooks,
  );
  return Promise.all(targets.map((plugin) => callHook(plugin, name, plugin.manifest.hooks[name]!, event, env)));
}
