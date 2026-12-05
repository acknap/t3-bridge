import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execute, type Invocation } from "./protocol.js";
import { enabled, home } from "./state.js";

export function diagnostic(message: string) {
  console.error(message);
  try {
    const dir = join(home, "logs");
    mkdirSync(dir, { mode: 0o700, recursive: true });
    appendFileSync(join(dir, "hooks.log"), new Date().toISOString() + " " + message.replaceAll("\n", "\\n") + "\n", { mode: 0o600 });
  } catch (error) {
    console.error("Could not write hook diagnostics: " + (error as Error).message);
  }
}

export async function hook(invocation: Invocation, moment: string, path: string, event: unknown) {
  try {
    await execute(invocation, path, "hook", moment, event, home);
  } catch (error) {
    diagnostic((error as Error).message);
  }
}

export async function dispatch(moment: string, event: unknown, plugins = enabled(diagnostic)) {
  await Promise.all(plugins.map(({ plugin, config }) => {
    const path = plugin.hooks[moment];
    if (path) return hook({ plugin, config }, moment, path, event);
  }));
}

export async function lifecycle(invocation: Invocation, moment: "plugin.enabled" | "plugin.disabled") {
  const path = invocation.plugin.hooks[moment];
  if (path) await hook(invocation, moment, path, { pluginId: invocation.plugin.id, occurredAt: new Date().toISOString() });
}
