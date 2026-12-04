import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnv, fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";

/** A temporary HOME with pre-existing agent folders and instruction files. */
function fakeHome(): string {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude", "skills", "existing"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "# my rules\n");
  writeFileSync(join(home, ".claude", "skills", "existing", "SKILL.md"), "---\nname: existing\n---\n");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "AGENTS.md"), "agent rules");
  return home;
}

test("install creates only T3_BRIDGE_HOME; list shows nothing enabled; uninstall restores everything", () => {
  const home = fakeHome();
  const bridgeHome = join(tempDir("t3b-state-"), "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  const before = snapshotObject(home);

  const install = runCli(["install"], { env });
  assert.equal(install.status, 0, install.stderr);
  assert.deepEqual(readdirSync(bridgeHome).sort(), ["config.json", "ledger.json"]);
  assert.deepEqual(JSON.parse(readFileSync(join(bridgeHome, "config.json"), "utf8")), { plugins: {} });
  const ledger = JSON.parse(readFileSync(join(bridgeHome, "ledger.json"), "utf8"));
  assert.deepEqual(ledger.entries, []);
  assert.deepEqual(snapshotObject(home), before, "nothing under HOME changed");

  const list = runCli(["list"], { env });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^No plugins enabled\.$/m);

  const uninstall = runCli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.equal(existsSync(bridgeHome), false, "T3_BRIDGE_HOME removed");
  assert.deepEqual(snapshotObject(home), before, "nothing under HOME changed");
});

test("the default T3_BRIDGE_HOME is ~/.t3-bridge and is the only path added under HOME", () => {
  const home = fakeHome();
  const env = cleanEnv({ HOME: home });
  const before = snapshotObject(home);

  assert.equal(runCli(["install"], { env }).status, 0);
  const after = snapshotObject(home);
  const added = Object.keys(after).filter((path) => !(path in before));
  assert.deepEqual(added.sort(), [".t3-bridge", ".t3-bridge/config.json", ".t3-bridge/ledger.json"]);
  for (const [path, value] of Object.entries(before)) assert.equal(after[path], value, path);

  assert.equal(runCli(["uninstall"], { env }).status, 0);
  assert.deepEqual(snapshotObject(home), before);
});

test("install twice keeps the existing configuration", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  assert.equal(runCli(["install"], { env }).status, 0);
  const configPath = join(home, ".t3-bridge", "config.json");
  writeFileSync(configPath, JSON.stringify({ plugins: {}, marker: 1 }));
  const again = runCli(["install"], { env });
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already installed/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { plugins: {}, marker: 1 });
});

test("list and uninstall before install fail with a clear message", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  for (const command of ["list", "uninstall"]) {
    const result = runCli([command], { env });
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /not installed.*t3-bridge install/, command);
  }
  assert.deepEqual(readdirSync(home), []);
});

test("uninstall keeps files in T3_BRIDGE_HOME that t3-bridge did not add", () => {
  const home = tempDir("t3b-home-");
  const env = cleanEnv({ HOME: home });
  assert.equal(runCli(["install"], { env }).status, 0);
  writeFileSync(join(home, ".t3-bridge", "targets.json"), "{}");
  const result = runCli(["uninstall"], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(join(home, ".t3-bridge")), ["targets.json"]);
  assert.match(result.stdout + result.stderr, /targets\.json/);
});

test("uninstall removes exactly the folders install created for T3_BRIDGE_HOME, parents included, and none that existed before", () => {
  const home = fakeHome();
  for (const [name, prepare] of [
    ["missing parent", (t: string) => join(t, "new", "bridge")],
    ["existing empty folder", (t: string) => (mkdirSync(join(t, "existing")), join(t, "existing"))],
  ] as const) {
    const t = tempDir("t3b-state-");
    const bridgeHome = prepare(t);
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);

    const install = runCli(["install"], { env });
    assert.equal(install.status, 0, install.stderr);
    assert.ok(existsSync(join(bridgeHome, "config.json")), name);
    const uninstall = runCli(["uninstall"], { env });
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.deepEqual(snapshotObject(t), before, `${name}: the listing after uninstall equals the one before install`);
    if (name === "existing empty folder") {
      assert.doesNotMatch(uninstall.stdout, /removed/, "does not claim to have removed the folder");
      assert.match(uninstall.stdout, /kept the empty folder .*existed before install/);
    }
  }
});

test("install refuses a T3_BRIDGE_HOME that already holds t3-bridge state it did not create, and changes nothing", () => {
  const home = tempDir("t3b-home-");
  for (const name of ["ledger.json", "lock", "ledger.json.123.tmp", "config.json.45.tmp"]) {
    const t = tempDir("t3b-state-");
    const bridgeHome = join(t, "bridge");
    mkdirSync(bridgeHome);
    writeFileSync(join(bridgeHome, name), '{"records":["before install"]}');
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);

    const install = runCli(["install"], { env });
    assert.equal(install.status, 1, `${name}: ${install.stdout}${install.stderr}`);
    assert.match(install.stderr, new RegExp(`${name.replace(/[.]/g, "\\.")}.*(existed|already).*before`), name);
    assert.deepEqual(snapshotObject(t), before, `${name}: the folder and its file are unchanged`);
    const uninstall = runCli(["uninstall"], { env });
    assert.equal(uninstall.status, 1, name);
    assert.match(uninstall.stderr, /not installed/, name);
    assert.deepEqual(snapshotObject(t), before, `${name}: uninstall changes nothing either`);
  }

  const fresh = join(tempDir("t3b-state-"), "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: fresh });
  assert.equal(runCli(["install"], { env }).status, 0);
  assert.equal(runCli(["uninstall"], { env }).status, 0);
  assert.equal(existsSync(fresh), false, "a newly created bridge home is still removed");
});

// Ownership of the bridge home (repair round 4, finding 1): install and uninstall recognise an installation
// only from the installation record install writes, and change no object they cannot prove they created.

const RESERVED: Record<string, string> = {
  "config.json": '{"plugins":{},"ownerNote":"keep"}',
  "ledger.json": '{"entries":[],"createdDirs":[],"createdFiles":[],"homeDirs":[]}',
  lock: "12345\n",
  "config.json.45.tmp": '{"plugins":{}}',
  "ledger.json.123.tmp": '{"entries":[]}',
};

/** Every non-empty subset of `items`. */
function subsets<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let mask = 1; mask < 1 << items.length; mask++) out.push(items.filter((_, i) => mask & (1 << i)));
  return out;
}

test("the reported case: a folder holding only a user's config.json is not an installation; install, uninstall, enable and list change nothing", () => {
  const home = tempDir("t3b-home-");
  const t = tempDir("t3b-state-");
  const bridgeHome = join(t, "bridge");
  mkdirSync(bridgeHome);
  writeFileSync(join(bridgeHome, "config.json"), '{"plugins":{},"ownerNote":"keep"}');
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  const before = snapshotObject(t);

  const install = runCli(["install"], { env });
  assert.equal(install.status, 1, `install: ${install.stdout}${install.stderr}`);
  assert.match(install.stderr, /config\.json/);
  assert.doesNotMatch(install.stdout, /already installed/);
  assert.deepEqual(snapshotObject(t), before, "install changed nothing");
  for (const args of [["uninstall"], ["list"], ["enable", join(fixtures, "plugins", "skilled")], ["disable", "skilled"]]) {
    const result = runCli(args, { env });
    assert.equal(result.status, 1, `${args[0]}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /not installed/, args[0]);
    assert.deepEqual(snapshotObject(t), before, `${args[0]} changed nothing`);
  }
  assert.deepEqual(snapshotObject(home), {}, "nothing was written under HOME");
});

test("each name of t3-bridge's state, alone and in every combination, as files or empty folders: nothing is removed or replaced", () => {
  const home = tempDir("t3b-home-");
  const names = Object.keys(RESERVED);
  const cases: { label: string; prepare: (dir: string) => string[] }[] = [
    ...subsets(names).map((set) => ({
      label: `files ${set.join("+")}`,
      prepare: (dir: string) => (set.forEach((name) => writeFileSync(join(dir, name), RESERVED[name]!)), set),
    })),
    ...names.map((name) => ({ label: `empty folder ${name}`, prepare: (dir: string) => (mkdirSync(join(dir, name)), [name]) })),
    {
      label: "every name plus unrelated entries",
      prepare: (dir: string) => {
        for (const name of names) writeFileSync(join(dir, name), RESERVED[name]!);
        writeFileSync(join(dir, "targets.json"), "{}");
        mkdirSync(join(dir, "empty"));
        return names;
      },
    },
  ];
  for (const { label, prepare } of cases) {
    const t = tempDir("t3b-state-");
    const bridgeHome = join(t, "bridge");
    mkdirSync(bridgeHome);
    const present = prepare(bridgeHome);
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);

    const direct = runCli(["uninstall"], { env });
    assert.equal(direct.status, 1, `${label}: uninstall before install: ${direct.stdout}${direct.stderr}`);
    assert.match(direct.stderr, /not installed/, label);
    assert.deepEqual(snapshotObject(t), before, `${label}: uninstall before install changed nothing`);

    const install = runCli(["install"], { env });
    assert.equal(install.status, 1, `${label}: install: ${install.stdout}${install.stderr}`);
    for (const name of present) assert.ok(install.stderr.includes(name), `${label}: install names ${name}`);
    assert.deepEqual(snapshotObject(t), before, `${label}: install changed nothing`);

    const uninstall = runCli(["uninstall"], { env });
    assert.equal(uninstall.status, 1, `${label}: uninstall: ${uninstall.stdout}${uninstall.stderr}`);
    assert.deepEqual(snapshotObject(t), before, `${label}: uninstall after the refused install changed nothing`);
  }
});

test("unrelated entries and empty folders that predate install are kept, with the folder, and uninstall names them", () => {
  const home = tempDir("t3b-home-");
  const t = tempDir("t3b-state-");
  const bridgeHome = join(t, "bridge");
  mkdirSync(join(bridgeHome, "empty"), { recursive: true });
  mkdirSync(join(bridgeHome, "notes"));
  writeFileSync(join(bridgeHome, "notes", "a.txt"), "mine\n");
  writeFileSync(join(bridgeHome, "targets.json"), "{}");
  writeFileSync(join(bridgeHome, "config.json.bak"), "{}");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  const before = snapshotObject(t);

  const install = runCli(["install"], { env });
  assert.equal(install.status, 0, install.stderr);
  const uninstall = runCli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.deepEqual(snapshotObject(t), before, "only what install added is gone");
  for (const name of ["config.json.bak", "empty", "notes", "targets.json"]) assert.ok(uninstall.stdout.includes(name), name);
  assert.doesNotMatch(uninstall.stdout, /removed .*bridge\.?$/m);
});

test("objects that appear in the bridge home after install, with t3-bridge's names or others, are never removed", () => {
  const home = tempDir("t3b-home-");
  const t = tempDir("t3b-state-");
  const bridgeHome = join(t, "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  assert.equal(runCli(["install"], { env }).status, 0);
  writeFileSync(join(bridgeHome, "config.json.77.tmp"), "user data 1\n");
  writeFileSync(join(bridgeHome, "ledger.json.88.tmp"), "user data 2\n");
  writeFileSync(join(bridgeHome, "notes.txt"), "user data 3\n");
  mkdirSync(join(bridgeHome, "extra"));

  const uninstall = runCli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.deepEqual(readdirSync(bridgeHome).sort(), ["config.json.77.tmp", "extra", "ledger.json.88.tmp", "notes.txt"]);
  assert.equal(readFileSync(join(bridgeHome, "config.json.77.tmp"), "utf8"), "user data 1\n");
  assert.equal(readFileSync(join(bridgeHome, "ledger.json.88.tmp"), "utf8"), "user data 2\n");
  for (const name of ["config.json.77.tmp", "extra", "ledger.json.88.tmp", "notes.txt"]) assert.ok(uninstall.stdout.includes(name), name);
});

test("a lock that t3-bridge did not write (other content, or a folder) is never removed, and commands say so", () => {
  const home = tempDir("t3b-home-");
  for (const [label, make] of [
    ["file with other content", (path: string) => writeFileSync(path, "my lock, not a process id\n")],
    ["folder", (path: string) => mkdirSync(path)],
  ] as const) {
    const t = tempDir("t3b-state-");
    const bridgeHome = join(t, "bridge");
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    assert.equal(runCli(["install"], { env }).status, 0);
    make(join(bridgeHome, "lock"));
    const before = snapshotObject(t);
    for (const args of [["uninstall"], ["enable", join(fixtures, "plugins", "skilled"), "--activation", "manual"]]) {
      const result = runCli(args, { env });
      assert.equal(result.status, 1, `${label}, ${args[0]}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /lock/, `${label}, ${args[0]}`);
      assert.deepEqual(snapshotObject(t), before, `${label}, ${args[0]}: nothing changed`);
    }
  }
});

test("a genuine installation: repeated install changes nothing; uninstall removes exactly what install and enable added", () => {
  const home = tempDir("t3b-home-");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "# rules\n");
  const t = tempDir("t3b-state-");
  mkdirSync(join(t, "kept"));
  const bridgeHome = join(t, "kept", "new", "bridge");
  const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  const before = snapshotObject(t);
  const homeBefore = snapshotObject(home);

  const first = runCli(["install"], { env });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Installed/);
  const installed = snapshotObject(t);
  for (let i = 0; i < 2; i++) {
    const again = runCli(["install"], { env });
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already installed/);
    assert.deepEqual(snapshotObject(t), installed, "a repeated install changes nothing");
  }
  const enable = runCli(["enable", join(fixtures, "plugins", "skilled")], { env });
  assert.equal(enable.status, 0, enable.stderr);
  const uninstall = runCli(["uninstall"], { env });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.match(uninstall.stdout, /removed/);
  assert.deepEqual(snapshotObject(t), before, "the bridge home and the parent install created are gone; kept/ stays");
  assert.deepEqual(snapshotObject(home), homeBefore, "HOME restored");
});

test("uninstall without install changes nothing: no folder, an empty folder, a folder with unrelated files", () => {
  const home = tempDir("t3b-home-");
  for (const [label, prepare] of [
    ["no folder", (_: string) => {}],
    ["empty folder", (dir: string) => mkdirSync(dir)],
    ["unrelated files", (dir: string) => (mkdirSync(dir), writeFileSync(join(dir, "targets.json"), "{}"))],
  ] as const) {
    const t = tempDir("t3b-state-");
    const bridgeHome = join(t, "bridge");
    prepare(bridgeHome);
    const env = cleanEnv({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
    const before = snapshotObject(t);
    const result = runCli(["uninstall"], { env });
    assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /not installed/, label);
    assert.deepEqual(snapshotObject(t), before, label);
  }
});
