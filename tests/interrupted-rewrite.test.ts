import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { makePlugin } from "./helpers/plugins.ts";
import { changingCalls, killAt, killAtCall } from "./helpers/sweep.ts";

// Finding 1 of repair round 9 (decision 7): an interrupted removal of a block from a shared instruction file must keep
// every byte outside the block. Since repair round 12 (plan change, owner option c) t3-bridge records no bytes of the
// user's: a removal finds the block by its markers in the file as it is now and cuts it in place (so every hard link
// keeps sharing the file). A cut at the end of the file is one truncation; a block followed by other text is first
// moved to the end in one write, then truncated. A process killed after any of these calls leaves a file whose next
// removal gives the same result, also through a second interruption.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const PERSONAL = Buffer.from("personal rules\n");
/** Bytes that are not UTF-8 and no newline at the end. */
const UNUSUAL = Buffer.concat([Buffer.from("rules\n"), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from("no newline at the end")]);

interface Setup {
  home: string;
  env: Record<string, string>;
  /** Every name of the user's instruction file: the configured ones, and hard links. */
  names: string[];
  before: Record<string, string>;
}

/**
 * A HOME whose ~/.claude/CLAUDE.md holds `content`, with a hard link to it under another name; with
 * `agentsLink`, ~/.codex/AGENTS.md is a hard link to it too (two configured names, one file). Installed, and
 * `skilled` (activation always) enabled.
 */
function enabled(content: Buffer, agentsLink = false): Setup {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  const rules = join(home, ".claude", "CLAUDE.md");
  writeFileSync(rules, content);
  mkdirSync(join(home, "notes"));
  linkSync(rules, join(home, "notes", "rules.md"));
  const names = [rules, join(home, "notes", "rules.md")];
  if (agentsLink) {
    mkdirSync(join(home, ".codex"));
    linkSync(rules, join(home, ".codex", "AGENTS.md"));
    names.push(join(home, ".codex", "AGENTS.md"));
  }
  const before = snapshotObject(home);
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: join(tempDir("t3b-state-"), "bridge") });
  ok(runCli(["install"], { env }));
  ok(runCli(["enable", skilled], { env }));
  return { home, env, names, before };
}

/** The user's bytes, identical through every name, and every name still one file. */
function assertUserContent(setup: Setup, content: Buffer) {
  const inode = statSync(setup.names[0]!).ino;
  for (const name of setup.names) {
    assert.deepEqual(readFileSync(name), content, `${name} holds the user's bytes`);
    assert.equal(statSync(name).ino, inode, `${name} is still a hard link to the same file`);
  }
}

/** HOME is as before enable, and t3-bridge's folder is gone. */
function assertRestored(setup: Setup) {
  assert.deepEqual(snapshotObject(setup.home), setup.before);
}

const finishers: [string, string[]][] = [
  ["uninstall", ["uninstall"]],
  ["a retried disable", ["disable", "skilled"]],
];

for (const [finisher, args] of finishers) {
  test(`the reported case: disable killed right after it opened the instruction file to change it; ${finisher} restores the user's bytes`, () => {
    const setup = enabled(PERSONAL);
    // The first open for writing of CLAUDE.md is the one that cuts the block (until round 12, it truncated the file).
    killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
    ok(runCli(args, { env: setup.env }));
    assertUserContent(setup, PERSONAL);
    assertRestored(setup);
  });
}

type Call = [string, string];
/** The index (in the trace of an uninterrupted disable) of the call after which the process is killed. */
type Point = (calls: Call[]) => number;
/** The open of CLAUDE.md for the cut, and the first call of `fn` on that descriptor after it. */
const openOfRules: Point = (calls) => calls.findIndex(([fn, path]) => fn === "openSync" && path.endsWith("CLAUDE.md"));
const afterOpen = (name: string): Point => (calls) => {
  const open = openOfRules(calls);
  return calls.findIndex(([fn], index) => index > open && fn === name);
};

const points: [string, Point][] = [
  ["right after it opened the file to cut the block", openOfRules],
  ["right after it truncated the file (the cut)", afterOpen("ftruncateSync")],
];

/** Kills `args` after the call `point` selects in the trace of the same command in an identical world from `probe`. */
function killAtPoint(args: string[], env: Record<string, string>, probe: () => Setup, point: Point) {
  const { calls, points: numbers } = changingCalls(args, probe().env);
  const index = point(calls);
  assert.ok(index >= 0, JSON.stringify(calls));
  killAt(args, env, numbers[index]!, JSON.stringify(calls[index]));
}

for (const agentsLink of [false, true]) {
  const variant = agentsLink ? " (the two configured names are hard links to one file)" : " (with a hard link under another name)";
  for (const [when, point] of points) {
    for (const [finisher, args] of finishers) {
      test(`disable killed ${when}${variant}; ${finisher} keeps every byte outside the block`, () => {
        const setup = enabled(UNUSUAL, agentsLink);
        killAtPoint(["disable", "skilled"], setup.env, () => enabled(UNUSUAL, agentsLink), point);
        ok(runCli(args, { env: setup.env }));
        assertUserContent(setup, UNUSUAL);
        assertRestored(setup);
        if (finisher === "uninstall") assert.equal(existsSync(setup.env.T3_BRIDGE_HOME!), false);
      });
    }
  }
}

// A block followed by other text (here, the block of a second plugin and a line the user added at the end): the
// cut moves the rest of the file forward and the block to the end in one write, then truncates.
const tail = makePlugin(tempDir("t3b-plugins-"), "tail");

/** `enabled`, plus the plugin `tail` (activation always) enabled after `skilled`, and a line the user appended. */
function twoBlocks(agentsLink: boolean): Setup {
  const setup = enabled(UNUSUAL, agentsLink);
  ok(runCli(["enable", tail], { env: setup.env }));
  const rules = setup.names[0]!;
  writeFileSync(rules, Buffer.concat([readFileSync(rules), Buffer.from("a line the user appended\n")]));
  return setup;
}

/** CLAUDE.md after an uninterrupted `disable skilled` in a world from twoBlocks. */
function afterCleanDisable(agentsLink: boolean): Buffer {
  const setup = twoBlocks(agentsLink);
  ok(runCli(["disable", "skilled"], { env: setup.env }));
  return readFileSync(setup.names[0]!);
}

const movePoints: [string, Point][] = [
  ["right after it opened the file to cut the block", openOfRules],
  ["right after it moved the block to the end of the file", afterOpen("writeSync")],
  ["right after it truncated the file (the cut)", afterOpen("ftruncateSync")],
];

for (const agentsLink of [false, true]) {
  const variant = agentsLink ? " (the two configured names are hard links to one file)" : " (with a hard link under another name)";
  const expected = afterCleanDisable(agentsLink);
  assert.equal(expected.toString("latin1").includes("t3-bridge:skilled"), false);
  for (const [when, point] of movePoints) {
    test(`a block followed by other text: disable killed ${when}${variant}; a retried disable gives the uninterrupted result, uninstall the user's bytes`, () => {
      const setup = twoBlocks(agentsLink);
      killAtPoint(["disable", "skilled"], setup.env, () => twoBlocks(agentsLink), point);
      const retried = runCli(["disable", "skilled"], { env: setup.env });
      if (retried.status !== 0) assert.match(retried.stderr, /is not enabled/);
      const inode = statSync(setup.names[0]!).ino;
      for (const name of setup.names) {
        assert.deepEqual(readFileSync(name), expected, `${name}: as after an uninterrupted disable`);
        assert.equal(statSync(name).ino, inode, `${name} is still the same file`);
      }
      ok(runCli(["uninstall"], { env: setup.env }));
      assertUserContent(setup, Buffer.concat([UNUSUAL, Buffer.from("\na line the user appended\n")]));
    });
  }
}

test("a second interruption: the recovery itself is killed right after it opened the file to cut the block; the next command still restores the user's bytes", () => {
  const setup = enabled(UNUSUAL, true);
  killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  // The recovery cuts the block in place: kill it right after it opened the file for that.
  killAtCall(["uninstall"], setup.env, "openSync", "CLAUDE.md");
  ok(runCli(["uninstall"], { env: setup.env }));
  assertUserContent(setup, UNUSUAL);
  assertRestored(setup);
});

test("enable killed right after it opened the instruction file to add its block: a retried enable adds one block, and disable restores the bytes", () => {
  const setup = enabled(UNUSUAL, true);
  ok(runCli(["disable", "skilled"], { env: setup.env }));
  killAtCall(["enable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  ok(runCli(["enable", "skilled"], { env: setup.env }));
  const text = readFileSync(setup.names[0]!);
  assert.equal(text.toString("latin1").split("BEGIN t3-bridge:skilled").length - 1, 1, "one block");
  assert.deepEqual(text.subarray(0, UNUSUAL.length), UNUSUAL);
  ok(runCli(["disable", "skilled"], { env: setup.env }));
  assertUserContent(setup, UNUSUAL);
  assertRestored(setup);
});

test("an instruction file the user rewrote after the interruption is left as the user wrote it", () => {
  const setup = enabled(PERSONAL);
  killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  writeFileSync(setup.names[0]!, "rewritten by the user\n");
  ok(runCli(["uninstall"], { env: setup.env }));
  assert.equal(readFileSync(setup.names[0]!, "utf8"), "rewritten by the user\n");
});

test("a block the user changed after the interruption is kept and named", () => {
  const setup = enabled(PERSONAL);
  killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  const changed = readFileSync(setup.names[0]!, "utf8").replace("and follow it.", "and follow it closely.");
  writeFileSync(setup.names[0]!, changed);
  const result = ok(runCli(["uninstall"], { env: setup.env }));
  assert.match(result.stderr, /kept .*CLAUDE\.md: the skilled block in it was changed after t3-bridge added it/);
  assert.equal(readFileSync(setup.names[0]!, "utf8"), changed);
});
