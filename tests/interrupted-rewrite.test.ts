import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { killAtCall } from "./helpers/sweep.ts";

// Finding 1 of repair round 9 (decision 7). Every rewrite of a shared instruction file is recoverable before
// its first destructive write: t3-bridge first records, in its own ledger, the bytes the file holds and the
// bytes it is about to write, then writes the file in place (so every hard link keeps sharing it), then clears
// the record. A command that finds such a record finishes the write, so the bytes outside t3-bridge's block are
// kept, also through a second interruption.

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
  test(`the reported case: disable killed right after it truncated the instruction file; ${finisher} restores the user's bytes`, () => {
    const setup = enabled(PERSONAL);
    // The first open for writing of CLAUDE.md is the one that truncates it.
    killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
    ok(runCli(args, { env: setup.env }));
    assertUserContent(setup, PERSONAL);
    assertRestored(setup);
  });
}

const points: [string, string, string, number][] = [
  ["right after it truncated it", "openSync", "CLAUDE.md", 1],
  ["after it wrote the new content, before it cleared its record", "writeFileSync", "CLAUDE.md", 1],
  ["after it recorded the edit, before it changed the file", "renameSync", "ledger.json", 2],
];

for (const agentsLink of [false, true]) {
  const variant = agentsLink ? " (the two configured names are hard links to one file)" : " (with a hard link under another name)";
  for (const [when, fn, match, nth] of points) {
    for (const [finisher, args] of finishers) {
      test(`disable killed ${when}${variant}; ${finisher} keeps every byte outside the block`, () => {
        const setup = enabled(UNUSUAL, agentsLink);
        killAtCall(["disable", "skilled"], setup.env, fn, match, nth);
        ok(runCli(args, { env: setup.env }));
        assertUserContent(setup, UNUSUAL);
        assertRestored(setup);
        if (finisher === "uninstall") assert.equal(existsSync(setup.env.T3_BRIDGE_HOME!), false);
      });
    }
  }
}

test("a second interruption: the recovery itself is killed while it rewrites the file; the next command still restores the user's bytes", () => {
  const setup = enabled(UNUSUAL, true);
  killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  // The recovery rewrites the file in place: kill it right after it truncated it again.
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

test("an instruction file the user changed after the interruption is left as it is and named", () => {
  const setup = enabled(PERSONAL);
  killAtCall(["disable", "skilled"], setup.env, "openSync", "CLAUDE.md");
  writeFileSync(setup.names[0]!, "rewritten by the user\n");
  const result = ok(runCli(["uninstall"], { env: setup.env }));
  assert.match(result.stderr, /CLAUDE\.md/);
  assert.equal(readFileSync(setup.names[0]!, "utf8"), "rewritten by the user\n");
});
