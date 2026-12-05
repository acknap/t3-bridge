import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Env } from "./home.ts";
import { MOMENTS, type Problem, SCHEDULE_KEY, effectiveConfig, inspectPlugin } from "./manifest.ts";
import { CallError, type Request, callExecutable, pluginInfo } from "./protocol.ts";

/** A sample event per moment, so a plugin author sees what their hook will receive. */
export function sampleEvent(name: string): Record<string, unknown> {
  const now = new Date().toISOString();
  const thread = { threadId: "thread-sample", projectId: "project-sample", parentThreadId: null, isSubagentChild: false, occurredAt: now };
  switch (name) {
    case "plugin.enabled":
    case "plugin.disabled":
      return { pluginId: "sample" };
    case "run.finished":
      return { ...thread, runId: "run-sample", outcome: "completed" };
    case "input.needed":
      return { ...thread, requestId: "request-sample", kind: "user_input" };
    case SCHEDULE_KEY:
      return { cron: "* * * * *", scheduledAt: now };
    default:
      return {};
  }
}

export interface CheckReport {
  problems: Problem[];
  /** One line per executable call made by the checker. */
  calls: string[];
}

/**
 * Validate a plugin folder, then run each of its commands and hooks once with a sample request in a
 * temporary t3-bridge home, so the check never touches the user's real plugin data.
 */
export async function checkPlugin(dir: string, env: Env = process.env): Promise<CheckReport> {
  const { manifest, problems } = inspectPlugin(dir);
  const report: CheckReport = { problems: [...problems], calls: [] };
  if (manifest === undefined) return report;

  const sandbox = mkdtempSync(join(tmpdir(), "t3-bridge-check-"));
  const checkEnv: Env = { ...env, T3_BRIDGE_HOME: sandbox, T3_BRIDGE_CHECK: "1" };
  const info = pluginInfo(manifest, effectiveConfig(manifest, {}), checkEnv);
  const calls: { field: string; file: string; request: Request }[] = [];
  for (const [name, spec] of Object.entries(manifest.commands)) {
    calls.push({
      field: `commands.${name}`,
      file: spec.run,
      request: { apiVersion: 1, type: "command", name, plugin: info, cwd: manifest.dir, input: {} },
    });
  }
  for (const [name, file] of Object.entries(manifest.hooks)) {
    calls.push({ field: `hooks.${name}`, file, request: { apiVersion: 1, type: "hook", name, plugin: info, event: sampleEvent(name) } });
  }
  manifest.schedule.forEach((entry, index) => {
    calls.push({
      field: `hooks.schedule[${index}]`,
      file: entry.run,
      request: { apiVersion: 1, type: "hook", name: SCHEDULE_KEY, plugin: info, event: { ...sampleEvent(SCHEDULE_KEY), cron: entry.cron } },
    });
  });
  try {
    for (const call of calls) {
      try {
        const { response } = await callExecutable(resolve(manifest.dir, call.file), call.request, { env: checkEnv });
        report.calls.push(`${call.field}: ${response.ok ? "ok" : `answered ok=false (${response.error.message})`}`);
      } catch (error) {
        const message = error instanceof CallError ? error.message : String(error);
        report.problems.push({ field: call.field, message });
        report.calls.push(`${call.field}: FAILED`);
      }
    }
    for (const name of Object.keys(manifest.hooks)) {
      if (!(MOMENTS as readonly string[]).includes(name)) {
        report.calls.push(`hooks.${name}: custom event, delivered by "t3-bridge emit ${name}"`);
      }
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
  return report;
}
