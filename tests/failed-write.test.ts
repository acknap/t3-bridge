import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";

// Finding 1 of repair round 10 (decisions 4 and 7). Every write record in the ledger belongs to one operation.
// When that operation fails or is rolled back, its records are reverted or cleared in the same step; a later
// command replays only records of an operation that is still in progress. The reported case: an enable whose
// append to a read-only instruction file fails left its write record, and a later command wrote the block.

function ok(result: { status: number | null; stdout: string; stderr: string }, where = "") {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const RULES = "personal rules\n";

function setup() {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  const rules = join(home, ".claude", "CLAUDE.md");
  writeFileSync(rules, RULES);
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: join(tempDir("t3b-state-"), "bridge") });
  const before = snapshotObject(home);
  ok(runCli(["install"], { env }));
  return { home, rules, env, before };
}

const ledgerOf = (env: Record<string, string>) => JSON.parse(readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json"), "utf8"));

test("an enable whose append to a read-only instruction file fails leaves no record; retry, disable and uninstall then work (the reported case)", () => {
  const { home, rules, env, before } = setup();
  chmodSync(rules, 0o444);
  const failed = runCli(["enable", skilled], { env });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /EACCES/);
  const ledger = ledgerOf(env);
  assert.equal(ledger.edits, undefined, "no write record is left");
  assert.equal(ledger.pending, undefined);
  assert.deepEqual(ledger.entries, []);
  chmodSync(rules, 0o644);
  assert.deepEqual(snapshotObject(home), before, "the failed enable changed nothing");

  const retried = ok(runCli(["enable", skilled], { env }), "retried enable");
  assert.doesNotMatch(retried.stdout + retried.stderr, /already contains/);
  assert.match(readFileSync(rules, "utf8"), /BEGIN t3-bridge:skilled/);
  ok(runCli(["disable", "skilled"], { env }), "disable");
  assert.equal(readFileSync(rules, "utf8"), RULES);
  ok(runCli(["uninstall"], { env }), "uninstall");
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(readFileSync(rules, "utf8"), RULES);
});

test("after the failed enable, uninstall while the file is still read-only removes t3-bridge and never writes the block", () => {
  const { home, rules, env, before } = setup();
  chmodSync(rules, 0o444);
  assert.equal(runCli(["enable", skilled], { env }).status, 1);
  const result = ok(runCli(["uninstall"], { env }), "uninstall");
  assert.doesNotMatch(result.stdout + result.stderr, /writable/);
  assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
  chmodSync(rules, 0o644);
  assert.equal(readFileSync(rules, "utf8"), RULES);
  assert.deepEqual(snapshotObject(home), before);
});

test("after the failed enable, a retried enable that fails again, then disable and uninstall, add nothing", () => {
  const { home, rules, env, before } = setup();
  chmodSync(rules, 0o444);
  assert.equal(runCli(["enable", skilled], { env }).status, 1);
  assert.equal(runCli(["enable", skilled], { env }).status, 1);
  assert.notEqual(runCli(["disable", "skilled"], { env }).status, 0, "it is not enabled");
  chmodSync(rules, 0o644);
  assert.equal(runCli(["list"], { env }).stdout.includes("Interrupted"), false);
  ok(runCli(["uninstall"], { env }));
  assert.equal(readFileSync(rules, "utf8"), RULES);
  assert.deepEqual(snapshotObject(home), before);
});

test("an enable that appended to one instruction file and fails on the next one takes its block out of the first, and leaves no record", () => {
  const { home, rules, env, before } = setup();
  mkdirSync(join(home, ".codex"));
  const agents = join(home, ".codex", "AGENTS.md");
  writeFileSync(agents, "agents rules\n");
  chmodSync(agents, 0o444);
  const beforeAgents = snapshotObject(home);
  const failed = runCli(["enable", skilled], { env });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.equal(readFileSync(rules, "utf8"), RULES, "the block appended to CLAUDE.md is taken out again");
  assert.equal(ledgerOf(env).edits, undefined);
  chmodSync(agents, 0o644);
  ok(runCli(["enable", skilled], { env }));
  ok(runCli(["uninstall"], { env }));
  assert.equal(readFileSync(rules, "utf8"), RULES);
  assert.equal(readFileSync(agents, "utf8"), "agents rules\n");
  const after = snapshotObject(home);
  assert.deepEqual(after, beforeAgents);
  assert.notDeepEqual(before, after); // .codex was added by the test, not by t3-bridge
});

// A removal (disable or uninstall) whose rewrite of a readable, read-only instruction file fails goes on with the
// rest; the removal stays recorded as unfinished, and a later command finishes it once the file is writable. This
// held before round 10 and must still hold now that every write record belongs to an operation. Since round 11
// (lead decision, option b), the blocked removal is pending cleanup: disable, like uninstall, exits 1 and says how
// to retry.
for (const command of ["disable", "uninstall"] as const) {
  test(`a ${command} that cannot rewrite a read-only instruction file finishes the removal once it is writable`, () => {
    const { home, rules, env, before } = setup();
    ok(runCli(["enable", skilled], { env }));
    chmodSync(rules, 0o444);
    const first = runCli(command === "disable" ? ["disable", "skilled"] : ["uninstall"], { env });
    assert.match(first.stdout + first.stderr, /EACCES/);
    if (command === "disable") {
      assert.equal(first.status, 1, first.stdout + first.stderr);
      assert.match(first.stderr, /run "t3-bridge disable skilled" again/);
    } else {
      assert.equal(first.status, 1, first.stdout + first.stderr);
      // Since round 12 there is no write record: the blocked block is pending cleanup, like any blocked removal.
      assert.match(first.stderr, /run "t3-bridge uninstall" again/);
    }
    assert.match(readFileSync(rules, "utf8"), /BEGIN t3-bridge:skilled/, "the file is left as it was");
    chmodSync(rules, 0o644);
    ok(runCli(["uninstall"], { env }), "uninstall once the file is writable");
    assert.equal(readFileSync(rules, "utf8"), RULES);
    assert.deepEqual(snapshotObject(home), before);
  });
}
