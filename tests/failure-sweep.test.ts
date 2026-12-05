import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir, type CliResult } from "./helpers/cli.ts";

// Repair round 10, Class P (findings 1 and 4): a failed operation must not leave state that a later command
// misinterprets. Failure sweep: before each command (enable, disable, uninstall, install), each target in turn is
// made non-writable, non-readable, or both, with a real chmod (not an injected I/O fault). The command runs, the
// permission is restored, and then the command is retried and disable, uninstall and install run. Checks:
// - the user's instruction file keeps the user's bytes, and the user's own skill is untouched, at every step;
// - no command crashes (no stack trace), and each command that fails says why;
// - after uninstall, HOME is exactly as before install, except an object a removal named as kept with the file
//   system error that kept it (round 9's rule for removal: such an object is kept, named, and its record dropped)
//   and the folders that hold it; a failed enable or install leaves no such exception;
// - install then works again and gives a fresh installation.

const skilled = join(fixtures, "plugins", "skilled");
const cmds = join(fixtures, "plugins", "cmds");
/** The user's instruction file: bytes that are not UTF-8, and no newline at the end. */
const USER = Buffer.concat([Buffer.from("personal rules\n"), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from("no newline at the end")]);
const MINE = "---\nname: mine\ndescription: Mine.\n---\n";

type Command = "enable" | "disable" | "uninstall" | "install";
const MODES = { "non-writable": { file: 0o444, dir: 0o555 }, "non-readable": { file: 0o200, dir: 0o333 }, inaccessible: { file: 0o000, dir: 0o000 } };
type Mode = keyof typeof MODES;

interface World {
  home: string;
  state: string;
  bridge: string;
  env: Record<string, string>;
  before: Record<string, string>;
  stateBefore: Record<string, string>;
}

/** HOME with ~/.claude/CLAUDE.md (USER), a user's skill, and an empty ~/.agents; ~/.codex is created by enable. */
function world(command: Command): World {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude", "skills", "mine"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), MINE);
  writeFileSync(join(home, ".claude", "CLAUDE.md"), USER);
  mkdirSync(join(home, ".agents"));
  const state = tempDir("t3b-state-");
  const bridge = join(state, "bridge");
  if (command === "install") mkdirSync(bridge); // an existing empty folder; the parent case is the state folder
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge });
  const before = snapshotObject(home);
  const stateBefore = snapshotObject(state);
  if (command !== "install") {
    ok(runCli(["install"], { env }), "install");
    ok(runCli(["enable", cmds], { env }), "enable cmds");
    if (command !== "enable") ok(runCli(["enable", skilled], { env }), "enable skilled");
  }
  return { home, state, bridge, env, before, stateBefore };
}

function ok(result: CliResult, where: string): CliResult {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const args: Record<Command, string[]> = {
  enable: ["enable", skilled],
  disable: ["disable", "skilled"],
  uninstall: ["uninstall"],
  install: ["install"],
};

/** Targets per command, relative to HOME (or `@bridge/...` in the bridge home, `@state` for its parent). */
const shared = [".", ".claude", ".claude/CLAUDE.md", ".claude/skills", ".agents", "@bridge", "@bridge/config.json", "@bridge/ledger.json"];
const added = [
  ".agents/skills",
  ".agents/skills/skilled-entry",
  ".agents/skills/skilled-entry/SKILL.md",
  ".agents/skills/skilled-entry/references",
  ".claude/skills/skilled-extra",
  ".codex",
  ".codex/AGENTS.md",
];
const targets: Record<Command, string[]> = {
  enable: shared,
  disable: [...shared, ...added],
  uninstall: [...shared, ...added],
  install: ["@state", "@bridge"],
};

function resolveTarget(w: World, target: string): string {
  if (target === "@state") return w.state;
  if (target.startsWith("@bridge")) return join(w.bridge, target.slice("@bridge".length));
  return join(w.home, target);
}

/** The user's content, which must survive every step. */
function assertUserContent(w: World, where: string) {
  const rules = readFileSync(join(w.home, ".claude", "CLAUDE.md"));
  assert.ok(rules.subarray(0, USER.length).equals(USER), `${where}: the user's bytes in CLAUDE.md are intact`);
  assert.equal(readFileSync(join(w.home, ".claude", "skills", "mine", "SKILL.md"), "utf8"), MINE, `${where}: the user's skill`);
}

function assertNoCrash(result: CliResult, where: string) {
  assert.doesNotMatch(result.stderr, /^\s+at .+:\d+:\d+\)?$/m, `${where}: no stack trace\n${result.stderr}`);
  if (result.status !== 0) assert.match(result.stderr, /^t3-bridge \S+: ./m, `${where}: a failure says why`);
}

/** Paths an output names as kept with a file system error (`kept <path>: ... (E...: ...)`). */
function keptPaths(output: string): string[] {
  const out: string[] = [];
  for (const match of output.matchAll(/kept (?:the \S+ block in )?(\/\S+?): [^\n]*\(E[A-Z]+\b/g)) out.push(match[1]!);
  return out;
}

let cases = 0;
for (const command of ["enable", "disable", "uninstall", "install"] as Command[]) {
  for (const target of targets[command]) {
    for (const mode of Object.keys(MODES) as Mode[]) {
      cases++;
      test(`failure sweep: ${command} with ${target} ${mode}`, () => {
        const w = world(command);
        const path = resolveTarget(w, target);
        const original = lstatSync(path).mode & 0o7777;
        const isDir = lstatSync(path).isDirectory();
        const where = `${command} with ${target} ${mode}`;
        chmodSync(path, isDir ? MODES[mode].dir : MODES[mode].file);
        let first: CliResult;
        try {
          first = runCli(args[command], { env: w.env });
        } finally {
          if (existsSync(path)) chmodSync(path, original);
        }
        assertNoCrash(first, where);
        assertUserContent(w, `${where}, after the command`);
        let output = first.stdout + first.stderr;

        const steps: [string, string[]][] = [
          ["retry", args[command]],
          ["disable", ["disable", "skilled"]],
          ["uninstall", ["uninstall"]],
        ];
        let uninstalled: CliResult | undefined;
        for (const [name, stepArgs] of steps) {
          const result = runCli(stepArgs, { env: w.env });
          assertNoCrash(result, `${where}, then ${name}`);
          assertUserContent(w, `${where}, then ${name}`);
          output += result.stdout + result.stderr;
          if (name === "uninstall") uninstalled = result;
        }
        // Uninstall succeeds, unless an earlier step already uninstalled (then nothing of t3-bridge is left).
        if (uninstalled!.status !== 0) assert.match(uninstalled!.stderr, /is not installed in \S+ \(no installation record\)/, `${where}: ${output}`);
        assert.equal(existsSync(join(w.bridge, "ledger.json")), false, `${where}: no installation is left`);

        // HOME is as before install, except objects a removal named as kept (and the folders that hold them).
        const kept = command === "enable" || command === "install" ? [] : keptPaths(output).map((p) => relative(w.home, p));
        const allowed = (rel: string) => kept.some((k) => k === rel || k.startsWith(`${rel}${sep}`) || rel.startsWith(`${k}${sep}`));
        const after = snapshotObject(w.home);
        for (const rel of new Set([...Object.keys(after), ...Object.keys(w.before)])) {
          if (after[rel] === w.before[rel]) continue;
          assert.ok(allowed(rel), `${where}: ${rel} differs after uninstall (${w.before[rel]} -> ${after[rel]}); kept: ${kept}\n${output}`);
        }

        const installed = ok(runCli(["install"], { env: w.env }), `${where}, then install`);
        assertNoCrash(installed, where);
        assert.match(ok(runCli(["list"], { env: w.env }), `${where}, then list`).stdout, /^No plugins enabled\.$/m);
        ok(runCli(["uninstall"], { env: w.env }), `${where}, final uninstall`);
        if (command !== "install") assert.deepEqual(snapshotObject(w.state), w.stateBefore, `${where}: the bridge home's folder`);
      });
    }
  }
}

test("failure sweep size", () => {
  // 8 enable targets, 15 disable and 15 uninstall targets, 2 install targets, 3 modes each.
  assert.equal(cases, (8 + 15 + 15 + 2) * 3);
});
