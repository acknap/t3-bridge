import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";

/** A temporary HOME with pre-existing agent folders and instruction files. */
function fakeHome(): string {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude", "skills", "existing"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "# my rules\n");
  writeFileSync(join(home, ".claude", "skills", "existing", "SKILL.md"), "---\nname: existing\n---\n");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "AGENTS.md"), "agent rules");
  return home;
}

test("install creates only T3_BRIDGE_HOME; list shows nothing enabled; uninstall restores everything", () => {
  const home = fakeHome();
  const bridgeHome = join(tempDir("t3b-state-"), "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  const before = snapshotObject(home);

  const install = runCli(["install"], { env });
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(readdirSync(bridgeHome).sort(), ["config.json", "ledger.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(bridgeHome, "config.json"), "utf8")), { plugins: {} });
  const ledger = JSON.parse(readFileSync(join(bridgeHome, "ledger.json"), "utf8"));
  assert.deepEqual(ledger.entries, []);
  assert.deepEqual(snapshotObject(home), before, "nothing under HOME changed");

  const list = runCli(["list"], { env });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^No plugins enabled\.$/m);

  const uninstall = runCli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(existsSync(bridgeHome), false, "T3_BRIDGE_HOME removed");
  assert.deepEqual(snapshotObject(home), before, "nothing under HOME changed");
});

test("the default T3_BRIDGE_HOME is ~/.t3-bridge and is the only path added under HOME", () => {
  const home = fakeHome();
  const env = cleanEnv({ HOME: home });
  const before = snapshotObject(home);

  assert.equal(runCli(["install"], { env }).status, 0);
  const after = snapshotObject(home);
  const added = Object.keys(after).filter((path) => !(path in before));
  assert.deepEqual(added.sort(), [".t3-bridge", ".t3-bridge/config.json", ".t3-bridge/ledger.json"]);
  for (const [path, value] of Object.entries(before)) assert.equal(after[path], value, path);

  assert.equal(runCli(["uninstall"], { env }).status, 0);
  assert.deepEqual(snapshotObject(home), before);
});

test("install twice keeps the existing configuration", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  assert.equal(runCli(["install"], { env }).status, 0);
  const configPath = join(home, ".t3-bridge", "config.json");
  writeFileSync(configPath, JSON.stringify({ plugins: {}, marker: 1 }));
  const again = runCli(["install"], { env });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { plugins: {}, marker: 1 });
});

test("list and uninstall before install fail with a clear message", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  for (const command of ["list", "uninstall"]) {
    const result = runCli([command], { env });
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /not installed.*t3-bridge install/, command);
  }
  assert.deepEqual(readdirSync(home), []);
});

test("uninstall keeps files in T3_BRIDGE_HOME that t3-bridge did not add", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  assert.equal(runCli(["install"], { env }).status, 0);
  writeFileSync(join(home, ".t3-bridge", "targets.json"), "{}");
  const result = runCli(["uninstall"], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(join(home, ".t3-bridge")), ["targets.json"]);
  assert.match(result.stdout + result.stderr, /targets\.json/);
});

test("uninstall removes exactly the folders install created for T3_BRIDGE_HOME, parents included, and none that existed before", () => {
  const home = fakeHome();
  for (const [name, prepare] of [
    ["missing parent", (t: string) => join(t, "new", "bridge")],
    ["existing empty folder", (t: string) => (mkdirSync(join(t, "existing")), join(t, "existing"))],
  ] as const) {
    const t = tempDir("t3b-state-");
    const bridgeHome = prepare(t);
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);

    const install = runCli(["install"], { env });
    assert.equal(install.status, 0, install.stderr);
    assert.ok(existsSync(join(bridgeHome, "config.json")), name);
    const uninstall = runCli(["uninstall"], { env });
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.deepEqual(snapshotObject(t), before, `${name}: the listing after uninstall equals the one before install`);
    if (name === "existing empty folder") {
      assert.doesNotMatch(uninstall.stdout, /removed/, "does not claim to have removed the folder");
      assert.match(uninstall.stdout, /kept the empty folder .*existed before install/);
    }
  }
});

test("install refuses a T3_BRIDGE_HOME that already holds t3-bridge state it did not create, and changes nothing", () => {
  const home = tempDir("t3b-home-");
  for (const name of ["ledger.json", "lock", "ledger.json.123.tmp", "config.json.45.tmp"]) {
    const t = tempDir("t3b-state-");
    const bridgeHome = join(t, "bridge");
    mkdirSync(bridgeHome);
    writeFileSync(join(bridgeHome, name), '{"records":["before install"]}');
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);

    const install = runCli(["install"], { env });
    assert.equal(install.status, 1, `${name}: ${install.stdout}${install.stderr}`);
    assert.match(install.stderr, new RegExp(`${name.replace(/[.]/g, "\\.")}.*(existed|already).*before`), name);
    assert.deepEqual(snapshotObject(t), before, `${name}: the folder and its file are unchanged`);
    const uninstall = runCli(["uninstall"], { env });
    assert.equal(uninstall.status, 1, name);
    assert.match(uninstall.stderr, /not installed/, name);
    assert.deepEqual(snapshotObject(t), before, `${name}: uninstall changes nothing either`);
  }

  const fresh = join(tempDir("t3b-state-"), "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: fresh });
  assert.equal(runCli(["install"], { env }).status, 0);
  assert.equal(runCli(["uninstall"], { env }).status, 0);
  assert.equal(existsSync(fresh), false, "a newly created bridge home is still removed");
});
