import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, runCli, snapshotObject, tempDir, type CliResult } from "./helpers/cli.ts";
import { makePlugin } from "./helpers/plugins.ts";

// Repair round 12, plan change (owner, option c): instruction-file blocks are added and removed by marker-based,
// idempotent edits recomputed from the current file on every attempt; t3-bridge never stores or rewrites the user's
// text. Removing a block: read the current file, find the plugin's block by its markers; if it is byte-identical to the
// recorded block text, cut exactly those bytes (and the separator t3-bridge added) in place; if it was changed, keep it
// and name it; if it is gone, the work is done. Every retry recomputes, so a retry after a blocked attempt, an
// interruption or a user edit keeps the user's current text and removes every t3-bridge block.

const plugins = tempDir("t3b-plugins-");
const PLUGIN = { alpha: makePlugin(plugins, "alpha"), beta: makePlugin(plugins, "beta"), gamma: makePlugin(plugins, "gamma") };
type Id = keyof typeof PLUGIN;

/** The user's instruction file, with and without a final newline (the second also holds bytes that are not UTF-8). */
const CONTENTS: [string, Buffer][] = [
  ["ending with a newline", Buffer.from("# my rules\nline two\nline three\n")],
  ["without a final newline, not UTF-8", Buffer.concat([Buffer.from("# my rules\nline two\n"), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from("no newline at the end")])],
];

interface World {
  home: string;
  rules: string;
  env: Record<string, string>;
  before: Record<string, string>;
}

function ok(result: CliResult, where = ""): CliResult {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

function failed(result: CliResult, where = ""): CliResult {
  assert.equal(result.status, 1, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /^\s+at .+:\d+:\d+\)?$/m, `${where}: no stack trace`);
  return result;
}

/** A HOME with ~/.claude/CLAUDE.md holding `content`; t3-bridge installed; `ids` enabled in that order. */
function world(content: Buffer, ...ids: Id[]): World {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  const rules = join(home, ".claude", "CLAUDE.md");
  writeFileSync(rules, content);
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: join(tempDir("t3b-state-"), "bridge") });
  const before = snapshotObject(home);
  ok(runCli(["install"], { env }), "install");
  for (const id of ids) ok(runCli(["enable", PLUGIN[id]], { env }), `enable ${id}`);
  return { home, rules, env, before };
}

const cli = (w: World, ...args: string[]) => runCli(args, { env: w.env });
const read = (w: World) => readFileSync(w.rules);
/** The plugins whose block markers the bytes hold, in file order. */
const blocksIn = (bytes: Buffer) => [...bytes.toString("latin1").matchAll(/<!-- (BEGIN|END) t3-bridge:([a-z0-9-]+) -->/g)].map((m) => `${m[1]} ${m[2]}`);
const marked = (ids: Id[]) => ids.flatMap((id) => [`BEGIN ${id}`, `END ${id}`]);
const removeArgs = (command: "disable" | "uninstall", id: Id) => (command === "disable" ? ["disable", id] : ["uninstall"]);

/** HOME is as before install and the bridge home is gone (after uninstall), or HOME is as before (after the last disable). */
function assertClean(w: World, where: string) {
  assert.deepEqual(snapshotObject(w.home), w.before, `${where}: HOME is exactly as before install`);
}

for (const [name, content] of CONTENTS) {
  // Finding 1: two `always` plugins with blocks in one read-only CLAUDE.md.
  test(`finding 1 (${name}): uninstall blocked by a read-only CLAUDE.md with two blocks; once writable, uninstall removes both`, () => {
    const w = world(content, "alpha", "beta");
    chmodSync(w.rules, 0o444);
    failed(cli(w, "uninstall"), "uninstall while read-only");
    assert.deepEqual(blocksIn(read(w)), marked(["alpha", "beta"]), "both blocks are still there");
    chmodSync(w.rules, 0o644);
    ok(cli(w, "uninstall"), "uninstall once writable");
    assert.deepEqual(read(w), content, "the user's bytes, no block left");
    assertClean(w, "after uninstall");
    assert.equal(existsSync(w.env.T3_BRIDGE_HOME!), false);
  });

  for (const order of [["alpha", "beta"], ["beta", "alpha"]] as Id[][]) {
    test(`finding 1 (${name}): disable alpha and disable beta blocked by a read-only CLAUDE.md; retried as ${order.join(", ")} once writable, both blocks go`, () => {
      const w = world(content, "alpha", "beta");
      chmodSync(w.rules, 0o444);
      failed(cli(w, "disable", "alpha"), "disable alpha while read-only");
      failed(cli(w, "disable", "beta"), "disable beta while read-only");
      chmodSync(w.rules, 0o644);
      for (const id of order) assert.match(ok(cli(w, "disable", id), `retry ${id}`).stdout, new RegExp(`Finished the cleanup of ${id}`));
      assert.deepEqual(read(w), content);
      assertClean(w, "after both retries");
      assert.doesNotMatch(ok(cli(w, "list")).stdout, /Cleanup pending/);
      ok(cli(w, "uninstall"));
      assertClean(w, "after uninstall");
    });
  }

  for (const command of ["disable", "uninstall"] as const) {
    // Finding 2: the user appends a line while the removal is blocked.
    test(`finding 2 (${name}): ${command} blocked; the user appends a line; the retry removes the block and keeps the line; enable works again`, () => {
      const w = world(content, "alpha");
      chmodSync(w.rules, 0o444);
      failed(cli(w, ...removeArgs(command, "alpha")), `${command} while read-only`);
      chmodSync(w.rules, 0o644);
      writeFileSync(w.rules, Buffer.concat([read(w), Buffer.from("a line the user added\n")]));
      ok(cli(w, ...removeArgs(command, "alpha")), `${command} retried`);
      // The separator t3-bridge added before its block is cut too, except a newline that keeps the user's last line
      // and the added line apart (t3-bridge never joins two lines).
      const joint = content.at(-1) === 0x0a ? "" : "\n";
      const expected = Buffer.concat([content, Buffer.from(`${joint}a line the user added\n`)]);
      assert.deepEqual(read(w), expected);
      if (command === "uninstall") {
        assert.equal(existsSync(w.env.T3_BRIDGE_HOME!), false);
        ok(runCli(["install"], { env: w.env }));
      }
      const enabled = ok(cli(w, "enable", PLUGIN.alpha), "enable again");
      assert.doesNotMatch(enabled.stderr, /already contains/);
      assert.deepEqual(blocksIn(read(w)), marked(["alpha"]));
      ok(cli(w, "disable", "alpha"));
      assert.deepEqual(read(w), expected);
    });

    // Finding 3: the user deletes a line of their own while the removal is blocked.
    test(`finding 3 (${name}): ${command} blocked; the user deletes a line of their own; the retry keeps the deletion and removes the block`, () => {
      const w = world(content, "alpha");
      chmodSync(w.rules, 0o444);
      failed(cli(w, ...removeArgs(command, "alpha")), `${command} while read-only`);
      chmodSync(w.rules, 0o644);
      const line = Buffer.from("line two\n");
      const current = read(w);
      const at = current.indexOf(line);
      writeFileSync(w.rules, Buffer.concat([current.subarray(0, at), current.subarray(at + line.length)]));
      ok(cli(w, ...removeArgs(command, "alpha")), `${command} retried`);
      const at0 = content.indexOf(line);
      assert.deepEqual(read(w), Buffer.concat([content.subarray(0, at0), content.subarray(at0 + line.length)]), "the deleted line stays deleted");
      assert.deepEqual(Object.keys(snapshotObject(w.home)), Object.keys(w.before), "nothing else of t3-bridge is left");
    });
  }
}

/** Every order of the given ids. */
function orders<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

for (const [name, content] of CONTENTS) {
  for (const ids of [["alpha", "beta"], ["alpha", "beta", "gamma"]] as Id[][]) {
    for (const order of orders(ids)) {
      test(`${ids.length} plugins (${name}): disable in the order ${order.join(", ")} leaves exactly the other blocks after each step, and the user's bytes at the end`, () => {
        const w = world(content, ...ids);
        const left = [...ids];
        for (const id of order) {
          ok(cli(w, "disable", id), `disable ${id}`);
          left.splice(left.indexOf(id), 1);
          const now = read(w);
          assert.deepEqual(now.subarray(0, content.length), content, `after disable ${id}: the user's bytes come first`);
          assert.deepEqual(blocksIn(now), marked(left), `after disable ${id}: the blocks of ${left.join(", ") || "no plugin"}`);
        }
        assert.deepEqual(read(w), content);
        assertClean(w, "after the last disable");
      });
    }
    test(`${ids.length} plugins (${name}): uninstall removes every block and leaves the user's bytes`, () => {
      const w = world(content, ...ids);
      ok(cli(w, "uninstall"));
      assert.deepEqual(read(w), content);
      assertClean(w, "after uninstall");
    });
  }
}

/** Inserts `text` into the file right before `before` (a marker line), or at the start when `before` is "". */
function insert(w: World, text: string, before: string) {
  const current = read(w);
  const at = before === "" ? 0 : current.indexOf(before);
  assert.ok(at >= 0, before);
  writeFileSync(w.rules, Buffer.concat([current.subarray(0, at), Buffer.from(text), current.subarray(at)]));
}

const removals: [string, string[][]][] = [
  ["disable alpha, then beta", [["disable", "alpha"], ["disable", "beta"]]],
  ["disable beta, then alpha", [["disable", "beta"], ["disable", "alpha"]]],
  ["uninstall", [["uninstall"]]],
];

for (const [name, content] of CONTENTS) {
  const newline = content.at(-1) === 0x0a;
  for (const [how, steps] of removals) {
    test(`user edits before the blocks (${name}): ${how} keeps the user's added line`, () => {
      const w = world(content, "alpha", "beta");
      insert(w, "a line at the top\n", "");
      for (const step of steps) ok(cli(w, ...step), step.join(" "));
      assert.deepEqual(read(w), Buffer.concat([Buffer.from("a line at the top\n"), content]));
    });

    test(`user edits between the blocks (${name}): ${how} keeps the user's line and removes both blocks`, () => {
      const w = world(content, "alpha", "beta");
      insert(w, "a line between the blocks\n", "\n<!-- BEGIN t3-bridge:beta -->");
      for (const step of steps) ok(cli(w, ...step), step.join(" "));
      assert.deepEqual(read(w), Buffer.concat([content, Buffer.from(`${newline ? "" : "\n"}a line between the blocks\n`)]));
    });

    test(`user edits inside a block (${name}): ${how} keeps the changed block, names it, and removes the other`, () => {
      const w = world(content, "alpha", "beta");
      const current = read(w);
      const edited = Buffer.from(current.toString("latin1").replace("load the skill `alpha-skill`", "load the skill `alpha-skill` (edited)"), "latin1");
      assert.notDeepEqual(edited, current);
      writeFileSync(w.rules, edited);
      let output = "";
      for (const step of steps) output += ok(cli(w, ...step), step.join(" ")).stderr;
      assert.match(output, /kept .*CLAUDE\.md: the alpha block in it was changed after t3-bridge added it/);
      const kept = edited.subarray(0, edited.indexOf("\n<!-- BEGIN t3-bridge:beta -->"));
      assert.deepEqual(read(w), kept, "the user's bytes and the changed alpha block; the beta block is gone");
      if (how !== "uninstall") {
        const refused = failed(cli(w, "enable", PLUGIN.alpha), "enable alpha again");
        assert.match(refused.stderr, /already contains a t3-bridge block for "alpha"/);
      }
    });

    test(`user types next to a block (${name}): ${how} never joins two of the user's lines`, () => {
      const w = world(content, "alpha", "beta");
      insert(w, "typed right above the beta block\n", "<!-- BEGIN t3-bridge:beta -->");
      const current = read(w);
      const end = Buffer.from("<!-- END t3-bridge:beta -->\n");
      const at = current.indexOf(end) + end.length;
      writeFileSync(w.rules, Buffer.concat([current.subarray(0, at), Buffer.from("typed right below it\n"), current.subarray(at)]));
      for (const step of steps) ok(cli(w, ...step), step.join(" "));
      const result = read(w);
      assert.deepEqual(blocksIn(result), []);
      assert.deepEqual(result.subarray(0, content.length), content);
      const lines = result.toString("latin1").split("\n");
      assert.ok(lines.includes("typed right above the beta block"), JSON.stringify(lines));
      assert.ok(lines.includes("typed right below it"), JSON.stringify(lines));
    });
  }
}

test("a block t3-bridge added is found by its markers wherever the user moved it, and removed byte for byte", () => {
  const [, content] = CONTENTS[0]!;
  const w = world(content, "alpha");
  const current = read(w);
  const begin = current.indexOf("<!-- BEGIN t3-bridge:alpha -->");
  const block = current.subarray(begin);
  writeFileSync(w.rules, Buffer.concat([block, Buffer.from("\n"), current.subarray(0, begin)]));
  ok(cli(w, "disable", "alpha"));
  assert.deepEqual(read(w), Buffer.concat([Buffer.from("\n"), content, Buffer.from("\n")]));
});

test("a block the user removed is not searched for again: disable and a later enable work", () => {
  const [, content] = CONTENTS[0]!;
  const w = world(content, "alpha");
  writeFileSync(w.rules, content);
  ok(cli(w, "disable", "alpha"));
  assert.deepEqual(read(w), content);
  ok(cli(w, "enable", PLUGIN.alpha));
  ok(cli(w, "uninstall"));
  assert.deepEqual(read(w), content);
  assertClean(w, "after uninstall");
});
