import { accessSync, constants } from "node:fs";
import { relative } from "node:path";
import { effectiveConfig, validateManifest, type Manifest, type Problem } from "./manifest.ts";
import { callExecutable, CallError, timeoutFromEnv, type Request } from "./protocol.ts";

export interface CheckOptions {
  timeoutMs?: number;
  /** Receives one line per executable that ran correctly. */
  onNote?: (line: string) => void;
  onStderr?: (chunk: Buffer) => void;
}

interface Executable {
  /** The manifest field that declares it, for messages. */
  field: string;
  /** What the note calls it, for example `command demo.hello`. */
  label: string;
  path: string;
  request: Request;
}

/**
 * Validates the plugin in `dir` and runs each of its executables once with a sample request.
 * Returns every problem found; an empty list means the plugin passed.
 */
export async function checkPlugin(dir: string, options: CheckOptions = {}): Promise<Problem[]> {
  const { manifest, problems } = validateManifest(dir);
  if (manifest === undefined) return problems;
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv();
  const note = options.onNote ?? (() => {});

  for (const executable of executables(manifest)) {
    try {
      accessSync(executable.path, constants.X_OK);
    } catch {
      const rel = relative(manifest.dir, executable.path);
      problems.push({ path: executable.path, message: `${executable.field}: "${rel}" is not executable (run: chmod +x ${rel})` });
      continue;
    }
    try {
      const callOptions = options.onStderr === undefined ? { timeoutMs } : { timeoutMs, onStderr: options.onStderr };
      const response = await callExecutable(executable.path, executable.request, callOptions);
      if (response.ok) note(`ok: ${executable.label}`);
      else note(`ok: ${executable.label} (answered ok: false to the sample request: ${response.error.message})`);
    } catch (error) {
      if (!(error instanceof CallError)) throw error;
      problems.push({ path: executable.path, message: `${executable.field}: ${error.message}` });
    }
  }
  return problems;
}

function executables(manifest: Manifest): Executable[] {
  const plugin = { id: manifest.id, dir: manifest.dir, config: effectiveConfig(manifest) };
  const list: Executable[] = [];
  for (const [name, command] of Object.entries(manifest.commands)) {
    list.push({
      field: `commands.${name}.run`,
      label: `command ${name}`,
      path: command.run,
      request: { apiVersion: 1, type: "command", name, plugin, input: {} },
    });
  }
  for (const [name, path] of Object.entries(manifest.hooks)) {
    list.push({
      field: `hooks.${name}`,
      label: `hook ${name}`,
      path,
      request: { apiVersion: 1, type: "hook", name, plugin, event: { name, sample: true } },
    });
  }
  manifest.schedule.forEach((entry, index) => {
    list.push({
      field: `hooks.schedule[${index}].run`,
      label: `schedule ${entry.cron}`,
      path: entry.run,
      request: { apiVersion: 1, type: "hook", name: "schedule", plugin, event: { name: "schedule", cron: entry.cron, sample: true } },
    });
  });
  return list;
}
