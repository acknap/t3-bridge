import { test } from "node:test";
import assert from "node:assert/strict";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadManifest } from "../src/manifest.ts";
import { fixtures, runCli, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

test("plugin new creates a plugin with one skill, one command and one hook, and plugin check passes", () => {
  const parent = tempDir("t3b-new-");
  const created = ok(runCli(["plugin", "new", "demo", "--dir", parent]));
  const dir = join(parent, "demo");
  assert.match(created.stdout, new RegExp(dir.replace(/[.]/g, "\\.")));
  const manifest = loadManifest(dir);
  assert.equal(manifest.id, "demo");
  assert.deepEqual(manifest.skillNames, ["demo"]);
  assert.equal(Object.keys(manifest.commands).length, 1);
  assert.equal(Object.keys(manifest.hooks).length + manifest.schedule.length, 1);
  assert.match(readFileSync(join(dir, "skills", "demo", "SKILL.md"), "utf8"), /^---\nname: demo\n/);
  for (const path of [...Object.values(manifest.commands).map((c) => c.run), ...Object.values(manifest.hooks)]) {
    accessSync(path, constants.X_OK);
  }
  assert.doesNotMatch(readFileSync(join(dir, "plugin.json"), "utf8"), /\{\{|__id__/, "every placeholder is replaced");

  const check = ok(runCli(["plugin", "check", dir]));
  assert.match(check.stdout, /OK: plugin "demo" passed all checks/);
  assert.match(check.stdout, /ok: command demo\.hello/);
  assert.match(check.stdout, /ok: hook run\.finished/);
});

test("the scaffolded command works once the plugin is enabled", () => {
  const parent = tempDir("t3b-new-");
  ok(runCli(["plugin", "new", "greeter", "--dir", parent]));
  const env = installedEnv(fakeHome());
  ok(runCli(["enable", join(parent, "greeter")], { env }));
  assert.match(ok(runCli(["call", "greeter.hello", '{"name":"Ada"}'], { env })).stdout, /Hello, Ada/);
});

test("plugin new refuses an existing folder and an invalid id", () => {
  const parent = tempDir("t3b-new-");
  ok(runCli(["plugin", "new", "demo", "--dir", parent]));
  const again = runCli(["plugin", "new", "demo", "--dir", parent]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  const bad = runCli(["plugin", "new", "Bad_Id", "--dir", parent]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /id must match/);
  assert.equal(existsSync(join(parent, "Bad_Id")), false);
});

const broken: [string, RegExp][] = [
  ["missing-id", /\bid: required field is missing/],
  ["api-version-2", /apiVersion: unsupported value 2/],
  ["unknown-key", /colour: unknown key/],
  ["missing-run", /commands\.missing-run\.go\.run: file "bin\/missing\.mjs" does not exist/],
  ["always-without-entry", /entrySkill: required when activation is "always"/],
];
for (const [name, pattern] of broken) {
  test(`plugin check fails on the ${name} fixture and names the problem`, () => {
    const result = runCli(["plugin", "check", join(fixtures, "manifest", name)]);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stdout, pattern);
    assert.match(result.stdout, /FAILED/);
  });
}

test("plugin check runs each executable once and names a command that prints invalid JSON", () => {
  const dir = join(fixtures, "check", "bad-json-command");
  const result = runCli(["plugin", "check", dir]);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(
    result.stdout.includes(`commands.bad.show.run: plugin "bad-json-command": ${join(dir, "bin", "show.mjs")}: printed invalid JSON on stdout`),
    result.stdout,
  );
});

test("plugin check passes the valid fixture with commands, hooks and a schedule", () => {
  const result = ok(runCli(["plugin", "check", join(fixtures, "manifest", "valid")]));
  assert.match(result.stdout, /ok: command valid\.echo/);
  assert.match(result.stdout, /ok: hook run\.finished/);
  assert.match(result.stdout, /ok: hook custom\.event/);
  assert.match(result.stdout, /ok: schedule \*\/5 \* \* \* \*/);
});

test("plugin check reports an executable without the execute permission", () => {
  const parent = tempDir("t3b-new-");
  ok(runCli(["plugin", "new", "demo", "--dir", parent]));
  chmodSync(join(parent, "demo", "bin", "hello.mjs"), 0o644);
  const result = runCli(["plugin", "check", join(parent, "demo")]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /commands\.demo\.hello\.run: "bin\/hello\.mjs" is not executable/);
});

test("plugin check requires each SKILL.md to be a regular file, not a folder", () => {
  const dir = join(tempDir("t3b-skillmd-"), "demo");
  mkdirSync(join(dir, "skills", "demo", "SKILL.md"), { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({ apiVersion: 1, id: "demo", version: "1.0.0", description: "Demo.", skills: "skills" }),
  );
  const result = runCli(["plugin", "check", dir]);
  assert.notEqual(result.status, 0, result.stdout);
  assert.ok(result.stdout.includes("skills/demo/SKILL.md"), result.stdout);
  assert.match(result.stdout, /FAILED/);

  rmdirSync(join(dir, "skills", "demo", "SKILL.md"));
  writeFileSync(join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill.\n---\n");
  assert.match(ok(runCli(["plugin", "check", dir])).stdout, /OK: plugin "demo" passed all checks/);
});
