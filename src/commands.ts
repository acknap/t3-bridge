import { BridgeError } from "./home.ts";
import { enabledPlugins } from "./plugins.ts";
import { callExecutable, requestFor } from "./protocol.ts";

export interface CommandInfo {
  name: string;
  plugin: string;
  description: string;
}

export function listCommands(env: NodeJS.ProcessEnv = process.env): CommandInfo[] {
  return enabledPlugins(env).flatMap((plugin) =>
    Object.entries(plugin.manifest.commands).map(([name, spec]) => ({
      name,
      plugin: plugin.manifest.id,
      description: spec.description,
    })),
  );
}

/** Runs a command of an enabled plugin and returns its output. A failed response is thrown. */
export async function runCommand(name: string, input: unknown, env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  const owners = enabledPlugins(env).filter((plugin) => plugin.manifest.commands[name] !== undefined);
  if (owners.length === 0) throw new BridgeError(`command "${name}" not found in any enabled plugin`);
  if (owners.length > 1) {
    throw new BridgeError(
      `command "${name}" is declared by several enabled plugins: ${owners.map((plugin) => plugin.manifest.id).join(", ")}`,
    );
  }
  const plugin = owners[0]!;
  const response = await callExecutable(
    plugin,
    plugin.manifest.commands[name]!.run,
    requestFor(plugin, "command", name, input, env),
    env,
  );
  if (!response.ok) throw new BridgeError(`plugin ${plugin.manifest.id}: command "${name}" failed: ${response.error.message}`);
  return response.output;
}
