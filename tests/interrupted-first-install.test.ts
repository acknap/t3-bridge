import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, repoRoot, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";

// Finding 4 of repair round 10 (decision 4). A temporary state file is a staging record of the operation that
// wrote it. An install killed before its first state file was in place leaves only such a record, and no
// installation record; uninstall removes exactly what that install left (an empty file with t3-bridge's exact
// generated name, or one holding the installation record install writes), and install still works afterwards.

function ok(result: { status: number | null; stdout: string; stderr: string }, where = "") {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const interrupt = join(repoRoot, "tests", "helpers", "interrupt.mjs");

function killedInstall(env: Record<string, string>, spec: Record<string, unknown>) {
  const result = spawnSync(process.execPath, [interrupt, "install"], {
    env: { ...env, T3B_INTERRUPT: JSON.stringify({ signal: "SIGKILL", ...spec }) },
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.signal, "SIGKILL", result.stdout + result.stderr);
}

const cases: [string, Record<string, unknown>, RegExp][] = [
  ["right after the temporary ledger is created (empty; the reported case)", { fns: ["openSync"], match: "ledger.json.", nth: 1 }, /^$/],
  ["right after the temporary ledger is written", { fn: "writeFileSync", match: "ledger.json.", nth: 1 }, /"installation"/],
];

for (const [name, spec, content] of cases) {
  for (const userFile of [false, true]) {
    const variant = userFile ? " (the folder also holds a file of the user)" : "";
    test(`install into an existing folder killed ${name}: uninstall removes what it left${variant}`, () => {
      const home = tempDir("t3b-home-");
      const bridge = join(tempDir("t3b-state-"), "p");
      mkdirSync(bridge);
      if (userFile) writeFileSync(join(bridge, "notes.txt"), "mine\n");
      const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge });
      const before = snapshotObject(bridge);
      const homeBefore = snapshotObject(home);
      killedInstall(env, spec);
      const left = readdirSync(bridge).filter((name) => name !== "notes.txt");
      assert.equal(left.length, 1, `one temporary ledger is left: ${left}`);
      assert.match(left[0]!, /^ledger\.json\.\d+\.[0-9a-f]{12}\.tmp$/);
      assert.match(readFileSync(join(bridge, left[0]!), "utf8"), content);

      const removed = ok(runCli(["uninstall"], { env }), "uninstall");
      assert.match(removed.stdout, /interrupted install/);
      assert.doesNotMatch(removed.stdout, /removed .*\/p\.$/m, "it does not claim to have removed the folder");
      assert.deepEqual(snapshotObject(bridge), before, "only the temporary ledger is removed");
      assert.notEqual(runCli(["list"], { env }).status, 0, "t3-bridge is not installed");

      ok(runCli(["install"], { env }), "install");
      ok(runCli(["enable", skilled], { env }), "enable");
      ok(runCli(["uninstall"], { env }), "uninstall after install");
      assert.deepEqual(snapshotObject(bridge), before);
      assert.deepEqual(snapshotObject(home), homeBefore);
    });
  }
}

test("uninstall still refuses, and changes nothing, when the folder also holds another state file without an installation record", () => {
  const bridge = join(tempDir("t3b-state-"), "p");
  mkdirSync(bridge);
  const env = cleanEnv({ HOME: tempDir("t3b-home-"), T3_BRIDGE_HOME: bridge });
  killedInstall(env, { fns: ["openSync"], match: "ledger.json.", nth: 1 });
  writeFileSync(join(bridge, "config.json"), '{"plugins":{}}\n');
  const before = snapshotObject(bridge);
  const result = runCli(["uninstall"], { env });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /does not own/);
  assert.deepEqual(snapshotObject(bridge), before);
  assert.ok(existsSync(join(bridge, "config.json")));
});
