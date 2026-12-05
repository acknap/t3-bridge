import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, repoRoot, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { makePlugin } from "./helpers/plugins.ts";
import { CHANGING_FS, changingCalls, killAt } from "./helpers/sweep.ts";

// Repair round 9, findings 1 and 3 (decisions 4 and 7): an interrupted operation is recoverable. For install,
// enable, disable and uninstall, and for the recovery a following command makes, the process is killed
// (SIGKILL) right after each call that changes the file system, one kill point per run, over every such call
// the command makes. After each kill: the same command is retried, then uninstall runs, then install and
// enable; user content must be byte-identical through every name (hard links included, which must still be
// one file), t3-bridge's state consistent, and HOME and the bridge home's folder exactly as expected.

function ok(result: { status: number | null; stdout: string; stderr: string }, where = "") {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

const skilled = join(fixtures, "plugins", "skilled");
const cmds = join(fixtures, "plugins", "cmds");
/** The user's instruction file: bytes that are not UTF-8, and no newline at the end. */
const USER = Buffer.concat([Buffer.from("personal rules\n"), Buffer.from([0xff, 0xfe, 0x00]), Buffer.from("no newline at the end")]);

type Variant = "created" | "linked";
interface World {
  home: string;
  /** The folder that holds the bridge home (and nothing else before install). */
  state: string;
  env: Record<string, string>;
  /** Every name of the user's instruction file: the configured ones, and a hard link under another name. */
  names: string[];
}

/**
 * A HOME with ~/.claude/CLAUDE.md (USER), a hard link to it at ~/notes/rules.md, and a skill of the user's
 * own. With `created`, ~/.codex does not exist (enable creates it and AGENTS.md); with `linked`,
 * ~/.codex/AGENTS.md is a hard link to CLAUDE.md. The bridge home is <state>/parent/bridge, whose parent is
 * missing, or (`bridgeExists`) <state>/bridge, an existing empty folder.
 */
function world(variant: Variant, bridgeExists = false): World {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude", "skills", "mine"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "mine", "SKILL.md"), "---\nname: mine\ndescription: Mine.\n---\n");
  const rules = join(home, ".claude", "CLAUDE.md");
  writeFileSync(rules, USER);
  mkdirSync(join(home, "notes"));
  linkSync(rules, join(home, "notes", "rules.md"));
  const names = [rules, join(home, "notes", "rules.md")];
  if (variant === "linked") {
    mkdirSync(join(home, ".codex"));
    linkSync(rules, join(home, ".codex", "AGENTS.md"));
    names.push(join(home, ".codex", "AGENTS.md"));
  }
  const state = tempDir("t3b-state-");
  const bridge = bridgeExists ? join(state, "bridge") : join(state, "parent", "bridge");
  if (bridgeExists) mkdirSync(bridge);
  return { home, state, env: cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge }), names };
}

function installed(variant: Variant, ...plugins: string[]): World {
  const w = world(variant);
  ok(runCli(["install"], { env: w.env }));
  for (const plugin of plugins) ok(runCli(["enable", plugin], { env: w.env }));
  return w;
}

/** HOME before install, and HOME with `skilled` enabled (activation always), per variant. */
const reference = new Map<Variant, { before: Record<string, string>; enabled: Record<string, string> }>();
for (const variant of ["created", "linked"] as const) {
  const w = world(variant);
  const before = snapshotObject(w.home);
  ok(runCli(["install"], { env: w.env }));
  ok(runCli(["enable", skilled], { env: w.env }));
  reference.set(variant, { before, enabled: snapshotObject(w.home) });
}

/** The user's bytes through every name of the instruction file, which is still one file. */
function assertUserFile(w: World, where: string) {
  const inode = statSync(w.names[0]!).ino;
  for (const name of w.names) {
    assert.deepEqual(readFileSync(name), USER, `${where}: ${name} holds the user's bytes`);
    assert.equal(statSync(name).ino, inode, `${where}: ${name} is still the same file`);
  }
}

/** HOME is as before install. */
function assertHomeRestored(w: World, variant: Variant, where: string) {
  assertUserFile(w, where);
  assert.deepEqual(snapshotObject(w.home), reference.get(variant)!.before, `${where}: HOME is as before`);
}

/** HOME is as after a clean enable of `skilled`, block included, through every name. */
function assertHomeEnabled(w: World, variant: Variant, where: string) {
  assert.deepEqual(snapshotObject(w.home), reference.get(variant)!.enabled, `${where}: HOME is as after a clean enable`);
  const inode = statSync(w.names[0]!).ino;
  for (const name of w.names) {
    const content = readFileSync(name);
    assert.deepEqual(content.subarray(0, USER.length), USER, `${where}: ${name} starts with the user's bytes`);
    assert.equal(content.toString("latin1").split("BEGIN t3-bridge:skilled").length, 2, `${where}: ${name} holds one block`);
    assert.equal(statSync(name).ino, inode, `${where}: ${name} is still the same file`);
  }
}

/** Nothing of t3-bridge is left in the bridge home's folder (it held nothing, or only an empty bridge home, before). */
function assertBridgeGone(w: World, where: string, bridgeExists = false) {
  const expected = bridgeExists ? { bridge: "dir" } : {};
  assert.deepEqual(snapshotObject(w.state), expected, `${where}: nothing of t3-bridge is left next to its folder`);
}

/** Uninstall, then install and enable again: everything t3-bridge added is gone, and it works again. */
function assertUninstallInstallEnable(w: World, variant: Variant, where: string) {
  ok(runCli(["uninstall"], { env: w.env }), `${where}: uninstall`);
  assertHomeRestored(w, variant, `${where}, after uninstall`);
  assertBridgeGone(w, `${where}, after uninstall`);
  assert.match(ok(runCli(["install"], { env: w.env }), `${where}: install`).stdout, /^Installed t3-bridge in /, where);
  ok(runCli(["enable", skilled], { env: w.env }), `${where}: enable`);
  assertHomeEnabled(w, variant, `${where}, after install and enable`);
}

/**
 * Kills `args` after each call that changes the file system, in a fresh world from `prepare` each time, and
 * runs `check` after each kill. Returns the number of kill points.
 */
function sweep(t: TestContext, label: string, prepare: () => World, args: string[], check: (w: World, where: string) => void): number {
  const probe = prepare();
  const { calls, points, result } = changingCalls(args, probe.env);
  ok(result, `${label}: uninterrupted run`);
  assert.ok(points.length > 0, `${label}: kill points`);
  for (const [index, nth] of points.entries()) {
    const w = prepare();
    const where = `${label}, killed after call ${index + 1} of ${points.length} ${JSON.stringify(calls[index])}`;
    killAt(args, w.env, nth, where);
    check(w, where);
  }
  t.diagnostic(`${label}: ${points.length} kill points`);
  return points.length;
}

/** A retried command exits 0, or fails only because what it was asked has already happened. */
function retried(w: World, args: string[], where: string, alreadyDone: RegExp) {
  const result = runCli(args, { env: w.env });
  if (result.status !== 0) assert.match(result.stderr, alreadyDone, `${where}: retry ${args.join(" ")}: ${result.stdout}${result.stderr}`);
}

const enabledList = (w: World) => ok(runCli(["list"], { env: w.env })).stdout;

for (const variant of ["created", "linked"] as const) {
  const name = variant === "created" ? "a created AGENTS.md" : "AGENTS.md a hard link to CLAUDE.md";

  test(`sweep: enable (${name})`, (t) => {
    sweep(t, `enable, ${variant}`, () => installed(variant), ["enable", skilled], (w, where) => {
      retried(w, ["enable", skilled], where, /is already enabled/);
      assert.match(enabledList(w), /^skilled\t/m, where);
      assertHomeEnabled(w, variant, `${where}, after the retry`);
      assertUninstallInstallEnable(w, variant, where);
    });
  });

  test(`sweep: disable (${name})`, (t) => {
    sweep(t, `disable, ${variant}`, () => installed(variant, skilled, cmds), ["disable", "skilled"], (w, where) => {
      retried(w, ["disable", "skilled"], where, /is not enabled/);
      const listing = enabledList(w);
      assert.doesNotMatch(listing, /^skilled\t/m, where);
      assert.match(listing, /^cmds\t/m, `${where}: the other plugin stays enabled`);
      ok(runCli(["call", "cmds.text"], { env: w.env }), `${where}: the other plugin's command works`);
      assertHomeRestored(w, variant, `${where}, after the retry`);
      assertUninstallInstallEnable(w, variant, where);
    });
  });

  test(`sweep: uninstall (${name})`, (t) => {
    sweep(t, `uninstall, ${variant}`, () => installed(variant, skilled, cmds), ["uninstall"], (w, where) => {
      retried(w, ["uninstall"], where, /is not installed/);
      assertHomeRestored(w, variant, `${where}, after the retry`);
      assertBridgeGone(w, `${where}, after the retry`);
      assert.match(ok(runCli(["install"], { env: w.env }), where).stdout, /^Installed t3-bridge in /, where);
      assert.match(enabledList(w), /^No plugins enabled\.$/m, where);
      ok(runCli(["enable", skilled], { env: w.env }), where);
      assertHomeEnabled(w, variant, `${where}, after install and enable`);
      ok(runCli(["uninstall"], { env: w.env }), where);
      assertHomeRestored(w, variant, `${where}, after the last uninstall`);
      assertBridgeGone(w, `${where}, after the last uninstall`);
    });
  });
}

for (const bridgeExists of [false, true]) {
  const name = bridgeExists ? "into an existing empty folder" : "creating the folder and its missing parent";
  test(`sweep: install (${name})`, (t) => {
    sweep(t, `install, ${bridgeExists ? "existing folder" : "missing folder"}`, () => world("created", bridgeExists), ["install"], (w, where) => {
      const retry = ok(runCli(["install"], { env: w.env }), `${where}: retry`);
      assert.match(retry.stdout, /^(Installed t3-bridge|Finished the interrupted install|t3-bridge is already installed)/, where);
      assert.match(enabledList(w), /^No plugins enabled\.$/m, where);
      ok(runCli(["uninstall"], { env: w.env }), `${where}: uninstall`);
      assertHomeRestored(w, "created", `${where}, after uninstall`);
      assertBridgeGone(w, `${where}, after uninstall`, bridgeExists);
      assert.match(ok(runCli(["install"], { env: w.env }), where).stdout, /^Installed t3-bridge in /, where);
      ok(runCli(["enable", skilled], { env: w.env }), where);
      assertHomeEnabled(w, "created", `${where}, after install and enable`);
    });
  });
}

/**
 * The recovery itself, killed after each of its calls: the world is left by `first` killed at the first call
 * that `at` selects; then `second` (which recovers first) is swept.
 */
const recoveries: { label: string; variant: Variant; plugins: string[]; first: string[]; at: (call: [string, string]) => boolean; second: string[] }[] = [
  {
    label: "disable killed right after it opened CLAUDE.md to cut its block; a retried disable",
    variant: "linked",
    plugins: [skilled, cmds],
    first: ["disable", "skilled"],
    at: ([fn, path]) => fn === "openSync" && path.endsWith("CLAUDE.md"),
    second: ["disable", "skilled"],
  },
  {
    label: "disable killed right after it opened CLAUDE.md to cut its block; uninstall",
    variant: "created",
    plugins: [skilled, cmds],
    first: ["disable", "skilled"],
    at: ([fn, path]) => fn === "openSync" && path.endsWith("CLAUDE.md"),
    second: ["uninstall"],
  },
  {
    label: "enable killed right after it opened CLAUDE.md to add its block; a retried enable",
    variant: "created",
    plugins: [],
    first: ["enable", skilled],
    at: ([fn, path]) => fn === "openSync" && path.endsWith("CLAUDE.md"),
    second: ["enable", skilled],
  },
  {
    label: "enable killed right after it created its first copied file; uninstall",
    variant: "linked",
    plugins: [],
    first: ["enable", skilled],
    at: ([fn, path]) => fn === "openSync" && path.endsWith("SKILL.md"),
    second: ["uninstall"],
  },
  {
    label: "uninstall killed right after it deleted config.json; a retried uninstall",
    variant: "created",
    plugins: [skilled, cmds],
    first: ["uninstall"],
    at: ([fn, path]) => fn === "unlinkSync" && path.endsWith("/config.json"),
    second: ["uninstall"],
  },
];

for (const recovery of recoveries) {
  test(`sweep of the recovery: ${recovery.label}`, (t) => {
    const probe = installed(recovery.variant, ...recovery.plugins);
    const { calls, points } = changingCalls(recovery.first, probe.env);
    const index = calls.findIndex(recovery.at);
    assert.ok(index >= 0, JSON.stringify(calls));
    const prepare = () => {
      const w = installed(recovery.variant, ...recovery.plugins);
      killAt(recovery.first, w.env, points[index]!, `first interruption ${JSON.stringify(calls[index])}`);
      return w;
    };
    const variant = recovery.variant;
    sweep(t, recovery.label, prepare, recovery.second, (w, where) => {
      const command = recovery.second[0];
      if (command === "uninstall") {
        retried(w, ["uninstall"], where, /is not installed/);
        assertHomeRestored(w, variant, `${where}, after the retry`);
        assertBridgeGone(w, `${where}, after the retry`);
        assert.match(ok(runCli(["install"], { env: w.env }), where).stdout, /^Installed t3-bridge in /, where);
        ok(runCli(["enable", skilled], { env: w.env }), where);
        assertHomeEnabled(w, variant, `${where}, after install and enable`);
      } else if (command === "disable") {
        retried(w, ["disable", "skilled"], where, /is not enabled/);
        assertHomeRestored(w, variant, `${where}, after the retry`);
        assertUninstallInstallEnable(w, variant, where);
      } else {
        retried(w, ["enable", skilled], where, /is already enabled/);
        assertHomeEnabled(w, variant, `${where}, after the retry`);
        assertUninstallInstallEnable(w, variant, where);
      }
    });
  });
}

// Repair round 12 (plan change): kill points of the marker-based edit path for a block that is followed by other text.
// `tail` (activation always) is enabled after `skilled`, so skilled's block is followed by tail's block: the cut moves
// the rest of the file forward and skilled's block to the end in one write, then truncates. The sweeps kill after
// every call that changes the file system, including the open, the move and the truncation of each instruction file.
const tail = makePlugin(tempDir("t3b-plugins-"), "tail");

/** HOME after an uninterrupted `disable skilled` with skilled and tail enabled, per variant. */
const tailOnly = new Map<Variant, Record<string, string>>();
for (const variant of ["created", "linked"] as const) {
  const w = installed(variant, skilled, tail);
  ok(runCli(["disable", "skilled"], { env: w.env }));
  tailOnly.set(variant, snapshotObject(w.home));
}

/** HOME is as after an uninterrupted `disable skilled` (tail's block only), through every name of the user's file. */
function assertHomeTailOnly(w: World, variant: Variant, where: string) {
  assert.deepEqual(snapshotObject(w.home), tailOnly.get(variant), `${where}: HOME is as after an uninterrupted disable`);
  const inode = statSync(w.names[0]!).ino;
  for (const name of w.names) {
    const content = readFileSync(name);
    assert.deepEqual(content.subarray(0, USER.length), USER, `${where}: ${name} starts with the user's bytes`);
    assert.equal(statSync(name).ino, inode, `${where}: ${name} is still the same file`);
  }
}

/** After the checks of a two-block sweep: uninstall restores HOME and removes the bridge home. */
function assertUninstalls(w: World, variant: Variant, where: string) {
  ok(runCli(["uninstall"], { env: w.env }), `${where}: uninstall`);
  assertHomeRestored(w, variant, `${where}, after uninstall`);
  assertBridgeGone(w, `${where}, after uninstall`);
}

for (const variant of ["created", "linked"] as const) {
  const name = variant === "created" ? "a created AGENTS.md" : "AGENTS.md a hard link to CLAUDE.md";
  test(`sweep: disable of a block followed by another block (${name})`, (t) => {
    sweep(t, `disable before another block, ${variant}`, () => installed(variant, skilled, tail), ["disable", "skilled"], (w, where) => {
      retried(w, ["disable", "skilled"], where, /is not enabled/);
      const listing = enabledList(w);
      assert.doesNotMatch(listing, /^skilled\t/m, where);
      assert.match(listing, /^tail\t/m, `${where}: the other plugin stays enabled`);
      assertHomeTailOnly(w, variant, `${where}, after the retry`);
      assertUninstalls(w, variant, where);
    });
  });
}

test("sweep: uninstall with a block followed by another block (AGENTS.md a hard link to CLAUDE.md)", (t) => {
  sweep(t, "uninstall with two blocks, linked", () => installed("linked", skilled, tail), ["uninstall"], (w, where) => {
    retried(w, ["uninstall"], where, /is not installed/);
    assertHomeRestored(w, "linked", `${where}, after the retry`);
    assertBridgeGone(w, `${where}, after the retry`);
    assert.match(ok(runCli(["install"], { env: w.env }), where).stdout, /^Installed t3-bridge in /, where);
    ok(runCli(["enable", skilled], { env: w.env }), where);
    assertHomeEnabled(w, "linked", `${where}, after install and enable`);
  });
});

test("sweep of the recovery: disable killed right after it moved its block to the end of CLAUDE.md; a retried disable", (t) => {
  const probe = installed("linked", skilled, tail);
  const { calls, points } = changingCalls(["disable", "skilled"], probe.env);
  const open = calls.findIndex(([fn, path]) => fn === "openSync" && path.endsWith("CLAUDE.md"));
  const moved = calls.findIndex(([fn], index) => index > open && fn === "writeSync");
  assert.ok(open >= 0 && moved > open, JSON.stringify(calls));
  const prepare = () => {
    const w = installed("linked", skilled, tail);
    killAt(["disable", "skilled"], w.env, points[moved]!, `first interruption ${JSON.stringify(calls[moved])}`);
    return w;
  };
  sweep(t, "disable killed right after it moved its block; a retried disable", prepare, ["disable", "skilled"], (w, where) => {
    retried(w, ["disable", "skilled"], where, /is not enabled/);
    assertHomeTailOnly(w, "linked", `${where}, after the retry`);
    assertUninstalls(w, "linked", where);
  });
});

test("the sweep covers every node:fs function that changes the file system and that src/ imports", () => {
  const readOnly = new Set(["accessSync", "closeSync", "constants", "existsSync", "lstatSync", "readdirSync", "readFileSync", "readlinkSync", "realpathSync", "statSync"]);
  const changing = new Set(CHANGING_FS);
  const dir = join(repoRoot, "src");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
    const source = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(source, /import \* as \w+ from "node:fs"|from "fs"|require\(/, `${file}: node:fs is imported by name only`);
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:fs(\/promises)?"/g)) {
      const names = match[1]!
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "" && !part.startsWith("type "));
      for (const imported of names) {
        if (match[2] !== undefined) {
          assert.equal(imported, "readFile", `${file}: from node:fs/promises only readFile, which changes nothing`);
          continue;
        }
        assert.ok(readOnly.has(imported) || changing.has(imported), `${file}: ${imported} is either read-only or swept`);
      }
    }
  }
});
