import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPlugin, loadManifest } from "../src/manifest.ts";
import { tempDir, writePlugin } from "./helpers.ts";

const okScript = 'console.log(JSON.stringify({ ok: true }));';

function editManifest(dir: string, edit: (m: Record<string, unknown>) => void): void {
  const file = join(dir, "plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  edit(manifest);
  writeFileSync(file, JSON.stringify(manifest));
}

function problemFields(dir: string): string[] {
  return inspectPlugin(dir).problems.map((p) => p.field);
}

test("a valid plugin loads with its skills, commands, hooks and schedule", () => {
  const dir = writePlugin(tempDir(), {
    id: "demo",
    activation: "always",
    skills: ["demo-a", "demo-b"],
    entrySkill: "demo-a",
    commands: { "demo.run": { script: okScript } },
    hooks: { "run.finished": okScript, "deploy.done": okScript },
    schedule: [{ cron: "*/5 * * * *", script: okScript }],
  });
  const manifest = loadManifest(dir);
  assert.equal(manifest.id, "demo");
  assert.deepEqual(manifest.skills.map((s) => s.name), ["demo-a", "demo-b"]);
  assert.equal(manifest.activation, "always");
  assert.equal(manifest.entrySkill, "demo-a");
  assert.deepEqual(Object.keys(manifest.commands), ["demo.run"]);
  assert.deepEqual(Object.keys(manifest.hooks).sort(), ["deploy.done", "run.finished"]);
  assert.deepEqual(manifest.schedule.map((s) => s.cron), ["*/5 * * * *"]);
});

test("activation defaults to auto", () => {
  const dir = writePlugin(tempDir(), { id: "plain", skills: ["plain"] });
  assert.equal(loadManifest(dir).activation, "auto");
});

test("each broken manifest names the problem field", () => {
  const cases: [string, (m: Record<string, unknown>) => void, string][] = [
    ["missing id", (m) => delete m.id, "id"],
    ["unsupported apiVersion", (m) => (m.apiVersion = 2), "apiVersion"],
    ["unknown key", (m) => (m.colour = "blue"), "colour"],
    ["missing command file", (m) => (m.commands = { "x.y": { run: "bin/nope.mjs", description: "d" } }), "commands.x.y.run"],
    ["path outside the plugin", (m) => (m.commands = { "x.y": { run: "../outside.mjs", description: "d" } }), "commands.x.y.run"],
    ["always without entrySkill", (m) => (m.activation = "always"), "entrySkill"],
    ["bad activation", (m) => (m.activation = "sometimes"), "activation"],
    ["bad version", (m) => (m.version = "one"), "version"],
    ["invalid cron", (m) => (m.hooks = { schedule: [{ cron: "every day", run: "bin/x.mjs" }] }), "hooks.schedule[0].cron"],
  ];
  for (const [label, edit, field] of cases) {
    const dir = writePlugin(tempDir(), { id: "broken", skills: ["broken"] });
    writeFileSync(join(dir, "bin", "x.mjs"), okScript);
    editManifest(dir, edit);
    assert.ok(problemFields(dir).includes(field), `${label}: expected a problem on ${field}, got ${problemFields(dir).join(", ")}`);
    assert.throws(() => loadManifest(dir), new RegExp(field.replace(/[.[\]]/g, "\\$&")));
  }
});

test("a skill must have matching front matter", () => {
  const dir = writePlugin(tempDir(), { id: "skills", skills: ["right"] });
  writeFileSync(join(dir, "skills", "right", "SKILL.md"), "---\nname: wrong\n---\nbody\n");
  const fields = problemFields(dir);
  assert.ok(fields.includes("skills/right/SKILL.md"));
});

test("a shell executable must be executable", () => {
  const dir = writePlugin(tempDir(), { id: "shell" });
  writeFileSync(join(dir, "bin", "run.sh"), "#!/bin/sh\necho '{\"ok\":true}'\n");
  chmodSync(join(dir, "bin", "run.sh"), 0o644);
  editManifest(dir, (m) => (m.commands = { "shell.run": { run: "bin/run.sh", description: "d" } }));
  assert.ok(problemFields(dir).includes("commands.shell.run.run"));
  chmodSync(join(dir, "bin", "run.sh"), 0o755);
  assert.deepEqual(problemFields(dir), []);
});

test("a missing plugin.json and invalid JSON are reported", () => {
  const empty = tempDir();
  assert.deepEqual(problemFields(empty), ["plugin.json"]);
  writeFileSync(join(empty, "plugin.json"), "{ nope");
  assert.match(inspectPlugin(empty).problems[0]!.message, /not valid JSON/);
});
