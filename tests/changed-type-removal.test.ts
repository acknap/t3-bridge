import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 2 of repair round 8 (decision 4). A recorded object that has a different type now than t3-bridge
// recorded (an instruction file that is now a folder, a skill file or folder that is now something else, a
// created folder that is now a file), or that cannot be changed, is kept and named; removal goes on with
// everything else, so disable and uninstall still remove all other additions and disable every plugin.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** `alpha` enabled with activation always and `beta` with auto, in a fresh HOME (pre-existing ~/.claude/CLAUDE.md). */
function twoEnabled() {
  const parent = tempDir("t3b-plugins-");
  ok(runCli(["plugin", "new", "alpha", "--dir", parent]));
  ok(runCli(["plugin", "new", "beta", "--dir", parent]));
  mkdirSync(join(parent, "alpha", "skills", "alpha", "references"));
  writeFileSync(join(parent, "alpha", "skills", "alpha", "references", "notes.md"), "notes\n");
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", join(parent, "alpha"), "--activation", "always"], { env }));
  ok(runCli(["enable", join(parent, "beta")], { env }));
  return { home, env };
}

/** Moves `path` aside and puts `make(path)` in its place. */
function replace(path: string, make: (path: string) => void): void {
  renameSync(path, join(tempDir("t3b-aside-"), "moved"));
  make(path);
}

const emptyFolder = (path: string) => mkdirSync(path);
const folderWithFile = (path: string) => {
  mkdirSync(path);
  writeFileSync(join(path, "mine.txt"), "mine\n");
};
const plainFile = (path: string) => writeFileSync(path, "not what t3-bridge added\n");
const fifo = (path: string) => execFileSync("mkfifo", [path]);

/** Each recorded object, replaced by another type: [name, path below HOME, replacement]. */
const cases: [string, string, (path: string) => void][] = [
  ["the reported case: a pre-existing instruction file replaced by an empty folder", ".claude/CLAUDE.md", emptyFolder],
  ["a pre-existing instruction file replaced by a folder with a file", ".claude/CLAUDE.md", folderWithFile],
  ["a pre-existing instruction file replaced by a named pipe", ".claude/CLAUDE.md", fifo],
  ["an instruction file t3-bridge created replaced by a folder", ".codex/AGENTS.md", folderWithFile],
  ["a folder t3-bridge created for an instruction file replaced by a file", ".codex", plainFile],
  ["a copied skill file replaced by a folder", ".agents/skills/alpha/SKILL.md", folderWithFile],
  ["a copied skill file replaced by a named pipe", ".agents/skills/alpha/SKILL.md", fifo],
  ["a copied skill folder replaced by a file", ".agents/skills/alpha", plainFile],
  ["a nested copied skill folder replaced by a file", ".agents/skills/alpha/references", plainFile],
  ["a skill folder t3-bridge created replaced by a file", ".claude/skills", plainFile],
];

/** What must be gone afterwards: every addition except the replaced object and what lies inside it. */
function assertRemovedExcept(home: string, replaced: string) {
  const additions = [
    ".agents/skills/alpha/SKILL.md",
    ".agents/skills/alpha/references/notes.md",
    ".agents/skills/beta/SKILL.md",
    ".claude/skills/alpha/SKILL.md",
    ".claude/skills/beta/SKILL.md",
  ];
  for (const rel of additions) {
    if (rel === replaced || rel.startsWith(`${replaced}/`)) continue;
    assert.equal(existsSync(join(home, rel)), false, `${rel} was removed`);
  }
  if (replaced !== ".claude/CLAUDE.md") assert.equal(lstatSync(join(home, ".claude/CLAUDE.md")).isFile(), true);
}

for (const [name, rel, make] of cases) {
  for (const command of ["uninstall", "disable"] as const) {
    test(`${name}: ${command} keeps it, names it, and removes everything else`, () => {
      const { home, env } = twoEnabled();
      const path = join(home, rel);
      replace(path, make);
      const kept = lstatSync(path).isDirectory() ? snapshotObject(path) : undefined;

      if (command === "uninstall") {
        const result = ok(runCli(["uninstall"], { env }));
        assert.match(result.stdout, /^Disabled alpha\.$/m);
        assert.match(result.stdout, /^Disabled beta\.$/m);
        assert.match(result.stdout, /Uninstalled t3-bridge; removed /);
        assert.ok(result.stderr.includes(`kept ${path}:`), result.stderr);
        assert.equal(existsSync(env.T3_BRIDGE_HOME!), false, "the bridge installation is removed");
      } else {
        const alpha = ok(runCli(["disable", "alpha"], { env }));
        const beta = ok(runCli(["disable", "beta"], { env }));
        assert.ok(`${alpha.stderr}${beta.stderr}`.includes(`kept ${path}:`), alpha.stderr + beta.stderr);
        assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
      }
      assert.equal(existsSync(path), true, "the replacement survives");
      if (kept !== undefined) assert.deepEqual(snapshotObject(path), kept, "with its content");
      if (!rel.startsWith(".codex")) assert.equal(existsSync(join(home, ".codex")), false, "the created folder is removed");
      assertRemovedExcept(home, rel);
    });
  }
}

// Since repair round 11 (lead decision, option b), what a file system error keeps keeps its records: uninstall exits 1,
// stays installed, and a retry once the folder can be changed removes the rest.
test("a recorded folder that cannot be changed: uninstall keeps what it cannot remove, names it, and removes everything else", () => {
  const { home, env } = twoEnabled();
  const locked = join(home, ".agents/skills/alpha");
  chmodSync(locked, 0o555);
  try {
    const result = runCli(["uninstall"], { env });
    assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    assert.match(result.stdout, /^Disabled alpha\.$/m);
    assert.match(result.stdout, /^Disabled beta\.$/m);
    assert.ok(result.stderr.includes(`kept ${join(locked, "SKILL.md")}:`), result.stderr);
    assert.match(result.stderr, /run "t3-bridge uninstall" again/);
    assert.equal(existsSync(join(env.T3_BRIDGE_HOME!, "ledger.json")), true, "t3-bridge stays installed with its records");
    assertRemovedExcept(home, ".agents/skills/alpha");
    assert.equal(existsSync(join(home, ".codex")), false);
  } finally {
    chmodSync(locked, 0o755);
  }
  ok(runCli(["uninstall"], { env }));
  assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
  assert.equal(existsSync(join(home, ".agents")), false, "the retry removes the rest");
});
