import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, makeEnv, makePlugin, snapshot } from "./helpers.ts";

test("--help lists every command", () => {
  const { env } = makeEnv();
  const result = cli(["--help"], env);
  assert.equal(result.code, 0);
  for (const word of ["install", "uninstall", "enable", "disable", "list", "call", "emit", "serve", "run", "plugin new", "plugin check"]) {
    assert.match(result.stdout, new RegExp(word));
  }
});

test("install creates only t3-bridge's home; uninstall removes it (criterion 2)", () => {
  const { env, home } = makeEnv();
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "mine\n");
  const before = snapshot(home);
  assert.equal(cli(["install"], env).code, 0);
  assert.deepEqual(snapshot(home, (path) => path.startsWith(".t3-bridge")), before);
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".t3-bridge", "config.json"), "utf8")), { plugins: {} });
  assert.match(cli(["list"], env).stdout, /No plugin is enabled/);
  assert.equal(cli(["uninstall"], env).code, 0);
  assert.deepEqual(snapshot(home), before);
});

test("commands refuse to run before install", () => {
  const { env } = makeEnv();
  const result = cli(["list"], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /not installed/);
});

test("ten plugins can be enabled at once (criterion 2)", () => {
  const { env, dir } = makeEnv();
  cli(["install"], env);
  for (let index = 0; index < 10; index++) {
    const plugin = makePlugin(join(dir, "plugins"), { id: `p${index}`, skills: [`skill-${index}`] });
    assert.equal(cli(["enable", plugin], env).code, 0);
  }
  const lines = cli(["list"], env).stdout.trim().split("\n");
  assert.equal(lines.length, 10);
});

test("enabling the same plugin twice is refused", () => {
  const { env, dir } = makeEnv();
  cli(["install"], env);
  const plugin = makePlugin(dir, { id: "twice" });
  assert.equal(cli(["enable", plugin], env).code, 0);
  const again = cli(["enable", plugin], env);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /already enabled/);
});

test("uninstall disables every plugin and restores agent folders", () => {
  const { env, dir, home } = makeEnv();
  const before = snapshot(home);
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "a", skills: ["a-skill"], activation: "always", entrySkill: "a-skill" })], env);
  assert.ok(existsSync(join(home, ".agents", "skills", "a-skill")));
  assert.equal(cli(["uninstall"], env).code, 0);
  assert.deepEqual(snapshot(home), before);
  rmSync(dir, { recursive: true, force: true });
});
