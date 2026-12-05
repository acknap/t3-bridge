import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyPlugin, recordEntries, removePlugin, undo } from "./activation.ts";
import { dispatch } from "./hooks.ts";
import {
  type Activation,
  BridgeError,
  bridgeHome,
  isInstalled,
  loadConfig,
  packageRoot,
  saveConfig,
  saveLedger,
} from "./home.ts";
import { loadPlugin, type Plugin } from "./manifest.ts";

export interface EnabledPlugin extends Plugin {
  activation: Activation;
  projects?: string[];
}

/** A path to a plugin folder, or the id of a bundled example. */
export function resolvePluginDir(pathOrId: string): string {
  const asPath = resolve(pathOrId);
  if (existsSync(join(asPath, "plugin.json"))) return asPath;
  const example = join(packageRoot(), "examples", pathOrId);
  if (existsSync(join(example, "plugin.json"))) return example;
  throw new BridgeError(`no plugin at ${asPath}, and no bundled example named "${pathOrId}"`);
}

export function enabledPlugins(env: NodeJS.ProcessEnv = process.env): EnabledPlugin[] {
  const config = loadConfig(env);
  return Object.entries(config.plugins).map(([id, entry]) => {
    const plugin = loadPlugin(entry.path);
    if (plugin.manifest.id !== id) {
      throw new BridgeError(`plugin at ${entry.path} now has id "${plugin.manifest.id}", expected "${id}"`);
    }
    return { ...plugin, activation: entry.activation ?? plugin.manifest.activation, projects: entry.projects };
  });
}

export interface EnableOptions {
  activation?: Activation;
  projects?: string[];
}

export async function enable(
  pathOrId: string,
  options: EnableOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const config = loadConfig(env);
  const plugin = loadPlugin(resolvePluginDir(pathOrId));
  const id = plugin.manifest.id;
  if (config.plugins[id]) throw new BridgeError(`plugin ${id} is already enabled; disable it first`);
  const activation = options.activation ?? plugin.manifest.activation;
  const projects = options.projects?.map((project) => resolve(project));

  const notes: string[] = [];
  const scopes = projects ? projects.map((project) => ({ project })) : [{}];
  const added = [];
  try {
    for (const scope of scopes) {
      const result = applyPlugin(plugin, activation, scope, env);
      added.push(...result.entries);
      notes.push(...result.notes);
    }
  } catch (error) {
    // A later scope failed: undo the scopes already applied, so enable is all or nothing.
    undo(added);
    throw error;
  }
  recordEntries(added, env);
  config.plugins[id] = {
    path: plugin.dir,
    ...(projects ? { projects } : {}),
    ...(options.activation ? { activation: options.activation } : {}),
  };
  saveConfig(config, env);
  await dispatch("plugin.enabled", { pluginId: id, activation, projects: projects ?? null }, env);
  return notes;
}

export async function disable(id: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const config = loadConfig(env);
  if (!config.plugins[id]) throw new BridgeError(`plugin ${id} is not enabled`);
  // Every enabled plugin, including this one, hears the disable before the plugin is removed.
  await dispatch("plugin.disabled", { pluginId: id }, env);
  const notes = removePlugin(id, env);
  delete config.plugins[id];
  saveConfig(config, env);
  return notes;
}

export function install(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isInstalled(env)) return false;
  saveLedger({ entries: [] }, env);
  saveConfig({ plugins: {} }, env);
  return true;
}

export async function uninstall(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  if (!isInstalled(env)) return [];
  const notes: string[] = [];
  for (const id of Object.keys(loadConfig(env).plugins)) notes.push(...(await disable(id, env)));
  rmSync(bridgeHome(env), { recursive: true, force: true });
  return notes;
}
