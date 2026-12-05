import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPlugin, ManifestError, type Plugin, skillNames } from "./manifest.ts";
import { callExecutable, requestFor } from "./protocol.ts";
import { validateCron } from "./schedule.ts";

export interface Problem {
  where: string;
  message: string;
}

/** Sample events a hook receives, so `plugin check` can run each hook once. */
export const SAMPLE_EVENTS: Record<string, unknown> = {
  "plugin.enabled": { pluginId: "sample", activation: "auto", projects: null },
  "plugin.disabled": { pluginId: "sample" },
  "run.finished": {
    eventId: "sample-event",
    occurredAt: "2026-01-01T00:00:00.000Z",
    threadId: "thread:sample",
    projectId: "project:sample",
    runId: "run:sample",
    outcome: "completed",
  },
  "input.needed": {
    eventId: "sample-event",
    occurredAt: "2026-01-01T00:00:00.000Z",
    threadId: "thread:sample",
    projectId: "project:sample",
    requestId: "request:sample",
    kind: "user_input",
  },
};

function checkSkills(plugin: Plugin, problems: Problem[]): void {
  for (const name of skillNames(plugin)) {
    const file = join(plugin.dir, plugin.manifest.skills!, name, "SKILL.md");
    const text = readFileSync(file, "utf8");
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (!front) {
      problems.push({ where: file, message: "SKILL.md must start with front matter (--- name / description ---)" });
      continue;
    }
    const declared = /^name:\s*(.+)$/m.exec(front[1]!)?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (declared !== name) problems.push({ where: file, message: `front matter "name" must be "${name}" (the folder name)` });
    if (!/^description:\s*\S/m.test(front[1]!)) problems.push({ where: file, message: `front matter needs a "description"` });
  }
}

/**
 * Validates a plugin and runs each of its executables once with a sample request,
 * in a throwaway t3-bridge home so the user's own state is never touched.
 */
export async function checkPlugin(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<Problem[]> {
  let plugin: Plugin;
  try {
    plugin = loadPlugin(dir);
  } catch (error) {
    if (error instanceof ManifestError) return [{ where: error.path, message: error.message.slice(error.path.length + 2) }];
    throw error;
  }
  const problems: Problem[] = [];
  checkSkills(plugin, problems);
  for (const entry of plugin.manifest.schedule) {
    try {
      validateCron(entry.cron);
    } catch (error) {
      problems.push({ where: "hooks.schedule", message: `invalid cron expression "${entry.cron}": ${(error as Error).message}` });
    }
  }

  const sandbox = mkdtempSync(join(tmpdir(), "t3-bridge-check-"));
  const sandboxEnv = { ...env, T3_BRIDGE_HOME: sandbox };
  try {
    const calls: Array<{ where: string; file: string; type: "command" | "hook"; name: string; payload: unknown }> = [];
    for (const [name, spec] of Object.entries(plugin.manifest.commands)) {
      calls.push({ where: `command ${name}`, file: spec.run, type: "command", name, payload: {} });
    }
    for (const [name, file] of Object.entries(plugin.manifest.hooks)) {
      calls.push({ where: `hook ${name}`, file, type: "hook", name, payload: SAMPLE_EVENTS[name] ?? { sample: true } });
    }
    plugin.manifest.schedule.forEach((entry, index) => {
      calls.push({ where: `schedule[${index}]`, file: entry.run, type: "hook", name: "schedule", payload: { cron: entry.cron, scheduledFor: "2026-01-01T00:00:00.000Z" } });
    });
    for (const call of calls) {
      try {
        accessSync(join(plugin.dir, call.file), constants.X_OK);
      } catch {
        problems.push({ where: `${call.where} (${call.file})`, message: "is not executable (chmod +x, with a #! line)" });
        continue;
      }
      try {
        const response = await callExecutable(plugin, call.file, requestFor(plugin, call.type, call.name, call.payload, sandboxEnv), sandboxEnv);
        if (!response.ok) problems.push({ where: `${call.where} (${call.file})`, message: `answered ok:false: ${response.error.message}` });
      } catch (error) {
        problems.push({ where: `${call.where} (${call.file})`, message: (error as Error).message });
      }
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
  return problems;
}
