import { readConfig, type Env, type PluginEntry } from "./home.ts";
import { effectiveConfig, loadRecordedManifest, ManifestError, type Manifest } from "./manifest.ts";
import { callExecutable, timeoutFromEnv, type Request } from "./protocol.ts";
import { own } from "./records.ts";

export interface RunOptions {
  env?: Env;
  onStderr?: (chunk: Buffer) => void;
}

/**
 * Runs command `name` of the enabled plugin that declares it and returns the command's output. Each enabled
 * plugin is read from the folder recorded for its id, and only if that folder still holds the plugin with
 * that id (see loadRecordedManifest).
 */
export async function runCommand(name: string, input: unknown, options: RunOptions = {}): Promise<unknown> {
  const env = options.env ?? process.env;
  const timeoutMs = timeoutFromEnv(env);
  const config = readConfig(env);
  const matches: { manifest: Manifest; entry: PluginEntry }[] = [];
  const broken: string[] = [];
  for (const [id, entry] of Object.entries(config.plugins)) {
    if (!entry.enabled) continue;
    let manifest: Manifest;
    try {
      manifest = loadRecordedManifest(id, entry.dir);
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
    const note = broken.length > 0 ? ` (enabled plugins skipped: ${broken.join("; ")})` : "";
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
  const response = await callExecutable(own(manifest.commands, name)!.run, request, callOptions);
  if (!response.ok) throw new Error(`plugin "${manifest.id}": command "${name}" failed: ${response.error.message}`);
  return response.output;
}
