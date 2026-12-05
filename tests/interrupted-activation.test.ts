import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath, repoRoot, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 1 of repair round 8 (decision 4). Enable and disable record what they are about to do before any
// change outside t3-bridge's folder, so a process that dies part way (Ctrl-C, a kill) leaves state the next
// command can reconcile: enable, disable and uninstall first finish or undo the interrupted operation (an
// enable that did not record the plugin as enabled is undone; a disable is finished), removing only what
// t3-bridge added and keeping user content; list says that an operation was interrupted.

const interruptPath = join(repoRoot, "tests", "helpers", "interrupt.mjs");

type Signal = "SIGINT" | "SIGKILL";
interface Point {
  fn: string;
  match?: string;
  nth: number;
}

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** Runs t3-bridge and interrupts it with `signal` right after the n-th call of `point.fn` naming `point.match`. */
function interrupted(args: string[], env: Record<string, string>, point: Point, signal: Signal) {
  const result = spawnSync(process.execPath, [interruptPath, ...args], {
    env: { ...env, T3B_INTERRUPT: JSON.stringify({ ...point, signal }) },
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.signal, signal, `the interruption point was reached: ${result.stdout}${result.stderr}`);
}

/**
 * The plugin `demo`: skill `demo` with nested files and an executable script, and skill `demo-extra`. Enabled
 * with activation always, it adds 2 skills to 2 skill folders (creating ~/.agents and ~/.agents/skills, and
 * ~/.claude/skills), a block to the existing ~/.claude/CLAUDE.md, and the created ~/.codex/AGENTS.md.
 */
function demoPlugin(extraFiles = 0): string {
  const parent = tempDir("t3b-src-");
  ok(runCli(["plugin", "new", "demo", "--dir", parent]));
  const skill = join(parent, "demo", "skills", "demo");
  mkdirSync(join(skill, "references"));
  writeFileSync(join(skill, "references", "a.md"), "a\n");
  writeFileSync(join(skill, "references", "b.md"), "b\n");
  mkdirSync(join(skill, "scripts"));
  writeFileSync(join(skill, "scripts", "run.sh"), "#!/bin/sh\necho run\n");
  chmodSync(join(skill, "scripts", "run.sh"), 0o755);
  for (let i = 1; i <= extraFiles; i++) writeFileSync(join(skill, `f${String(i).padStart(4, "0")}.txt`), `${i}\n`);
  mkdirSync(join(parent, "demo", "skills", "demo-extra"));
  writeFileSync(join(parent, "demo", "skills", "demo-extra", "SKILL.md"), "---\nname: demo-extra\ndescription: Extra.\n---\n");
  return join(parent, "demo");
}

const plugin = demoPlugin();

/** HOME after a clean, uninterrupted `enable <plugin> --activation always` in a fresh HOME. */
function referenceEnabled(dir: string, setup: (env: Record<string, string>) => void = () => {}) {
  const home = fakeHome();
  const env = installedEnv(home);
  setup(env);
  ok(runCli(["enable", dir, "--activation", "always"], { env }));
  return snapshotObject(home);
}
const enabledSnapshot = referenceEnabled(plugin);

function fresh() {
  const home = fakeHome();
  const env = installedEnv(home);
  return { home, env, before: snapshotObject(home) };
}

function ledgerOf(env: Record<string, string>) {
  return JSON.parse(readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json"), "utf8")) as {
    entries: { plugin: string }[];
    pending?: unknown;
  };
}

const enablePoints: [string, Point][] = [
  ["right after the intent is recorded, before any change", { fn: "renameSync", match: "ledger.json", nth: 1 }],
  ["after creating the first folder", { fn: "mkdirSync", match: ".agents", nth: 1 }],
  ["after the first copied file (the reported point)", { fn: "writeFileSync", match: "/skills/demo/", nth: 1 }],
  ["in the middle of the copy", { fn: "writeFileSync", match: "/skills/demo", nth: 5 }],
  ["after creating the missing instruction file, before its block", { fn: "writeFileSync", match: "AGENTS.md", nth: 1 }],
  ["after the first block is added", { fn: "appendFileSync", match: "CLAUDE.md", nth: 1 }],
  ["after the configuration is written, before the ledger is final", { fn: "renameSync", match: "config.json", nth: 1 }],
];

enablePoints.forEach(([name, point], index) => {
  const signal: Signal = index % 2 === 0 ? "SIGINT" : "SIGKILL";
  const committed = point.match === "config.json"; // the plugin was recorded as enabled: the enable completed

  test(`enable interrupted ${name} (${signal}): list says so; retrying enable gives one complete installation`, () => {
    const { home, env, before } = fresh();
    interrupted(["enable", plugin, "--activation", "always"], env, point, signal);

    const list = ok(runCli(["list"], { env }));
    if (committed) assert.match(list.stdout, /^demo\t/m);
    else {
      assert.match(list.stdout, /^No plugins enabled\.$/m);
      assert.match(list.stdout, /^Interrupted: enabling "demo" did not finish; the next enable, disable or uninstall undoes what it added\.$/m);
    }

    const retry = runCli(["enable", plugin, "--activation", "always"], { env });
    if (committed) assert.match(retry.stderr, /plugin "demo" is already enabled/);
    else assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(snapshotObject(home), enabledSnapshot, "one consistent enabled installation");
    assert.match(ok(runCli(["list"], { env })).stdout, /^demo\t0\.1\.0\tactivation: always\t/m);
    const ledger = ledgerOf(env);
    assert.equal(ledger.pending, undefined);
    assert.equal(ledger.entries.filter((entry) => entry.plugin === "demo").length, 6, "4 skill copies and 2 blocks, each once");

    ok(runCli(["disable", "demo"], { env }));
    assert.deepEqual(snapshotObject(home), before, "disable then restores every original target");
  });

  test(`enable interrupted ${name} (${signal}): uninstall in a separate run restores every original target`, () => {
    const { home, env, before } = fresh();
    interrupted(["enable", plugin, "--activation", "always"], env, point, signal);
    ok(runCli(["uninstall"], { env }));
    assert.deepEqual(snapshotObject(home), before);
    assert.equal(existsSync(env.T3_BRIDGE_HOME!), false, "the bridge installation is removed");
  });

  test(`enable interrupted ${name} (${signal}): disable restores every original target`, () => {
    const { home, env, before } = fresh();
    interrupted(["enable", plugin, "--activation", "always"], env, point, signal);
    ok(runCli(["disable", "demo"], { env }));
    assert.deepEqual(snapshotObject(home), before);
    const list = ok(runCli(["list"], { env }));
    assert.match(list.stdout, /^No plugins enabled\.$/m);
    assert.doesNotMatch(list.stdout, /Interrupted/);
    assert.equal(ledgerOf(env).entries.length, 0);
  });
});

const disablePoints: [string, Point][] = [
  ["right after the intent is recorded, before any change", { fn: "renameSync", match: "ledger.json", nth: 1 }],
  // Since round 12 a block is cut in place with a truncation of the file (no path: it is a call on a descriptor).
  ["after removing the first block", { fn: "ftruncateSync", nth: 1 }],
  ["after removing the first copied file", { fn: "unlinkSync", match: "/skills/", nth: 1 }],
  ["after removing a copied folder", { fn: "rmdirSync", match: "/skills/", nth: 2 }],
  ["after the configuration is written, before the ledger is final", { fn: "renameSync", match: "config.json", nth: 1 }],
];

disablePoints.forEach(([name, point], index) => {
  const signal: Signal = index % 2 === 0 ? "SIGKILL" : "SIGINT";
  const enabled = () => {
    const state = fresh();
    ok(runCli(["enable", plugin, "--activation", "always"], { env: state.env }));
    interrupted(["disable", "demo"], state.env, point, signal);
    return state;
  };

  test(`disable interrupted ${name} (${signal}): list says so; retrying disable restores every original target`, () => {
    const { home, env, before } = enabled();
    const list = ok(runCli(["list"], { env }));
    assert.match(list.stdout, /^Interrupted: disabling "demo" did not finish; the next enable, disable or uninstall finishes it\.$/m);
    ok(runCli(["disable", "demo"], { env }));
    assert.deepEqual(snapshotObject(home), before);
    assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
    assert.equal(ledgerOf(env).pending, undefined);
  });

  test(`disable interrupted ${name} (${signal}): uninstall restores every original target`, () => {
    const { home, env, before } = enabled();
    ok(runCli(["uninstall"], { env }));
    assert.deepEqual(snapshotObject(home), before);
    assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
  });

  test(`disable interrupted ${name} (${signal}): enable by id finishes the disable, then enables again completely`, () => {
    const { home, env } = enabled();
    ok(runCli(["enable", "demo"], { env }));
    assert.deepEqual(snapshotObject(home), enabledSnapshot);
    assert.equal(ledgerOf(env).entries.length, 6);
  });
});

test("a recovery that is itself interrupted is finished by the next command", () => {
  const { home, env, before } = fresh();
  interrupted(["enable", plugin, "--activation", "always"], env, { fn: "writeFileSync", match: "/skills/demo", nth: 3 }, "SIGKILL");
  interrupted(["uninstall"], env, { fn: "unlinkSync", match: "/skills/", nth: 1 }, "SIGINT");
  interrupted(["enable", plugin, "--activation", "always"], env, { fn: "writeFileSync", match: "/skills/demo", nth: 2 }, "SIGINT");
  ok(runCli(["enable", plugin, "--activation", "always"], { env }));
  assert.deepEqual(snapshotObject(home), enabledSnapshot);
  ok(runCli(["uninstall"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("undoing an interrupted enable leaves another enabled plugin's additions, and user content, as they are", () => {
  const other = join(tempDir("t3b-src-"), "other");
  ok(runCli(["plugin", "new", "other", "--dir", join(other, "..")]));
  const withOther = referenceEnabled(plugin, (env) => ok(runCli(["enable", other, "--activation", "always"], { env })));
  for (const point of [
    { fn: "writeFileSync", match: "/skills/demo/", nth: 1 },
    { fn: "appendFileSync", match: "AGENTS.md", nth: 1 },
  ]) {
    const { home, env, before } = fresh();
    ok(runCli(["enable", other, "--activation", "always"], { env }));
    const otherOnly = snapshotObject(home);
    interrupted(["enable", plugin, "--activation", "always"], env, point, "SIGKILL");
    writeFileSync(join(home, ".agents/skills/mine.md"), "the user's own file\n");
    ok(runCli(["disable", "demo"], { env }));
    assert.deepEqual(withoutMine(snapshotObject(home)), otherOnly, "only demo's additions are gone");
    assert.equal(readFileSync(join(home, ".agents/skills/mine.md"), "utf8"), "the user's own file\n");
    ok(runCli(["enable", plugin, "--activation", "always"], { env }));
    assert.deepEqual(withoutMine(snapshotObject(home)), withOther);
    ok(runCli(["disable", "demo"], { env }));
    ok(runCli(["disable", "other"], { env }));
    assert.deepEqual(withoutMine(snapshotObject(home)), { ...before, ".agents": "dir", ".agents/skills": "dir" }, "only the folders holding the user's file remain");
  }
});

/** A snapshot without the user's file .agents/skills/mine.md, which must be in it. */
function withoutMine(snapshot: Record<string, string>): Record<string, string> {
  const { [".agents/skills/mine.md"]: mine, ...rest } = snapshot;
  assert.ok(mine, "the user's file is still there");
  return rest;
}

test("copied skill files keep their mode: an executable script stays executable", () => {
  const { home, env } = fresh();
  ok(runCli(["enable", plugin], { env }));
  for (const folder of [".agents/skills", ".claude/skills"]) {
    assert.equal(statSync(join(home, folder, "demo/scripts/run.sh")).mode & 0o777, 0o755);
    assert.equal(statSync(join(home, folder, "demo/SKILL.md")).mode & 0o777, statSync(join(plugin, "skills/demo/SKILL.md")).mode & 0o777);
  }
});

test("the reported case: 3,000 files in a skill, SIGINT when the first copied SKILL.md appears; retry, or uninstall in a separate run", async () => {
  const big = demoPlugin(3000);
  const reference = referenceEnabled(big);
  for (const next of ["retry", "uninstall"] as const) {
    const { home, env, before } = fresh();
    const child = spawn(process.execPath, [cliPath, "enable", big, "--activation", "always"], { env, cwd: repoRoot, stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, signal) => resolve(signal)));
    const first = join(home, ".agents/skills/demo/SKILL.md");
    const deadline = Date.now() + 30_000;
    while (!existsSync(first) && Date.now() < deadline);
    child.kill("SIGINT");
    assert.equal(await exited, "SIGINT", "enable was interrupted while copying");

    assert.match(ok(runCli(["list"], { env })).stdout, /^Interrupted: enabling "demo" did not finish/m);
    if (next === "retry") {
      ok(runCli(["enable", big, "--activation", "always"], { env }));
      assert.deepEqual(snapshotObject(home), reference, "one consistent enabled installation");
      ok(runCli(["uninstall"], { env }));
    } else {
      ok(runCli(["uninstall"], { env }));
    }
    assert.deepEqual(snapshotObject(home), before, "original targets restored");
    assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
  }
});

// The moment the reported case interrupts: a copied file exists (created exclusively) but was not, or not fully,
// written. Modelled exactly by interrupting after a complete copy and cutting that copy short.
for (const [name, cut, removed] of [
  ["empty (created, nothing written yet)", (data: Buffer) => data.subarray(0, 0), true],
  ["partly written (a prefix of the source)", (data: Buffer) => data.subarray(0, 7), true],
  ["holding other content (not a prefix of the source)", () => Buffer.from("the user's own text\n"), false],
] as const) {
  test(`an interrupted copy whose file is ${name} is ${removed ? "removed" : "kept and named"} by recovery`, () => {
    const { home, env, before } = fresh();
    interrupted(["enable", plugin, "--activation", "always"], env, { fn: "writeFileSync", match: "/skills/demo/", nth: 1 }, "SIGINT");
    const copy = join(home, ".agents/skills/demo/SKILL.md");
    writeFileSync(copy, cut(readFileSync(join(plugin, "skills/demo/SKILL.md"))));
    const result = ok(runCli(["uninstall"], { env }));
    if (removed) assert.deepEqual(snapshotObject(home), before);
    else {
      assert.ok(result.stderr.includes(`kept ${copy}: it was changed after t3-bridge added it`), result.stderr);
      assert.deepEqual(snapshotObject(home), {
        ...before,
        ".agents": "dir",
        ".agents/skills": "dir",
        ".agents/skills/demo": "dir",
        ".agents/skills/demo/SKILL.md": snapshotObject(home)[".agents/skills/demo/SKILL.md"]!,
      });
    }
  });
}

test("an interrupted copy cut short is kept and named when its source changed since (it can no longer be recognised)", () => {
  const source = demoPlugin();
  const { home, env } = fresh();
  interrupted(["enable", source, "--activation", "always"], env, { fn: "writeFileSync", match: "/skills/demo/", nth: 1 }, "SIGKILL");
  const copy = join(home, ".agents/skills/demo/SKILL.md");
  writeFileSync(copy, "");
  writeFileSync(join(source, "skills/demo/SKILL.md"), "rewritten by the plugin's author\n");
  const result = ok(runCli(["uninstall"], { env }));
  assert.ok(result.stderr.includes(`kept ${copy}: it was changed after t3-bridge added it`), result.stderr);
  assert.equal(readFileSync(copy, "utf8"), "");
});

test("a normal disable still keeps a copied file that was emptied or cut short after enable", () => {
  const { home, env } = fresh();
  ok(runCli(["enable", plugin, "--activation", "always"], { env }));
  const copy = join(home, ".agents/skills/demo/SKILL.md");
  writeFileSync(copy, "");
  const result = ok(runCli(["disable", "demo"], { env }));
  assert.ok(result.stderr.includes(`kept ${copy}: it was changed after t3-bridge added it`), result.stderr);
});

test("a resumed disable still keeps a copied file the user emptied: only undoing an enable recognises cut-short copies", () => {
  const { home, env } = fresh();
  ok(runCli(["enable", plugin, "--activation", "always"], { env }));
  const copy = join(home, ".agents/skills/demo/SKILL.md");
  writeFileSync(copy, "");
  interrupted(["disable", "demo"], env, { fn: "renameSync", match: "ledger.json", nth: 1 }, "SIGKILL");
  const result = ok(runCli(["disable", "demo"], { env }));
  assert.ok(result.stderr.includes(`kept ${copy}: it was changed after t3-bridge added it`), result.stderr);
  assert.equal(readFileSync(copy, "utf8"), "");
});
