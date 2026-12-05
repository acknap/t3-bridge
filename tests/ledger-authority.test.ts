import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, runCli, snapshotObject, tempDir, type CliResult } from "./helpers/cli.ts";
import { makePlugin } from "./helpers/plugins.ts";

// Repair round 12, part 2 (decision 4; the class "uninstall decides what t3-bridge owns from something other than its
// own records"). The rule:
// - the installation record recognises an installation; the ledger alone determines what t3-bridge added; a flag in
//   config.json describes activation only and never grants or removes the authority to delete anything;
// - before a command that changes anything acts, it validates the ledger structures it will use, every member of every
//   collection included; if the evidence of ownership cannot be used, it names the file and the field, keeps
//   everything, and refuses before any change; a well-formed empty collection authorises no deletion;
// - uninstall processes the recorded work of every plugin, then always sweeps the recorded created files and folders
//   (also when no plugin is left), keeps the records a blocked retry needs, and removes the installation record last.

const plugins = tempDir("t3b-plugins-");
const ALPHA = makePlugin(plugins, "alpha");
const BETA = makePlugin(plugins, "beta");
const RULES = "# my rules\nline two\n";

interface World {
  home: string;
  bridge: string;
  env: Record<string, string>;
  /** HOME before install. */
  before: Record<string, string>;
}

function ok(result: CliResult, where = ""): CliResult {
  assert.equal(result.status, 0, `${where}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

function noCrash(result: CliResult, where: string): CliResult {
  assert.doesNotMatch(result.stderr, /Cannot read properties|is not a function|must be of type|^\s+at .+:\d+:\d+\)?$/m, `${where}: no crash\n${result.stderr}`);
  if (result.status !== 0) assert.match(result.stderr, /^t3-bridge \S+: ./m, `${where}: a failure says why`);
  return result;
}

/** A HOME with ~/.claude/CLAUDE.md; installed; `alpha` (and `more`) enabled with activation always. */
function world(...more: string[]): World {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "CLAUDE.md"), RULES);
  const bridge = join(tempDir("t3b-state-"), "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridge });
  const before = snapshotObject(home);
  ok(runCli(["install"], { env }), "install");
  for (const dir of [ALPHA, ...more]) ok(runCli(["enable", dir], { env }), `enable ${dir}`);
  return { home, bridge, env, before };
}

const cli = (w: World, ...args: string[]) => runCli(args, { env: w.env });
const ledgerPath = (w: World) => join(w.bridge, "ledger.json");
const configPath = (w: World) => join(w.bridge, "config.json");
const readLedger = (w: World) => JSON.parse(readFileSync(ledgerPath(w), "utf8"));
const writeLedger = (w: World, ledger: unknown) => writeFileSync(ledgerPath(w), JSON.stringify(ledger, null, 2));
const state = (w: World) => ({ home: snapshotObject(w.home), bridge: snapshotObject(w.bridge) });

function assertUninstalled(w: World, where: string) {
  assert.deepEqual(snapshotObject(w.home), w.before, `${where}: HOME is exactly as before install`);
  assert.equal(existsSync(w.bridge), false, `${where}: the bridge home is removed`);
}

// Finding A: a config.json entry that is null (or a list in place of the plugins).
const configs: [string, (w: World) => unknown][] = [
  ['plugins.alpha is null (the reported case)', () => ({ plugins: { alpha: null } })],
  ["plugins is a list holding null", () => ({ plugins: [null] })],
  ["an unrelated null entry beside valid ones", (w) => {
    const config = JSON.parse(readFileSync(configPath(w), "utf8"));
    config.plugins.gamma = null;
    return config;
  }],
  ["plugins.alpha is a string", () => ({ plugins: { alpha: "enabled" } })],
  ["plugins.alpha.enabled is not a boolean", (w) => {
    const config = JSON.parse(readFileSync(configPath(w), "utf8"));
    config.plugins.alpha.enabled = "yes";
    return config;
  }],
];

for (const [name, make] of configs) {
  test(`finding A, config.json where ${name}: uninstall removes exactly what the ledger records`, () => {
    const w = world(BETA);
    writeFileSync(configPath(w), JSON.stringify(make(w)));
    const result = noCrash(ok(cli(w, "uninstall"), "uninstall"), "uninstall");
    assert.match(result.stdout + result.stderr, /config\.json/, "the unusable configuration is named");
    assertUninstalled(w, "after uninstall");
  });

  test(`finding A, config.json where ${name}: disable, list, enable and call do not crash; a refusal names config.json and changes nothing`, () => {
    const w = world(BETA);
    writeFileSync(configPath(w), JSON.stringify(make(w)));
    const before = state(w);
    for (const args of [["disable", "alpha"], ["disable", "beta"], ["list"], ["enable", ALPHA], ["enable", "alpha"], ["call", "x"]]) {
      const result = noCrash(cli(w, ...args), args.join(" "));
      assert.equal(result.status, 1, `${args.join(" ")}: refused\n${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /config\.json: "plugins/, `${args.join(" ")}: names the file and the field`);
      assert.deepEqual(state(w), before, `${args.join(" ")}: nothing changed`);
    }
  });
}

// Finding B: records left in createdFiles and createdDirs after the last plugin was disabled.
/**
 * `alpha` enabled and then disabled while the user had put something into the folders and the file t3-bridge created,
 * so their records stay; the user then takes it out again: .codex, .codex/AGENTS.md, .agents and .agents/skills are
 * empty and recorded only in createdFiles and createdDirs.
 */
function leftover(): World {
  const w = world();
  mkdirSync(join(w.home, ".agents", "skills", "users-skill"));
  writeFileSync(join(w.home, ".codex", "notes.md"), "the user's notes\n");
  writeFileSync(join(w.home, ".codex", "AGENTS.md"), Buffer.concat([readFileSync(join(w.home, ".codex", "AGENTS.md")), Buffer.from("x")]));
  ok(cli(w, "disable", "alpha"), "disable alpha");
  rmdirSync(join(w.home, ".agents", "skills", "users-skill"));
  unlinkSync(join(w.home, ".codex", "notes.md"));
  writeFileSync(join(w.home, ".codex", "AGENTS.md"), "");
  const ledger = readLedger(w);
  assert.deepEqual(ledger.entries, []);
  assert.deepEqual(ledger.createdFiles, [join(w.home, ".codex", "AGENTS.md")]);
  assert.deepEqual([...ledger.createdDirs].sort(), [join(w.home, ".agents"), join(w.home, ".agents", "skills"), join(w.home, ".codex")].sort());
  return w;
}

const configStates: [string, (w: World) => void][] = [
  ["as written", () => {}],
  ["missing", (w) => unlinkSync(configPath(w))],
  ["empty", (w) => writeFileSync(configPath(w), "")],
  ["malformed", (w) => writeFileSync(configPath(w), '{"plugins": ')],
  ["with a null entry", (w) => writeFileSync(configPath(w), '{"plugins": {"alpha": null}}')],
];

for (const [name, mutate] of configStates) {
  test(`finding B, config.json ${name}: with no plugin left, uninstall still removes the created files and folders the ledger records`, () => {
    const w = leftover();
    mutate(w);
    ok(cli(w, "uninstall"), "uninstall");
    assertUninstalled(w, "after uninstall");
  });
}

test("finding B: a recorded created folder that holds the user's files at uninstall is kept and named; the empty ones go", () => {
  const w = leftover();
  writeFileSync(join(w.home, ".codex", "notes.md"), "the user's notes\n");
  const result = ok(cli(w, "uninstall"));
  assert.match(result.stderr, /kept .*\.codex: .*t3-bridge did not add/);
  assert.equal(existsSync(w.bridge), false);
  assert.equal(readFileSync(join(w.home, ".codex", "notes.md"), "utf8"), "the user's notes\n");
  assert.equal(existsSync(join(w.home, ".codex", "AGENTS.md")), false, "the empty created file goes");
  assert.equal(existsSync(join(w.home, ".agents")), false, "the empty created folders go");
});

test("finding B: a recorded created folder uninstall cannot open keeps its record; uninstall fails, and a retry removes it", () => {
  const w = leftover();
  chmodSync(join(w.home, ".agents"), 0o000);
  let first: CliResult;
  try {
    first = noCrash(cli(w, "uninstall"), "uninstall while blocked");
  } finally {
    chmodSync(join(w.home, ".agents"), 0o755);
  }
  assert.equal(first.status, 1, first.stdout + first.stderr);
  assert.match(first.stderr, /\.agents.*EACCES/);
  assert.ok(readLedger(w).createdDirs.includes(join(w.home, ".agents")), "the record stays for the retry");
  ok(cli(w, "uninstall"), "retry");
  assertUninstalled(w, "after the retry");
});

// The arbiter's variants: unusable ownership evidence in ledger.json.
const fields = ["entries", "createdFiles", "createdDirs"];
const wholeValues: [string, unknown][] = [
  ["absent", undefined],
  ["null", null],
  ["a string", "entries"],
  ["an object", {}],
];
const members: [string, unknown][] = [
  ["null", null],
  ["[]", []],
  ['""', ""],
  ["a relative path", "relative/path"],
  ["a number", 7],
];

/** Every command that changes anything, and what each must do with unusable evidence: refuse and change nothing. */
const mutating: string[][] = [["uninstall"], ["disable", "alpha"], ["enable", BETA]];

function assertRefused(w: World, field: RegExp, where: string) {
  const before = state(w);
  for (const args of mutating) {
    const result = noCrash(cli(w, ...args), `${where}: ${args.join(" ")}`);
    assert.equal(result.status, 1, `${where}: ${args.join(" ")} refuses\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /ledger\.json/, `${where}: ${args.join(" ")} names ledger.json`);
    assert.match(result.stderr, field, `${where}: ${args.join(" ")} names the field`);
    assert.match(result.stderr, /changed nothing/, `${where}: ${args.join(" ")} says it changed nothing`);
    assert.deepEqual(state(w), before, `${where}: ${args.join(" ")} changed nothing`);
  }
  const list = noCrash(cli(w, "list"), `${where}: list`);
  assert.equal(list.status, 1);
  assert.match(list.stderr, field);
}

for (const field of fields) {
  for (const [name, value] of wholeValues) {
    test(`arbiter's variant: ledger ${field} ${name}, with a valid installation record: every command that changes anything refuses, naming the file and field, and changes nothing`, () => {
      const w = world();
      const ledger = readLedger(w);
      if (value === undefined) delete ledger[field];
      else ledger[field] = value;
      writeLedger(w, ledger);
      assertRefused(w, new RegExp(`"${field}"`), `${field} ${name}`);
    });
  }
  for (const [name, value] of members) {
    test(`arbiter's variant: ${name} prepended to ledger ${field}: every command that changes anything refuses before any change, naming the member`, () => {
      const w = world();
      const ledger = readLedger(w);
      ledger[field].unshift(value);
      writeLedger(w, ledger);
      assertRefused(w, new RegExp(`"${field}\\[0\\]`), `${field} with ${name}`);
    });
  }
}

const malformedEntries: [string, (entry: Record<string, unknown>) => void, RegExp][] = [
  ["a skill entry without files", (entry) => delete entry.files, /"entries\[\d+\]\.files"/],
  ["a skill entry whose files hold null", (entry) => ((entry.files as unknown[]).unshift(null)), /"entries\[\d+\]\.files\[0\]"/],
  ["a skill entry whose path is relative", (entry) => (entry.path = "skills/alpha-skill"), /"entries\[\d+\]\.path"/],
  ["an entry of an unknown kind", (entry) => (entry.kind = "other"), /"entries\[\d+\]\.kind"/],
  ["an entry without a plugin", (entry) => delete entry.plugin, /"entries\[\d+\]\.plugin"/],
];

for (const [name, mutate, field] of malformedEntries) {
  test(`unusable ledger member: ${name}: every command that changes anything refuses, naming it, and changes nothing`, () => {
    const w = world();
    const ledger = readLedger(w);
    mutate(ledger.entries.find((entry: { kind: string }) => entry.kind === "skill"));
    writeLedger(w, ledger);
    assertRefused(w, field, name);
  });
}

test("unusable ledger member: a block entry whose text is not the plugin's block: every command that changes anything refuses", () => {
  const w = world();
  const ledger = readLedger(w);
  ledger.entries.find((entry: { kind: string }) => entry.kind === "block").text = "something else\n";
  writeLedger(w, ledger);
  assertRefused(w, /"entries\[\d+\]\.text"/, "block text");
});

test("unusable ledger member: cleanup and pending of the wrong shape: every command that changes anything refuses", () => {
  for (const [field, value, pattern] of [
    ["cleanup", [null], /"cleanup\[0\]"/],
    ["cleanup", "x", /"cleanup"/],
    ["pending", { action: "rename", plugin: "alpha" }, /"pending/],
  ] as [string, unknown, RegExp][]) {
    const w = world();
    const ledger = readLedger(w);
    ledger[field] = value;
    writeLedger(w, ledger);
    assertRefused(w, pattern, field);
  }
});

test("a well-formed empty collection authorises no deletion: with every record gone, uninstall removes nothing outside the bridge home", () => {
  const w = world();
  const enabled = snapshotObject(w.home);
  const ledger = readLedger(w);
  ledger.entries = [];
  ledger.createdFiles = [];
  ledger.createdDirs = [];
  writeLedger(w, ledger);
  ok(cli(w, "uninstall"));
  assert.deepEqual(snapshotObject(w.home), enabled, "what the ledger no longer records is not removed");
  assert.equal(existsSync(w.bridge), false);
});

test("config.json grants no deletion authority: a plugin config.json calls enabled, with no records, has nothing removed", () => {
  const w = world();
  const ledger = readLedger(w);
  ledger.entries = ledger.entries.filter((entry: { kind: string }) => entry.kind !== "block");
  writeLedger(w, ledger);
  const blockBefore = readFileSync(join(w.home, ".claude", "CLAUDE.md"));
  ok(cli(w, "disable", "alpha"));
  assert.deepEqual(readFileSync(join(w.home, ".claude", "CLAUDE.md")), blockBefore, "the unrecorded block is not removed");
});

test("config.json removes no deletion authority: records of a plugin config.json calls disabled are removed by disable, enable and uninstall", () => {
  for (const finish of [["disable", "alpha"], ["enable", ALPHA], ["uninstall"]]) {
    const w = world();
    const config = JSON.parse(readFileSync(configPath(w), "utf8"));
    config.plugins.alpha.enabled = false;
    writeFileSync(configPath(w), JSON.stringify(config));
    const result = ok(cli(w, ...finish), finish.join(" "));
    if (finish[0] === "disable") {
      assert.match(result.stdout, /Finished the cleanup of alpha/);
      assert.deepEqual(snapshotObject(w.home), w.before, `${finish.join(" ")}: the recorded additions are removed`);
    } else if (finish[0] === "enable") {
      assert.match(result.stdout, /finished the cleanup of what "alpha" added before/);
      assert.equal(readFileSync(join(w.home, ".claude", "CLAUDE.md"), "latin1").split("BEGIN t3-bridge:alpha").length, 2, "one block");
      ok(cli(w, "uninstall"));
      assertUninstalled(w, "after uninstall");
    } else assertUninstalled(w, "after uninstall");
  }
});
