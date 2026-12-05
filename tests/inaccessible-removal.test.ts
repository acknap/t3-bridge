import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixtures, runCli } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 2 of repair round 9 (decision 4). Every file system call on a removal target handles its own error,
// including the first type check of an object and the walk over its parents: the inaccessible path is named
// and kept, and removal goes on with the remaining objects and the remaining plugins. Tested with the
// restriction (mode 000) still in place, at each level a removal reaches.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const cmds = join(fixtures, "plugins", "cmds");
const USER_RULES = "# my rules\n";

/** `skilled` (activation always: 2 skills in 2 skill folders, a block in 2 instruction files) and `cmds` enabled. */
function bothEnabled(agentsBefore: boolean) {
  const home = fakeHome(USER_RULES);
  if (agentsBefore) mkdirSync(join(home, ".agents"));
  const env = installedEnv(home);
  ok(runCli(["enable", skilled], { env }));
  ok(runCli(["enable", cmds], { env }));
  return { home, env };
}

/** Each level a removal reaches: [name, path below HOME made inaccessible, additions that stay behind it]. */
const levels: [string, string, string[]][] = [
  ["a configured skill folder's parent (the reported case)", ".agents", [".agents/skills/skilled-entry", ".agents/skills/skilled-extra"]],
  ["a configured skill folder", ".agents/skills", [".agents/skills/skilled-entry", ".agents/skills/skilled-extra"]],
  ["a copied skill folder", ".agents/skills/skilled-extra", [".agents/skills/skilled-extra"]],
  ["a copied skill file", ".agents/skills/skilled-extra/SKILL.md", [".agents/skills/skilled-extra/SKILL.md"]],
  ["a pre-existing instruction file", ".claude/CLAUDE.md", []],
  ["a folder t3-bridge created for an instruction file", ".codex", [".codex/AGENTS.md"]],
];

/** Every addition `skilled` makes, below HOME. */
const additions = [
  ".agents/skills/skilled-entry/SKILL.md",
  ".agents/skills/skilled-extra/SKILL.md",
  ".claude/skills/skilled-entry/SKILL.md",
  ".claude/skills/skilled-extra/SKILL.md",
  ".codex/AGENTS.md",
];

/** True if `rel` is `kept` or lies inside it. */
const within = (rel: string, kept: string[]) => kept.some((k) => rel === k || rel.startsWith(`${k}/`));

for (const agentsBefore of [false, true]) {
  for (const [name, rel, keptBehind] of levels) {
    if (agentsBefore && !rel.startsWith(".agents")) continue;
    const variant = agentsBefore ? " (~/.agents existed before install)" : "";
    for (const command of ["uninstall", "disable"] as const) {
      test(`${name} cannot be read${variant}: ${command} names it, keeps it, and removes everything else`, () => {
        const { home, env } = bothEnabled(agentsBefore);
        const restricted = join(home, rel);
        const parentOfRestricted = join(restricted, "..");
        chmodSync(restricted, 0o000);
        try {
          let output: string;
          if (command === "uninstall") {
            const result = ok(runCli(["uninstall"], { env }));
            output = result.stdout + result.stderr;
            assert.match(result.stdout, /^Disabled skilled\.$/m);
            assert.match(result.stdout, /^Disabled cmds\.$/m);
            assert.match(result.stdout, /Uninstalled t3-bridge; removed /);
            assert.equal(existsSync(env.T3_BRIDGE_HOME!), false, "the bridge installation is removed");
            assert.notEqual(runCli(["list"], { env }).status, 0, "nothing is enabled any more");
          } else {
            const first = ok(runCli(["disable", "skilled"], { env }));
            const second = ok(runCli(["disable", "cmds"], { env }));
            output = first.stdout + first.stderr + second.stdout + second.stderr;
            assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
            assert.deepEqual(JSON.parse(readFileSync(join(env.T3_BRIDGE_HOME!, "ledger.json"), "utf8")).entries, []);
          }
          // The kept object is the restricted path or one inside it, named with the error that kept it.
          const named = output.split("\n").filter((line) => line.includes(`kept ${restricted}`) && line.includes("EACCES"));
          assert.ok(named.length > 0, `the inaccessible path is named with its error: ${output}`);
          const call = runCli(["call", "cmds.text"], { env });
          assert.notEqual(call.status, 0, "cmds.text is no longer available");
          assert.equal(call.stdout, "");

          chmodSync(restricted, lstatSync(restricted).isDirectory() ? 0o755 : 0o644);
          for (const addition of additions) {
            const stays = within(addition, keptBehind) || within(addition, [rel]);
            assert.equal(existsSync(join(home, addition)), stays, `${addition} ${stays ? "is kept" : "is removed"}`);
          }
          const rules = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8");
          if (rel === ".claude/CLAUDE.md") assert.match(rules, /BEGIN t3-bridge:skilled/, "the unreadable file is left as it is");
          else assert.equal(rules, USER_RULES, "the block is removed from the readable instruction file");
          assert.equal(existsSync(join(home, ".claude", "skills")), false, "the accessible created skill folder is removed");
          assert.ok(existsSync(parentOfRestricted));
        } finally {
          if (existsSync(restricted)) chmodSync(restricted, lstatSync(restricted).isDirectory() ? 0o755 : 0o644);
        }
      });
    }
  }
}

test("disable of one plugin goes on with its other objects when one is inaccessible, and a later disable of another plugin still works", () => {
  const { home, env } = bothEnabled(false);
  const restricted = join(home, ".agents", "skills", "skilled-entry");
  chmodSync(restricted, 0o000);
  try {
    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.ok(result.stderr.includes(`kept ${restricted}`), result.stderr);
    assert.equal(existsSync(join(home, ".agents", "skills", "skilled-extra")), false);
    assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), USER_RULES);
    ok(runCli(["disable", "cmds"], { env }));
    assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
  } finally {
    chmodSync(restricted, 0o755);
  }
});
