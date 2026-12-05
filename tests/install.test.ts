import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, sandbox, snapshot, tempDir, writePlugin } from "./helpers.ts";

test("--help lists every command; an unknown command is a usage error", () => {
  const { env } = sandbox();
  const help = cli(["--help"], { env });
  assert.equal(help.status, 0);
  for (const word of ["install", "uninstall", "connect", "list", "enable", "disable", "plugin new", "plugin check", "call", "emit", "run", "serve"]) {
    assert.ok(help.stdout.includes(word), `help mentions ${word}`);
  }
  const unknown = cli(["frobnicate"], { env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command "frobnicate"/);
});

test("install creates only t3-bridge's own folder; uninstall removes it (criterion 3, unit level)", () => {
  const { home, bridgeHome, env } = sandbox();
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "my own rules\n");
  mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
  writeFileSync(join(home, ".t3", "userdata", "settings.json"), '{"x":1}\n');
  const before = snapshot(home);

  const install = cli(["install"], { env });
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(readdirSync(bridgeHome).sort(), ["config.json", "ledger.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(bridgeHome, "config.json"), "utf8")), { version: 1, plugins: {} });
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before, "nothing outside t3-bridge's folder changed");

  const again = cli(["install"], { env });
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already installed/);

  const uninstall = cli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(existsSync(bridgeHome), false);
  assert.deepEqual(snapshot(home), before);

  const twice = cli(["uninstall"], { env });
  assert.equal(twice.status, 0);
  assert.match(twice.stdout, /not installed/);
});

test("after install no plugin is enabled; ten plugins can be enabled at once (criterion 2)", () => {
  const { env } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  const list = cli(["list"], { env });
  assert.equal(list.status, 0);
  assert.match(list.stdout, /No plugin is enabled\./);

  const plugins = tempDir("t3b-plugins-");
  for (let i = 0; i < 10; i++) {
    const dir = writePlugin(plugins, { id: `p${i}`, skills: [`skill-${i}`] });
    const result = cli(["enable", dir], { env });
    assert.equal(result.status, 0, result.stderr);
  }
  const after = cli(["list"], { env });
  assert.equal(after.stdout.match(/^enabled /gm)?.length, 10);
});

test("commands that need t3-bridge installed say so", () => {
  const { env } = sandbox();
  const result = cli(["list"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run "t3-bridge install" first/);
});
