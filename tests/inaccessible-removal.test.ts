import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtures, runCli, snapshotObject, tempDir, type CliResult } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 2 of repair round 9 (decision 4), and the standing finding of repair round 11 (decisions 4 and 7).
// Every file system call on a removal target handles its own error, including the first type check of an object
// and the walk over its parents: the inaccessible path is named with its error, and removal goes on with the
// remaining objects and the remaining plugins. Since round 11 (lead decision, option b), an object t3-bridge
// cannot remove because of a file system error keeps its ownership records, so that a later disable or
// uninstall retries it: the command exits 1 and says how to retry, `list` shows the pending cleanup, and once
// the permission is restored a retry removes it. Tested as an unprivileged user with a real chmod, kept in place
// for the first attempt and one retry, at each level a removal reaches.

function ok(result: CliResult, where = "") {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

function failed(result: CliResult, where = "") {
  assert.equal(result.status, 1, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const cmds = join(fixtures, "plugins", "cmds");
const USER_RULES = "# my rules\n";

/**
 * The `skilled` fixture (activation always: 2 skills in 2 skill folders, a block in 2 instruction files) with one
 * command added, `skilled.hello`, so that the test can see that the affected plugin's commands are unavailable.
 */
function skilledWithCommand(): string {
  const dir = join(tempDir("t3b-plugin-"), "skilled");
  cpSync(join(fixtures, "plugins", "skilled"), dir, { recursive: true });
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "hello.sh"), `#!/bin/sh\ncat > /dev/null\nprintf '{"ok": true, "output": "hello from skilled"}\\n'\n`, { mode: 0o755 });
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  manifest.commands = { "skilled.hello": { run: "bin/hello.sh", description: "Says hello." } };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  return dir;
}

/** `skilled` and `cmds` enabled; `before` is HOME before install. */
function bothEnabled(agentsBefore: boolean) {
  const home = fakeHome(USER_RULES);
  if (agentsBefore) mkdirSync(join(home, ".agents"));
  const before = snapshotObject(home);
  const env = installedEnv(home);
  ok(runCli(["enable", skilledWithCommand()], { env }), "enable skilled");
  ok(runCli(["enable", cmds], { env }), "enable cmds");
  return { home, env, before };
}

/** Each restricted target: [name, path below HOME, mode, additions of `skilled` that stay behind it]. */
const levels: [string, string, number, string[]][] = [
  ["a configured skill folder's parent", ".agents", 0o000, [".agents/skills/skilled-entry", ".agents/skills/skilled-extra"]],
  ["a configured skill folder", ".agents/skills", 0o000, [".agents/skills/skilled-entry", ".agents/skills/skilled-extra"]],
  ["a copied skill folder", ".agents/skills/skilled-extra", 0o000, [".agents/skills/skilled-extra"]],
  ["a copied skill file", ".agents/skills/skilled-extra/SKILL.md", 0o000, [".agents/skills/skilled-extra/SKILL.md"]],
  ["the pre-existing instruction file", ".claude/CLAUDE.md", 0o000, []],
  ["the pre-existing instruction file", ".claude/CLAUDE.md", 0o200, []],
  ["a folder t3-bridge created for an instruction file", ".codex", 0o000, [".codex/AGENTS.md"]],
  ["a file t3-bridge created", ".codex/AGENTS.md", 0o444, [".codex/AGENTS.md"]],
];

/** Every addition `skilled` makes, below HOME. */
const additions = [
  ".agents/skills/skilled-entry/SKILL.md",
  ".agents/skills/skilled-entry/references/details.md",
  ".agents/skills/skilled-extra/SKILL.md",
  ".claude/skills/skilled-entry/SKILL.md",
  ".claude/skills/skilled-extra/SKILL.md",
  ".codex/AGENTS.md",
];

/** True if `rel` is one of `kept` or lies inside one. */
const within = (rel: string, kept: string[]) => kept.some((k) => rel === k || rel.startsWith(`${k}/`));

interface LedgerJson {
  entries: { plugin: string; path: string }[];
  createdDirs: string[];
  createdFiles: string[];
  edits?: { path: string; op: { plugin: string } }[];
  cleanup?: { plugin: string; blocked: { path: string; error: string }[] }[];
}

const ledgerOf = (env: Record<string, string>): LedgerJson => JSON.parse(readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json"), "utf8"));

/** True if `a` and `b` are one path, or one lies inside the other. */
const related = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/**
 * The state while the restriction is in place: the restricted path is named with its error and listed as blocked
 * cleanup of `skilled`, and the ledger still records what t3-bridge added there (a skill copy, a block, a write
 * of an instruction file, or a file or folder it created), so that a retry can remove it.
 */
function assertBlocked(home: string, env: Record<string, string>, restricted: string, keptBehind: string[], output: string, where: string) {
  const named = output.split("\n").filter((line) => line.includes(`kept ${restricted}`) && line.includes("EACCES"));
  assert.ok(named.length > 0, `${where}: the inaccessible path is named with its error: ${output}`);
  assert.match(output, /run "t3-bridge (disable skilled|uninstall)" again/, `${where}: says how to retry`);

  const ledger = ledgerOf(env);
  const cleanup = (ledger.cleanup ?? []).find((c) => c.plugin === "skilled");
  assert.ok(cleanup !== undefined, `${where}: the ledger records the pending cleanup of skilled: ${JSON.stringify(ledger)}`);
  assert.ok(cleanup.blocked.some((b) => related(b.path, restricted) && /EACCES/.test(b.error)), `${where}: ${JSON.stringify(cleanup)}`);
  assert.deepEqual(ledger.cleanup!.map((c) => c.plugin), ["skilled"], `${where}: only skilled has cleanup pending`);
  const evidence = [
    ...ledger.entries.filter((entry) => entry.plugin === "skilled").map((entry) => entry.path),
    ...(ledger.edits ?? []).filter((edit) => edit.op.plugin === "skilled").map((edit) => edit.path),
    ...ledger.createdFiles,
    ...ledger.createdDirs,
  ];
  assert.ok(evidence.some((path) => related(path, restricted)), `${where}: the ownership records of the blocked work are kept: ${JSON.stringify(ledger)}`);

  const list = ok(runCli(["list"], { env }), `${where}: list`);
  assert.doesNotMatch(list.stdout, /^skilled\t/m, `${where}: skilled is not listed as enabled`);
  assert.match(list.stdout, /^Cleanup pending for skilled /m, `${where}: list shows the pending cleanup\n${list.stdout}`);
  assert.ok(list.stdout.split("\n").some((line) => line.startsWith("  ") && line.includes("EACCES") && cleanup.blocked.some((b) => line.includes(b.path))), list.stdout);
  assert.doesNotMatch(list.stdout, /^Cleanup pending for cmds /m);

  const call = runCli(["call", "skilled.hello"], { env });
  assert.notEqual(call.status, 0, `${where}: the affected plugin's command is unavailable`);
  assert.equal(call.stdout, "");

  // Every accessible addition of skilled outside the restricted path is removed.
  for (const addition of additions) {
    if (within(addition, [restricted.slice(home.length + 1)])) continue;
    const stays = within(addition, keptBehind);
    if (!stays) assert.equal(existsSync(join(home, addition)), false, `${where}: ${addition} is removed`);
  }
  assert.equal(existsSync(join(home, ".claude", "skills")), false, `${where}: the accessible created skill folder is removed`);
  if (!restricted.endsWith("CLAUDE.md")) assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), USER_RULES, where);
}

for (const agentsBefore of [false, true]) {
  for (const [name, rel, mode, keptBehind] of levels) {
    if (agentsBefore && !rel.startsWith(".agents")) continue;
    const variant = `${agentsBefore ? " (~/.agents existed before install)" : ""} at ${mode.toString(8).padStart(3, "0")}`;
    for (const command of ["disable", "uninstall"] as const) {
      test(`${name}${variant}: ${command} exits 1 and keeps the records; a retry removes it once the permission is restored`, () => {
        const { home, env, before } = bothEnabled(agentsBefore);
        const restricted = join(home, rel);
        const original = lstatSync(restricted).mode & 0o7777;
        const args = command === "disable" ? ["disable", "skilled"] : ["uninstall"];
        chmodSync(restricted, mode);
        try {
          for (const attempt of ["first attempt", "retry while still blocked"]) {
            const where = `${command}, ${attempt}`;
            const result = failed(runCli(args, { env }), where);
            const output = result.stdout + result.stderr;
            assert.match(result.stderr, /^t3-bridge (disable|uninstall): /m, `${where}: the failure says why`);
            assertBlocked(home, env, restricted, keptBehind, output, where);
            if (command === "disable") {
              const said = attempt === "first attempt" ? /^Disabled skilled\.$/m : /^Retried the cleanup of skilled; it is disabled\.$/m;
              assert.match(result.stdout, said, `${where}: ${result.stdout}`);
              // The other plugin is untouched and its command still works.
              assert.match(ok(runCli(["list"], { env })).stdout, /^cmds\t/m);
              assert.equal(ok(runCli(["call", "cmds.text"], { env }), `${where}: cmds.text`).stdout, "hello from sh\n");
            } else {
              assert.ok(existsSync(join(env.T3_BRIDGE_HOME!, "ledger.json")), `${where}: the bridge home and its ledger are kept`);
              assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m, `${where}: every plugin is disabled`);
              assert.notEqual(runCli(["call", "cmds.text"], { env }).status, 0, `${where}: cmds is disabled`);
              assert.equal(ledgerOf(env).entries.some((entry) => entry.plugin === "cmds"), false);
            }
          }
        } finally {
          chmodSync(restricted, original);
        }

        // A fresh process, with the permission restored, finishes the cleanup.
        const retried = ok(runCli(args, { env }), `${command} once the permission is restored`);
        assert.doesNotMatch(retried.stderr, /EACCES|kept /, retried.stderr);
        if (command === "disable") assert.match(retried.stdout, /^Finished the cleanup of skilled; it is disabled\.$/m, retried.stdout);
        assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), USER_RULES, "the user's instruction file is byte-identical");
        for (const addition of additions) assert.equal(existsSync(join(home, addition)), false, `${addition} is removed`);
        if (command === "disable") {
          const list = ok(runCli(["list"], { env })).stdout;
          assert.doesNotMatch(list, /Cleanup pending/, list);
          assert.equal(ledgerOf(env).cleanup, undefined);
          assert.equal(ledgerOf(env).entries.some((entry) => entry.plugin === "skilled"), false);
          assert.match(runCli(["disable", "skilled"], { env }).stderr, /plugin "skilled" is not enabled/);
          assert.notEqual(runCli(["call", "skilled.hello"], { env }).status, 0);
          ok(runCli(["uninstall"], { env }), "uninstall");
        }
        assert.equal(existsSync(env.T3_BRIDGE_HOME!), false, "the bridge home t3-bridge created is removed");
        assert.deepEqual(snapshotObject(home), before, "HOME is exactly as before install");
      });
    }
  }
}

// Companion case: the user edits the block while its removal is blocked. The retry rechecks the content, keeps
// the edited file as it is, and names it.
for (const [rel, mode] of [[".claude/CLAUDE.md", 0o000], [".claude/CLAUDE.md", 0o444]] as const) {
  for (const command of ["disable", "uninstall"] as const) {
    test(`${rel} at ${mode.toString(8).padStart(3, "0")}: the user edits the block before the ${command} retry; the edit survives and is named`, () => {
      const { home, env } = bothEnabled(false);
      const rules = join(home, rel);
      const args = command === "disable" ? ["disable", "skilled"] : ["uninstall"];
      chmodSync(rules, mode);
      try {
        failed(runCli(args, { env }), "first attempt");
      } finally {
        chmodSync(rules, 0o644);
      }
      const edited = readFileSync(rules, "utf8").replace("load the skill", "please load the skill");
      assert.notEqual(edited, readFileSync(rules, "utf8"));
      writeFileSync(rules, edited);
      const result = ok(runCli(args, { env }), "retry");
      assert.equal(readFileSync(rules, "utf8"), edited, "the user's edit survives byte for byte");
      assert.ok(result.stderr.split("\n").some((line) => line.includes(rules) && /changed/.test(line)), `the edited file is named: ${result.stderr}`);
      if (command === "disable") {
        assert.doesNotMatch(ok(runCli(["list"], { env })).stdout, /Cleanup pending/);
        ok(runCli(["uninstall"], { env }));
      }
      assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
      assert.equal(existsSync(join(home, ".agents")), false);
      assert.equal(existsSync(join(home, ".codex")), false);
    });
  }
}

test("disable of one plugin goes on with its other objects when one is inaccessible, and a later disable of another plugin still works", () => {
  const { home, env } = bothEnabled(false);
  const restricted = join(home, ".agents", "skills", "skilled-entry");
  chmodSync(restricted, 0o000);
  try {
    const result = failed(runCli(["disable", "skilled"], { env }));
    assert.ok(result.stderr.includes(`kept ${restricted}`), result.stderr);
    assert.equal(existsSync(join(home, ".agents", "skills", "skilled-extra")), false);
    assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), USER_RULES);
    const other = ok(runCli(["disable", "cmds"], { env }));
    assert.doesNotMatch(other.stderr, /EACCES/, "the other plugin's disable is not affected");
    assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
  } finally {
    chmodSync(restricted, 0o755);
  }
});

test("enable of a plugin with pending cleanup retries the cleanup first: refused while blocked, enabled once it is done", () => {
  const { home, env } = bothEnabled(false);
  const restricted = join(home, ".agents", "skills", "skilled-extra");
  chmodSync(restricted, 0o000);
  let refused: CliResult;
  try {
    failed(runCli(["disable", "skilled"], { env }));
    refused = failed(runCli(["enable", "skilled"], { env }), "enable while blocked");
  } finally {
    chmodSync(restricted, 0o755);
  }
  assert.match(refused.stderr, /cleanup/);
  assert.ok(refused.stderr.includes(restricted), refused.stderr);
  assert.doesNotMatch(ok(runCli(["list"], { env })).stdout, /^skilled\t/m, "it stays disabled");
  const enabled = ok(runCli(["enable", "skilled"], { env }), "enable once accessible");
  assert.match(enabled.stdout, /Enabled skilled\./);
  assert.doesNotMatch(ok(runCli(["list"], { env })).stdout, /Cleanup pending/);
  assert.equal(ok(runCli(["call", "skilled.hello"], { env })).stdout, "hello from skilled\n");
  ok(runCli(["uninstall"], { env }));
  assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), USER_RULES);
  assert.equal(existsSync(join(home, ".agents")), false);
});

test("install while cleanup is pending changes nothing and names the pending cleanup", () => {
  const { home, env } = bothEnabled(false);
  const restricted = join(home, ".agents", "skills", "skilled-extra");
  chmodSync(restricted, 0o000);
  try {
    failed(runCli(["uninstall"], { env }));
    const ledger = readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json"));
    const result = ok(runCli(["install"], { env }), "install");
    assert.match(result.stdout, /already installed/);
    assert.match(result.stdout, /Cleanup pending for skilled /);
    assert.ok(readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json")).equals(ledger), "install changes nothing");
  } finally {
    chmodSync(restricted, 0o755);
  }
  ok(runCli(["uninstall"], { env }));
  assert.equal(existsSync(join(home, ".agents")), false);
});
