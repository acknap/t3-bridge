import { readConfig, type Env, type PluginEntry } from "./home.ts";
import { canonicalPath } from "./activation.ts";
import { effectiveConfig, loadManifest, ManifestError, type Manifest } from "./manifest.ts";
import { callExecutable, timeoutFromEnv, type Request } from "./protocol.ts";
import { relative, isAbsolute } from "node:path";

export interface RunOptions {
  env?: Env;
  /** The folder the command is called from; project-scoped plugins count only inside their projects. */
  cwd?: string;
  onStderr?: (chunk: Buffer) => void;
}

/** True if the plugin is enabled for `cwd`: globally, or for a project that holds `cwd`. */
export function inScope(entry: PluginEntry, cwd: string): boolean {
  if (entry.projects === undefined) return true;
  const here = canonicalPath(cwd);
  return entry.projects.some((project) => {
    const rel = relative(project, here);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/** Runs command `name` of the enabled plugin that declares it and returns the command's output. */
export async function runCommand(name: string, input: unknown, options: RunOptions = {}): Promise<unknown> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = timeoutFromEnv(env);
  const config = readConfig(env);
  const matches: { manifest: Manifest; entry: PluginEntry }[] = [];
  const broken: string[] = [];
  for (const entry of Object.values(config.plugins)) {
    if (!entry.enabled || !inScope(entry, cwd)) continue;
    let manifest: Manifest;
    try {
      manifest = loadManifest(entry.dir);
    } catch (error) {
      if (error instanceof ManifestError) {
        broken.push(error.message);
        continue;
      }
      throw error;
    }
    if (Object.hasOwn(manifest.commands, name)) matches.push({ manifest, entry });
  }
  if (matches.length === 0) {
    const note = broken.length > 0 ? ` (plugins whose manifest could not be read: ${broken.join("; ")})` : "";
    throw new Error(`command "${name}" not found in any enabled plugin${note}`);
  }
  if (matches.length > 1) {
    const ids = matches.map((match) => match.manifest.id).sort();
    throw new Error(`command "${name}" is declared by several enabled plugins: ${ids.join(", ")}; disable all but one`);
  }
  const { manifest, entry } = matches[0]!;
  const request: Request = {
    apiVersion: 1,
    type: "command",
    name,
    plugin: { id: manifest.id, dir: manifest.dir, config: effectiveConfig(manifest, entry.config) },
    input,
  };
  const callOptions = options.onStderr === undefined ? { timeoutMs, env } : { timeoutMs, env, onStderr: options.onStderr };
  const response = await callExecutable(manifest.commands[name]!.run, request, callOptions);
  if (!response.ok) throw new Error(`plugin "${manifest.id}": command "${name}" failed: ${response.error.message}`);
  return response.output;
}
