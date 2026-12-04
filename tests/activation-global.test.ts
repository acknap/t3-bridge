import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { cliPath, fixtures, repoRoot, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv, makePlugin } from "./helpers/plugins.ts";

const skilled = join(fixtures, "plugins", "skilled");
const read = (path: string) => readFileSync(path, "utf8");
const count = (text: string, part: string) => text.split(part).length - 1;
const BEGIN = "<!-- BEGIN t3-bridge:skilled -->";
const END = "<!-- END t3-bridge:skilled -->";

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

test("always: skills in every skill folder, one block per instruction file; disable restores every byte", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const before = snapshotObject(home);

  ok(runCli(["enable", skilled], { env }));
  for (const folder of [".agents/skills", ".claude/skills"]) {
    for (const file of ["skilled-entry/SKILL.md", "skilled-entry/references/details.md", "skilled-extra/SKILL.md"]) {
      assert.equal(read(join(home, folder, file)), read(join(skilled, "skills", file)), `${folder}/${file}`);
    }
  }
  const claudeMd = read(join(home, ".claude", "CLAUDE.md"));
  assert.ok(claudeMd.startsWith("# my rules\n"), "existing content kept at the start");
  assert.equal(count(claudeMd, BEGIN), 1);
  assert.equal(count(claudeMd, END), 1);
  assert.match(claudeMd, /load .*skill `skilled-entry`/i);
  const agentsMd = read(join(home, ".codex", "AGENTS.md"));
  assert.equal(count(agentsMd, BEGIN), 1, "missing instruction file created with one block");
  assert.ok(agentsMd.startsWith(BEGIN));

  const list = ok(runCli(["list"], { env }));
  assert.match(list.stdout, /^skilled\t0\.1\.0\tactivation: always\tglobal\t/m);

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(existsSync(join(home, ".codex")), false, "the created file and folder are gone");
  assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
});

test("always on an instruction file without a final newline restores it byte for byte", () => {
  const home = fakeHome("no newline at end");
  const env = installedEnv(home);
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled], { env }));
  assert.ok(read(join(home, ".claude", "CLAUDE.md")).startsWith("no newline at end\n"));
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("auto: skills only, no instruction file is touched", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const before = snapshotObject(home);

  ok(runCli(["enable", skilled, "--activation", "auto"], { env }));
  assert.ok(existsSync(join(home, ".agents/skills/skilled-entry/SKILL.md")));
  assert.ok(existsSync(join(home, ".claude/skills/skilled-extra/SKILL.md")));
  assert.equal(read(join(home, ".claude", "CLAUDE.md")), "# my rules\n");
  assert.equal(existsSync(join(home, ".codex")), false);
  assert.match(ok(runCli(["list"], { env })).stdout, /^skilled\t.*activation: auto/m);

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("manual: nothing is added", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled, "--activation", "manual"], { env }));
  assert.deepEqual(snapshotObject(home), before);
  assert.match(ok(runCli(["list"], { env })).stdout, /^skilled\t.*activation: manual/m);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("a skill name that already exists in a target folder fails and changes nothing", () => {
  const home = fakeHome();
  mkdirSync(join(home, ".claude", "skills", "skilled-extra"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "skilled-extra", "SKILL.md"), "the user's own skill\n");
  const env = installedEnv(home);
  const before = snapshotObject(home);
  const stateBefore = snapshotObject(env.T3_BRIDGE_HOME!);

  const result = runCli(["enable", skilled], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skill "skilled-extra" already exists in .*\.claude\/skills \(not added by t3-bridge\)/);
  assert.deepEqual(snapshotObject(home), before);
  assert.deepEqual(snapshotObject(env.T3_BRIDGE_HOME!), stateBefore);
  assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
});

test("ten plugins enable at once, list shows all ten, disabling all restores every byte", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const parent = tempDir("t3b-plugins-");
  const ids = Array.from({ length: 10 }, (_, i) => `fixture-${String(i + 1).padStart(2, "0")}`);
  for (const id of ids) makePlugin(parent, id);
  const before = snapshotObject(home);

  for (const id of ids) ok(runCli(["enable", join(parent, id)], { env }));
  const list = ok(runCli(["list"], { env }));
  for (const id of ids) assert.match(list.stdout, new RegExp(`^${id}\\t1\\.0\\.0\\tactivation: always\\tglobal\\t`, "m"));
  const claudeMd = read(join(home, ".claude", "CLAUDE.md"));
  for (const id of ids) {
    assert.equal(count(claudeMd, `<!-- BEGIN t3-bridge:${id} -->`), 1);
    assert.ok(existsSync(join(home, ".agents/skills", `${id}-skill`, "SKILL.md")));
  }

  // Disable in an order different from the enable order.
  for (const id of [...ids.filter((_, i) => i % 2 === 1), ...ids.filter((_, i) => i % 2 === 0).reverse()]) {
    ok(runCli(["disable", id], { env }));
  }
  assert.deepEqual(snapshotObject(home), before);
});

test("enable by id after disable; errors for already enabled and not enabled", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", skilled, "--activation", "auto"], { env }));
  const again = runCli(["enable", skilled], { env });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /plugin "skilled" is already enabled/);
  ok(runCli(["disable", "skilled"], { env }));
  const notEnabled = runCli(["disable", "skilled"], { env });
  assert.equal(notEnabled.status, 1);
  assert.match(notEnabled.stderr, /plugin "skilled" is not enabled/);
  assert.match(ok(runCli(["list"], { env })).stdout, /^Disabled: skilled$/m);
  ok(runCli(["enable", "skilled"], { env }));
  assert.match(ok(runCli(["list"], { env })).stdout, /^skilled\t.*activation: auto/m, "the activation override is kept");
  assert.ok(existsSync(join(home, ".agents/skills/skilled-entry/SKILL.md")));
  const unknown = runCli(["enable", "no-such-plugin"], { env });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /no-such-plugin/);
});

test("an instruction file reached through two configured paths gets one block", () => {
  const home = fakeHome();
  mkdirSync(join(home, ".codex"));
  symlinkSync(join(home, ".claude", "CLAUDE.md"), join(home, ".codex", "AGENTS.md"));
  const env = installedEnv(home);
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled], { env }));
  assert.equal(count(read(join(home, ".claude", "CLAUDE.md")), BEGIN), 1);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("CODEX_HOME moves the second instruction file", () => {
  const home = fakeHome();
  const agentHome = tempDir("t3b-agent-home-");
  const env = installedEnv(home, { CODEX_HOME: agentHome });
  ok(runCli(["enable", skilled], { env }));
  assert.equal(count(read(join(agentHome, "AGENTS.md")), BEGIN), 1);
  assert.equal(existsSync(join(home, ".codex")), false);
  ok(runCli(["disable", "skilled"], { env }));
  assert.equal(existsSync(join(agentHome, "AGENTS.md")), false);
});

test("always with skills but no entrySkill is refused", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const parent = tempDir("t3b-plugins-");
  const dir = makePlugin(parent, "no-entry", { activation: "auto", entrySkill: undefined });
  const result = runCli(["enable", dir, "--activation", "always"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /activation "always" needs "entrySkill"/);
});

test("uninstall disables every plugin and restores HOME", () => {
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  ok(runCli(["enable", skilled], { env }));
  const parent = tempDir("t3b-plugins-");
  ok(runCli(["enable", makePlugin(parent, "other"), "--activation", "auto"], { env }));
  const result = ok(runCli(["uninstall"], { env }));
  assert.match(result.stdout, /Disabled skilled/);
  assert.match(result.stdout, /Disabled other/);
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(existsSync(env.T3_BRIDGE_HOME!), false);
});

test("an instruction file with bytes that are not UTF-8 is restored byte for byte", () => {
  const home = fakeHome();
  writeFileSync(join(home, ".claude", "CLAUDE.md"), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0xc3, 0x0a, 0x61]));
  const env = installedEnv(home);
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled], { env }));
  assert.equal(count(read(join(home, ".claude", "CLAUDE.md")), BEGIN), 1);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

test("a skill folder that is a symbolic link to another configured skill folder gets each skill once", () => {
  const home = fakeHome();
  mkdirSync(join(home, ".agents", "skills"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  symlinkSync(join(home, ".agents", "skills"), join(home, ".claude", "skills"));
  const env = installedEnv(home);
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled, "--activation", "auto"], { env }));
  assert.ok(existsSync(join(home, ".agents/skills/skilled-entry/SKILL.md")));
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
});

// One instruction edit per distinct file (repair round 4, finding 2): two configured names of one file
// (hard links) get one block, and disable restores the bytes and keeps the names linked.
test("an instruction file with two configured names (hard links) gets one block; disable restores it and keeps the link", () => {
  const home = fakeHome("rules");
  mkdirSync(join(home, ".codex"));
  linkSync(join(home, ".claude", "CLAUDE.md"), join(home, ".codex", "AGENTS.md"));
  const env = installedEnv(home);
  const before = snapshotObject(home);
  const inode = statSync(join(home, ".claude", "CLAUDE.md")).ino;

  ok(runCli(["enable", skilled], { env }));
  for (const name of [".claude/CLAUDE.md", ".codex/AGENTS.md"]) {
    const text = read(join(home, name));
    assert.equal(count(text, BEGIN), 1, `${name}: one block`);
    assert.equal(count(text, END), 1, `${name}: one end marker`);
    assert.equal(statSync(join(home, name)).ino, inode, `${name}: still the same file`);
  }
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(read(join(home, ".codex", "AGENTS.md")), "rules");
  assert.equal(statSync(join(home, ".codex", "AGENTS.md")).ino, inode, "the names are still one file");
  assert.equal(statSync(join(home, ".codex", "AGENTS.md")).nlink, 2);
});

test("distinct existing instruction files each get one block, also next to a hard-linked pair", () => {
  const home = fakeHome("rules");
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "AGENTS.md"), "other rules\n");
  mkdirSync(join(home, "extra"));
  linkSync(join(home, ".codex", "AGENTS.md"), join(home, "extra", "ALIAS.md"));
  const env = installedEnv(home);
  writeFileSync(
    join(env.T3_BRIDGE_HOME!, "targets.json"),
    JSON.stringify({ instructionFiles: ["~/.claude/CLAUDE.md", "~/.codex/AGENTS.md", "~/extra/ALIAS.md"] }),
  );
  const before = snapshotObject(home);
  ok(runCli(["enable", skilled], { env }));
  for (const name of [".claude/CLAUDE.md", ".codex/AGENTS.md", "extra/ALIAS.md"]) {
    assert.equal(count(read(join(home, name)), BEGIN), 1, `${name}: one block`);
  }
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(home), before);
  assert.equal(statSync(join(home, "extra", "ALIAS.md")).ino, statSync(join(home, ".codex", "AGENTS.md")).ino);
});

test("disable keeps a skill file the user changed, names it, and removes the unchanged copies", () => {
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  ok(runCli(["enable", skilled, "--activation", "auto"], { env }));
  const edited = join(home, ".agents/skills/skilled-entry/SKILL.md");
  appendFileSync(edited, "my own line\n");
  const editedBytes = readFileSync(edited);

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(edited), editedBytes, "the edited file survives byte for byte");
  assert.ok(result.stderr.includes(`kept ${edited}: it was changed after t3-bridge added it`), result.stderr);
  assert.equal(existsSync(join(home, ".agents/skills/skilled-entry/references")), false);
  assert.equal(existsSync(join(home, ".agents/skills/skilled-extra")), false);
  assert.equal(existsSync(join(home, ".claude/skills/skilled-entry")), false);
  assert.equal(existsSync(join(home, ".claude/skills/skilled-extra")), false);
  const after = snapshotObject(home);
  for (const key of Object.keys(after)) if (key.startsWith(".agents")) delete after[key];
  for (const key of Object.keys(before)) assert.equal(after[key], before[key], key);
});

function runCliAsync(args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env, cwd: repoRoot });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

test("ten enables running at the same time against one bridge home all keep their records; uninstall restores HOME", async () => {
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  const parent = tempDir("t3b-plugins-");
  const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
  for (const id of ids) makePlugin(parent, id);

  const results = await Promise.all(ids.map((id) => runCliAsync(["enable", join(parent, id)], env)));
  const list = ok(runCli(["list"], { env })).stdout;
  const claudeMd = read(join(home, ".claude", "CLAUDE.md"));
  results.forEach((result, i) => {
    const id = ids[i]!;
    assert.equal(result.status, 0, `${id}: ${result.stderr}`);
    assert.match(list, new RegExp(`^${id}\\t`, "m"), `${id} is listed`);
    assert.ok(existsSync(join(home, ".agents/skills", `${id}-skill`, "SKILL.md")));
    assert.equal(count(claudeMd, `<!-- BEGIN t3-bridge:${id} -->`), 1);
  });

  ok(runCli(["uninstall"], { env }));
  assert.deepEqual(snapshotObject(home), before, "every skill and block removed");
});

test("a lock left by a t3-bridge command that no longer runs does not block the next command", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const finished = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(finished.status, 0);
  const lock = join(env.T3_BRIDGE_HOME!, "lock");
  writeFileSync(lock, `${finished.pid}\n`);

  ok(runCli(["enable", skilled, "--activation", "auto"], { env }));
  assert.equal(existsSync(lock), false, "the lock is released after the command");
  ok(runCli(["disable", "skilled"], { env }));
});

test("project scope is gone (spec v8): enable --project is an unknown option and changes nothing", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = tempDir("t3b-project-");
  const before = { home: snapshotObject(home), project: snapshotObject(project), state: snapshotObject(env.T3_BRIDGE_HOME!) };
  for (const args of [["--project", project], [`--project=${project}`]]) {
    const result = runCli(["enable", skilled, ...args], { env });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /Unknown option '--project'/);
  }
  assert.deepEqual({ home: snapshotObject(home), project: snapshotObject(project), state: snapshotObject(env.T3_BRIDGE_HOME!) }, before);
  assert.doesNotMatch(ok(runCli(["--help"])).stdout, /--project/);
});

/** Names that an ordinary object resolves through its prototype; they must work like any other name. */
const PROTOTYPE_NAMES = ["__proto__", "constructor", "toString"];

test("skill files named __proto__, constructor and toString are fingerprinted and removed on disable", () => {
  const parent = tempDir("t3b-plugins-");
  const plugin = join(parent, "skilled");
  cpSync(skilled, plugin, { recursive: true });
  for (const name of PROTOTYPE_NAMES) {
    writeFileSync(join(plugin, "skills/skilled-entry", name), `top-level file ${name}\n`);
    writeFileSync(join(plugin, "skills/skilled-entry/references", name), `nested file ${name}\n`);
    mkdirSync(join(plugin, "skills/skilled-extra", name));
    writeFileSync(join(plugin, "skills/skilled-extra", name, "SKILL.md"), `in folder ${name}\n`);
  }
  for (const activation of ["auto", "always"]) {
    const home = fakeHome();
    const before = snapshotObject(home);
    const env = installedEnv(home);
    ok(runCli(["enable", plugin, "--activation", activation], { env }));
    for (const name of PROTOTYPE_NAMES) assert.ok(existsSync(join(home, ".agents/skills/skilled-entry", name)), name);
    const ledger = JSON.parse(read(join(env.T3_BRIDGE_HOME!, "ledger.json")));
    for (const entry of ledger.entries.filter((e: { kind: string }) => e.kind === "skill")) {
      for (const file of entry.files) assert.ok(Object.hasOwn(entry.sha256, file), `${activation}: ${file} has a recorded fingerprint`);
    }

    // Another plugin's enable and disable read and rewrite the ledger that holds these fingerprints.
    ok(runCli(["enable", makePlugin(tempDir("t3b-plugins-"), "other"), "--activation", "auto"], { env }));
    ok(runCli(["disable", "other"], { env }));

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.equal(result.stderr, "", `${activation}: no warnings`);
    assert.deepEqual(snapshotObject(home), before, `${activation}: HOME restored byte for byte`);
  }
});

test("a skill file named __proto__, constructor or toString that the user changed is still kept and named", () => {
  const parent = tempDir("t3b-plugins-");
  const plugin = join(parent, "skilled");
  cpSync(skilled, plugin, { recursive: true });
  for (const name of PROTOTYPE_NAMES) writeFileSync(join(plugin, "skills/skilled-extra", name), `file ${name}\n`);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin, "--activation", "auto"], { env }));
  for (const name of PROTOTYPE_NAMES) appendFileSync(join(home, ".agents/skills/skilled-extra", name), "my own line\n");

  const result = ok(runCli(["disable", "skilled"], { env }));
  for (const name of PROTOTYPE_NAMES) {
    const path = join(home, ".agents/skills/skilled-extra", name);
    assert.equal(read(path), `file ${name}\nmy own line\n`);
    assert.ok(result.stderr.includes(`kept ${path}: it was changed after t3-bridge added it`), result.stderr);
    assert.equal(existsSync(join(home, ".claude/skills/skilled-extra", name)), false, `unchanged copy of ${name} removed`);
  }
});

test("skill names constructor and toString install and remove like any other; __proto__ is not a valid skill name", () => {
  const parent = tempDir("t3b-plugins-");
  const dir = join(parent, "protonames");
  for (const name of ["constructor", "toString"]) {
    mkdirSync(join(dir, "skills", name), { recursive: true });
    writeFileSync(join(dir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}.\n---\n`);
  }
  const manifest = { apiVersion: 1, id: "protonames", version: "1.0.0", description: "Prototype names.", skills: "skills", activation: "always", entrySkill: "constructor" };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  ok(runCli(["enable", dir], { env }));
  for (const name of ["constructor", "toString"]) {
    for (const folder of [".agents/skills", ".claude/skills"]) assert.ok(existsSync(join(home, folder, name, "SKILL.md")), `${folder}/${name}`);
  }
  assert.match(read(join(home, ".claude/CLAUDE.md")), /load the skill `constructor`/);
  const result = ok(runCli(["disable", "protonames"], { env }));
  assert.equal(result.stderr, "");
  assert.deepEqual(snapshotObject(home), before);

  mkdirSync(join(dir, "skills", "__proto__"));
  writeFileSync(join(dir, "skills", "__proto__", "SKILL.md"), "---\nname: __proto__\n---\n");
  const refused = runCli(["enable", dir], { env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /skill name "__proto__" must match/);
  assert.deepEqual(snapshotObject(home), before);
});

test("a plugin id that names a prototype property (constructor) is looked up like any other id", () => {
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  const cwd = tempDir("t3b-cwd-");
  const unknown = runCli(["enable", "constructor"], { env, cwd });
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.match(unknown.stderr, /"constructor" is neither a plugin folder nor the id of a known plugin/);
  const notEnabled = runCli(["disable", "constructor"], { env, cwd });
  assert.equal(notEnabled.status, 1);
  assert.match(notEnabled.stderr, /plugin "constructor" is not enabled/);

  const parent = tempDir("t3b-plugins-");
  const dir = makePlugin(parent, "constructor");
  ok(runCli(["enable", dir, "--activation", "auto"], { env, cwd }));
  assert.match(ok(runCli(["list"], { env })).stdout, /^constructor\t1\.0\.0\tactivation: auto\tglobal\t/m);
  ok(runCli(["disable", "constructor"], { env, cwd }));
  ok(runCli(["enable", "constructor"], { env, cwd }));
  assert.match(ok(runCli(["list"], { env })).stdout, /^constructor\t1\.0\.0\tactivation: auto\t/m, "the stored activation override is reused");
  ok(runCli(["disable", "constructor"], { env, cwd }));
  assert.deepEqual(snapshotObject(home), before);
});
