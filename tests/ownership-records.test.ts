import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";

// Findings 2 and 3 of repair round 10 (decision 4). Rule: the ledger's records are the only evidence of what
// t3-bridge added and of which bridge-home folders it created. A missing or unreadable config.json never means
// "nothing is enabled" while the ledger records additions; and a recorded folder is compared with the bridge home
// by file system identity at the time of the check, never by the path used now. Uninstall removes exactly the
// recorded additions, or refuses with a message naming the problem and changes nothing.

function ok(result: { status: number | null; stdout: string; stderr: string }, where = "") {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const cmds = join(fixtures, "plugins", "cmds");

/** A HOME with a pre-existing CLAUDE.md, t3-bridge installed in <state>/bridge, `skilled` and `cmds` enabled. */
function enabled() {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "personal rules\n");
  const state = tempDir("t3b-state-");
  const bridge = join(state, "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge });
  const before = snapshotObject(home);
  ok(runCli(["install"], { env }));
  ok(runCli(["enable", skilled], { env }));
  ok(runCli(["enable", cmds], { env }));
  return { home, state, bridge, env, before };
}

test("uninstall with config.json moved away removes every recorded addition (the reported case)", () => {
  const { home, state, bridge, env, before } = enabled();
  renameSync(join(bridge, "config.json"), join(state, "config.saved"));
  const result = ok(runCli(["uninstall"], { env }), "uninstall");
  assert.deepEqual(snapshotObject(home), before, "the four skill copies and the created .codex/AGENTS.md are removed");
  assert.equal(existsSync(bridge), false);
  assert.match(result.stdout, /config\.json/, "the missing configuration is named");
});

test("uninstall finishes an interrupted disable from the ledger when config.json is missing", () => {
  const { home, bridge, env, before } = enabled();
  const ledger = JSON.parse(readFileSync(join(bridge, "ledger.json"), "utf8"));
  ledger.pending = { action: "disable", plugin: "skilled" };
  writeFileSync(join(bridge, "ledger.json"), JSON.stringify(ledger));
  unlinkSync(join(bridge, "config.json"));
  ok(runCli(["uninstall"], { env }), "uninstall");
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(existsSync(bridge), false);
});

// State-file sweep: each state file removed, emptied, corrupted, or of the wrong shape.
const mutations: [string, (path: string) => void][] = [
  ["removed", (path) => unlinkSync(path)],
  ["emptied", (path) => writeFileSync(path, "")],
  ["corrupted", (path) => writeFileSync(path, '{"plugins": {"skilled": ')],
  ["of the wrong shape", (path) => writeFileSync(path, "[]\n")],
  ["saying nothing is enabled", (path) => writeFileSync(path, '{"plugins": {}}\n')],
];

for (const [name, mutate] of mutations) {
  test(`state-file sweep: config.json ${name}: uninstall removes exactly the recorded additions`, () => {
    const { home, bridge, env, before } = enabled();
    mutate(join(bridge, "config.json"));
    ok(runCli(["uninstall"], { env }), "uninstall");
    assert.deepEqual(snapshotObject(home), before);
    assert.equal(existsSync(bridge), false);
  });

  if (name === "saying nothing is enabled") continue;
  test(`state-file sweep: ledger.json ${name}: uninstall refuses, names ledger.json, and changes nothing`, () => {
    const { home, bridge, env } = enabled();
    mutate(join(bridge, "ledger.json"));
    const homeBefore = snapshotObject(home);
    const bridgeBefore = snapshotObject(bridge);
    const result = runCli(["uninstall"], { env });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /ledger\.json/);
    assert.match(result.stderr, /changed nothing/);
    assert.deepEqual(snapshotObject(home), homeBefore);
    assert.deepEqual(snapshotObject(bridge), bridgeBefore);
  });
}

test("state-file sweep: a lock that is not t3-bridge's: uninstall refuses, names it, and changes nothing", () => {
  const { home, bridge, env } = enabled();
  writeFileSync(join(bridge, "lock"), "not a process id\n");
  const homeBefore = snapshotObject(home);
  const bridgeBefore = snapshotObject(bridge);
  const result = runCli(["uninstall"], { env });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /lock is not a lock t3-bridge wrote.*nothing was changed/);
  assert.deepEqual(snapshotObject(home), homeBefore);
  assert.deepEqual(snapshotObject(bridge), bridgeBefore);
});

test("state-file sweep: a lock left by a process that no longer runs is taken over", () => {
  const { home, bridge, env, before } = enabled();
  writeFileSync(join(bridge, "lock"), "999999999\n");
  ok(runCli(["uninstall"], { env }));
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(existsSync(bridge), false);
});

// The bridge home reached through another path than the one install used.
interface Names {
  state: string;
  install: string;
  other: string;
  /** The folder install created, as it is reached without any symbolic link. */
  created: string;
}

const pathVariants: [string, (state: string) => Names][] = [
  [
    "installed through a symbolically linked parent, uninstalled through the real one (the reported case)",
    (state) => ({ state, install: join(state, "alias", "bridge"), other: join(state, "original", "bridge"), created: join(state, "original", "bridge") }),
  ],
  [
    "installed through the real parent, uninstalled through a symbolically linked one",
    (state) => ({ state, install: join(state, "original", "bridge"), other: join(state, "alias", "bridge"), created: join(state, "original", "bridge") }),
  ],
  [
    "installed with a missing parent through a symbolic link, uninstalled through the real path",
    (state) => ({ state, install: join(state, "alias", "a", "bridge"), other: join(state, "original", "a", "bridge"), created: join(state, "original", "a") }),
  ],
  [
    "installed with .. segments, uninstalled with a trailing slash",
    (state) => ({ state, install: `${state}/original/x/../bridge`, other: `${state}/original/bridge/`, created: join(state, "original", "bridge") }),
  ],
];

for (const [name, names] of pathVariants) {
  test(`bridge home ${name}: every command works through either name, and uninstall removes the folder install created`, () => {
    const state = tempDir("t3b-state-");
    mkdirSync(join(state, "original", "x"), { recursive: true });
    symlinkSync("original", join(state, "alias"));
    const n = names(state);
    const home = tempDir("t3b-home-");
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "personal rules\n");
    const before = snapshotObject(home);
    const stateBefore = snapshotObject(state);
    const first = cleanEnv({ HOME: home, T3_BRIDGE_HOME: n.install });
    const second = cleanEnv({ HOME: home, T3_BRIDGE_HOME: n.other });
    ok(runCli(["install"], { env: first }));
    assert.ok(existsSync(n.created));
    ok(runCli(["enable", skilled], { env: second }), "enable through the other name");
    assert.match(ok(runCli(["list"], { env: first })).stdout, /^skilled\t/m);
    ok(runCli(["disable", "skilled"], { env: first }));
    ok(runCli(["enable", skilled], { env: first }));
    const result = ok(runCli(["uninstall"], { env: second }), "uninstall through the other name");
    assert.match(result.stdout, /Uninstalled t3-bridge; removed /);
    assert.equal(existsSync(n.created), false, "the folder install created is removed");
    assert.deepEqual(snapshotObject(state), stateBefore);
    assert.deepEqual(snapshotObject(home), before);
  });
}

test("a bridge home that is no longer the folder install created is kept, named, and not claimed removed", () => {
  const state = tempDir("t3b-state-");
  const home = tempDir("t3b-home-");
  mkdirSync(join(state, "elsewhere"));
  const installedAt = join(state, "bridge");
  ok(runCli(["install"], { env: cleanEnv({ HOME: home, T3_BRIDGE_HOME: installedAt }) }));
  const moved = join(state, "elsewhere", "bridge");
  renameSync(installedAt, moved);
  const result = ok(runCli(["uninstall"], { env: cleanEnv({ HOME: home, T3_BRIDGE_HOME: moved }) }));
  assert.doesNotMatch(result.stdout, /removed .*elsewhere\/bridge\.$/m);
  assert.match(result.stdout, new RegExp(`Kept ${moved}.*${installedAt}`));
  assert.ok(existsSync(moved), "the folder is kept");
  rmSync(state, { recursive: true });
});
