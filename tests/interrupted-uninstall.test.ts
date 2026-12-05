import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome } from "./helpers/plugins.ts";
import { changingCalls, killAt, killAtCall } from "./helpers/sweep.ts";

// Finding 3 of repair round 9 (decision 4). The final teardown of uninstall is resumable across each deletion:
// before it deletes anything a retry needs, uninstall records in the installation record that the teardown has
// started (all plugins are disabled by then); the record, with the folders install created, is deleted last,
// together with the folder itself. A retried uninstall finishes the teardown; install recognises a teardown in
// progress and says so instead of claiming an installation.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const cmds = join(fixtures, "plugins", "cmds");

interface Setup {
  home: string;
  env: Record<string, string>;
  bridge: string;
  /** The outermost folder install created for the bridge home (it did not exist before), or undefined. */
  created?: string;
  before: Record<string, string>;
  stateBefore: Record<string, string>;
}

/**
 * Installed with `skilled` and `cmds` enabled. The bridge home is created by install with a missing parent
 * (`missing`), or exists before install, empty (`empty`) or holding a file of the user (`user-file`).
 */
function enabled(bridgeState: "missing" | "empty" | "user-file"): Setup {
  const home = fakeHome();
  const state = tempDir("t3b-state-");
  const bridge = bridgeState === "missing" ? join(state, "parent", "bridge") : join(state, "bridge");
  if (bridgeState !== "missing") mkdirSync(bridge);
  if (bridgeState === "user-file") writeFileSync(join(bridge, "notes.txt"), "mine\n");
  const before = snapshotObject(home);
  const stateBefore = snapshotObject(state);
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge });
  ok(runCli(["install"], { env }));
  ok(runCli(["enable", skilled], { env }));
  ok(runCli(["enable", cmds], { env }));
  return { home, env, bridge, created: bridgeState === "missing" ? dirname(bridge) : undefined, before, stateBefore };
}

/** Everything t3-bridge added is gone, and everything that was there before is as it was. */
function assertUninstalled(setup: Setup) {
  assert.deepEqual(snapshotObject(setup.home), setup.before, "HOME is as before install");
  const state = setup.created !== undefined ? dirname(setup.created) : dirname(setup.bridge);
  assert.deepEqual(snapshotObject(state), setup.stateBefore, "the bridge home's folder is as before install");
}

test("the reported case: uninstall killed right after it deleted config.json; a retried uninstall finishes, and install works", () => {
  const setup = enabled("missing");
  killAtCall(["uninstall"], setup.env, "unlinkSync", "/config.json");
  const retry = ok(runCli(["uninstall"], { env: setup.env }));
  assert.match(retry.stdout, /Uninstalled t3-bridge; removed /);
  assertUninstalled(setup);
  assert.match(ok(runCli(["install"], { env: setup.env })).stdout, /^Installed t3-bridge in /);
  assert.match(ok(runCli(["list"], { env: setup.env })).stdout, /^No plugins enabled\.$/m);
  ok(runCli(["enable", skilled], { env: setup.env }));
  assert.match(ok(runCli(["list"], { env: setup.env })).stdout, /^skilled\t/m);
});

test("install during an interrupted teardown says so, changes nothing, and works after uninstall finishes it", () => {
  const setup = enabled("missing");
  killAtCall(["uninstall"], setup.env, "unlinkSync", "/config.json");
  const listing = readdirSync(setup.bridge).sort();
  const install = runCli(["install"], { env: setup.env });
  assert.equal(install.status, 1, install.stdout + install.stderr);
  assert.match(install.stderr, /uninstall .*was interrupted.*run "t3-bridge uninstall"/s);
  assert.deepEqual(readdirSync(setup.bridge).sort(), listing, "install changed nothing");
  for (const command of [["list"], ["enable", skilled], ["disable", "skilled"]]) {
    const result = runCli(command, { env: setup.env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /uninstall .*was interrupted/s, `${command[0]}: ${result.stderr}`);
  }
  ok(runCli(["uninstall"], { env: setup.env }));
  assertUninstalled(setup);
  assert.match(ok(runCli(["install"], { env: setup.env })).stdout, /^Installed t3-bridge in /);
});

for (const bridgeState of ["missing", "empty", "user-file"] as const) {
  test(`uninstall killed after each call of its final teardown (bridge home ${bridgeState}); a retried uninstall finishes it, and install works`, () => {
    // The teardown starts with the record that marks it; every call from there on is a kill point.
    const probe = enabled(bridgeState);
    const { calls, points } = changingCalls(["uninstall"], probe.env);
    const configGone = calls.findIndex(([fn, path]) => fn === "unlinkSync" && path.endsWith("/config.json"));
    // From the write of the ledger that marks the teardown, right before config.json is deleted.
    const start = calls.findLastIndex(([fn, path], index) => index < configGone && fn === "openSync" && path.includes("ledger.json."));
    assert.ok(configGone > 0 && start > 0, JSON.stringify(calls));
    const teardown = points.slice(start);
    assert.ok(teardown.length >= 6, `kill points in the teardown: ${JSON.stringify(calls.slice(start))}`);
    for (const [index, nth] of teardown.entries()) {
      const setup = enabled(bridgeState);
      const where = JSON.stringify(calls[start + index]);
      killAt(["uninstall"], setup.env, nth, where);
      const retry = runCli(["uninstall"], { env: setup.env });
      if (retry.status !== 0) {
        // Only once nothing of the installation is left may uninstall say that it is not installed.
        assert.match(retry.stderr, /is not installed/, `${where}: ${retry.stderr}`);
      }
      assertUninstalled(setup);
      if (bridgeState === "user-file") assert.deepEqual(readdirSync(setup.bridge), ["notes.txt"], where);
      if (bridgeState === "empty") assert.deepEqual(readdirSync(setup.bridge), [], where);
      assert.match(ok(runCli(["install"], { env: setup.env })).stdout, /^Installed t3-bridge in /, where);
      assert.match(ok(runCli(["list"], { env: setup.env })).stdout, /^No plugins enabled\.$/m, where);
      ok(runCli(["enable", skilled], { env: setup.env }));
      ok(runCli(["uninstall"], { env: setup.env }));
      assertUninstalled(setup);
    }
  });
}

test("a leftover temporary state file from a killed command is t3-bridge's: uninstall removes it, and install works", () => {
  const setup = enabled("missing");
  // Killed right after the temporary file of a ledger write was written, before it was renamed into place.
  killAtCall(["disable", "skilled"], setup.env, "writeFileSync", "ledger.json.");
  assert.ok(readdirSync(setup.bridge).some((name) => name.endsWith(".tmp")));
  ok(runCli(["uninstall"], { env: setup.env }));
  assertUninstalled(setup);
  assert.match(ok(runCli(["install"], { env: setup.env })).stdout, /^Installed t3-bridge in /);
});

test("the lock: a command killed right after it created the lock file leaves no lock the next command cannot take", () => {
  const setup = enabled("missing");
  killAtCall(["disable", "skilled"], setup.env, "openSync", "/lock");
  const started = Date.now();
  ok(runCli(["disable", "skilled"], { env: setup.env }));
  assert.ok(Date.now() - started < 5_000, "no wait for a lock nobody holds");
  ok(runCli(["uninstall"], { env: setup.env }));
  assertUninstalled(setup);
});

test("uninstall of a folder that never held an installation still says it is not installed and changes nothing", () => {
  const home = fakeHome();
  const state = tempDir("t3b-state-");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: join(state, "bridge") });
  const result = runCli(["uninstall"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not installed/);
  assert.equal(existsSync(join(state, "bridge")), false);
});
