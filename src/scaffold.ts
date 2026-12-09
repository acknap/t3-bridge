import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { atomicJson } from "./files.js";
import { configuration, identifier, loadManifest } from "./manifest.js";
import { execute } from "./protocol.js";

export function newPlugin(id: string, parent: string) {
  if (!identifier.test(id)) throw new Error("Invalid plugin id: " + id);
  const dir = resolve(parent, id);
  mkdirSync(dir);
  try {
    mkdirSync(join(dir, "skills", id), { recursive: true });
    mkdirSync(join(dir, "bin"));
    atomicJson(join(dir, "plugin.json"), {
      apiVersion: 1, id, version: "0.1.0", description: "Example plugin " + id,
      skills: "skills", activation: "auto", entrySkill: id,
      commands: { [id + ".hello"]: { run: "bin/hello.mjs", description: "Say hello" } },
      hooks: { "run.finished": "bin/hello.mjs" },
    });
    writeFileSync(join(dir, "skills", id, "SKILL.md"),
      "---\nname: " + id + "\ndescription: Use when the user asks for the " + id +
      " greeting.\n---\n\nRun t3-bridge call " + id + ".hello and share its output.\n");
    writeFileSync(join(dir, "bin", "hello.mjs"), [
      "#!/usr/bin/env node",
      'import { readFileSync } from "node:fs";',
      'const request = JSON.parse(readFileSync(0, "utf8"));',
      'const output = request.type === "command" ? "Hello from " + request.plugin.id : undefined;',
      'console.log(JSON.stringify({ ok: true, output }));',
      "",
    ].join("\n"), { mode: 0o755 });
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function checkPlugin(dir: string) {
  const plugin = loadManifest(dir);
  const invocation = { plugin, config: configuration(plugin) };
  const sandbox = mkdtempSync(join(tmpdir(), "t3-bridge-check-"));
  const at = new Date().toISOString();
  const thread = { threadId: "sample-thread", projectId: "sample-project", runId: "sample-run", occurredAt: at };
  const sample: Record<string, unknown> = {
    "plugin.enabled": { pluginId: plugin.id, occurredAt: at },
    "plugin.disabled": { pluginId: plugin.id, occurredAt: at },
    "run.finished": { ...thread, outcome: "completed" },
    "input.needed": { ...thread, requestId: "sample-request", kind: "question" },
  };
  const cases: { path: string; type: "command" | "hook"; name: string; payload: unknown; timeoutMs?: number }[] = [
    ...Object.entries(plugin.commands).map(([name, value]) => ({ path: value.run, type: "command" as const, name, payload: {}, timeoutMs: value.timeoutMs })),
    ...Object.entries(plugin.hooks).map(([name, path]) => ({ path, type: "hook" as const, name, payload: Object.hasOwn(sample, name) ? sample[name] : {} })),
    ...plugin.schedule.map(({ cron, run }) => ({ path: run, type: "hook" as const, name: "schedule", payload: { cron, occurredAt: at } })),
  ];
  try {
    const failures: string[] = [];
    for (const { path, type, name, payload, timeoutMs } of cases) {
      try { await execute(invocation, path, type, name, payload, sandbox, timeoutMs); }
      catch (error) { failures.push((error as Error).message); }
    }
    if (failures.length) throw new Error(failures.join("\n"));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
