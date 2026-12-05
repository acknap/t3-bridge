import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 1 of repair round 7 (decision 7): t3-bridge removes or edits a recorded object only through the
// path it recorded. Recorded paths are canonical (no symbolic link on the way), so a symbolic link on the
// way to one, or at it, means the path was redirected after enable: everything t3-bridge would reach
// through it is kept, and the redirected path is named.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** A scaffolded plugin `id` in a new folder outside HOME. */
function scaffold(id: string): string {
  const parent = tempDir("t3b-src-");
  ok(runCli(["plugin", "new", id, "--dir", parent]));
  return join(parent, id);
}

/** A copy of the `skilled` fixture (skills skilled-entry with references/details.md, and skilled-extra). */
function skilledCopy(): string {
  const dir = join(tempDir("t3b-src-"), "skilled");
  cpSync(join(fixtures, "plugins", "skilled"), dir, { recursive: true });
  return dir;
}

/** Moves `path` aside (out of HOME) and puts a symbolic link to `target` in its place. */
function redirect(path: string, target: string): void {
  renameSync(path, join(tempDir("t3b-aside-"), "moved"));
  symlinkSync(target, path);
}

const isLink = (path: string) => lstatSync(path).isSymbolicLink();

test("the reported case: a skill folder replaced by a link to the plugin's own skill keeps the source; the other copy is removed", () => {
  const plugin = scaffold("demo");
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  const installed = join(home, ".agents/skills/demo");
  redirect(installed, join(plugin, "skills/demo"));

  const result = ok(runCli(["disable", "demo"], { env }));
  assert.deepEqual(snapshotObject(plugin), source, "the plugin's source is byte-identical");
  assert.match(ok(runCli(["plugin", "check", plugin])).stdout, /OK: plugin "demo" passed all checks/);
  assert.ok(result.stderr.includes(`kept ${installed}: ${installed} is now a symbolic link`), result.stderr);
  assert.ok(result.stderr.includes(`symbolic link to ${join(plugin, "skills/demo")}`), result.stderr);
  assert.ok(isLink(installed), "the link the user made stays");
  assert.equal(existsSync(join(home, ".claude/skills/demo")), false, "the unaffected copy in the other skill folder is removed");
  assert.equal(existsSync(join(home, ".claude/skills")), false, "and the folder t3-bridge created for it");
});

test("a nested skill folder replaced by a link: that subtree is kept, the rest of the skill is removed", () => {
  const plugin = skilledCopy();
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin, "--activation", "auto"], { env }));
  const nested = join(home, ".agents/skills/skilled-entry/references");
  redirect(nested, join(plugin, "skills/skilled-entry/references"));

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(plugin), source, "references/details.md in the source survives");
  assert.ok(result.stderr.includes(`kept ${nested}: ${nested} is now a symbolic link`), result.stderr);
  assert.ok(isLink(nested));
  assert.equal(existsSync(join(home, ".agents/skills/skilled-entry/SKILL.md")), false, "the copy beside the link is removed");
  assert.equal(existsSync(join(home, ".agents/skills/skilled-extra")), false);
  assert.equal(existsSync(join(home, ".claude/skills")), false);
});

test("a configured skill folder replaced by a link to the plugin's skills folder: the source is kept", () => {
  const plugin = skilledCopy();
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin, "--activation", "auto"], { env }));
  const folder = join(home, ".agents/skills");
  redirect(folder, join(plugin, "skills"));

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(plugin), source);
  assert.ok(result.stderr.includes(`kept ${join(folder, "skilled-entry")}: ${folder} is now a symbolic link`), result.stderr);
  assert.ok(result.stderr.includes(`kept ${join(folder, "skilled-extra")}: ${folder} is now a symbolic link`), result.stderr);
  assert.ok(isLink(folder), "the link stays");
  assert.equal(existsSync(join(home, ".claude/skills")), false, "the other folder's copies are removed");
});

test("a link higher up (the agent folder above the configured skill folder): nothing is removed through it, not even empty folders", () => {
  const plugin = skilledCopy();
  // An empty folder in the source that the copy reproduces, and an empty skills folder elsewhere.
  mkdirSync(join(plugin, "skills/skilled-entry/empty"));
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin, "--activation", "auto"], { env }));
  // The plugin folder holds skills/, so ~/.agents/skills now leads into the source.
  const agents = join(home, ".agents");
  redirect(agents, plugin);

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(plugin), source, "no file and no empty folder of the source is removed");
  assert.ok(result.stderr.includes(`${agents} is now a symbolic link to ${plugin}`), result.stderr);
  assert.ok(isLink(agents));
  assert.equal(existsSync(join(home, ".claude/skills")), false);
});

test("a link at the target: a skill file replaced by a link to the source file is kept and named; the source is unchanged", () => {
  const plugin = scaffold("demo");
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  const file = join(home, ".agents/skills/demo/SKILL.md");
  redirect(file, join(plugin, "skills/demo/SKILL.md"));

  const result = ok(runCli(["disable", "demo"], { env }));
  assert.deepEqual(snapshotObject(plugin), source);
  assert.ok(result.stderr.includes(`kept ${file}: ${file} is now a symbolic link`), result.stderr);
  assert.ok(isLink(file));
  assert.equal(existsSync(join(home, ".claude/skills/demo")), false);
});

test("instruction-file blocks: a file replaced by a link, or reached through a linked folder, keeps its content and is named", () => {
  for (const variant of ["file", "folder"] as const) {
    const plugin = skilledCopy();
    const home = fakeHome();
    const env = installedEnv(home);
    ok(runCli(["enable", plugin], { env }));
    // A file the user keeps elsewhere that happens to hold the same text, block included.
    const elsewhere = join(tempDir("t3b-dotfiles-"), "rules");
    mkdirSync(elsewhere);
    const claudeMd = join(home, ".claude/CLAUDE.md");
    const copy = join(elsewhere, "CLAUDE.md");
    writeFileSync(copy, readFileSync(claudeMd));
    if (variant === "file") redirect(claudeMd, copy);
    else {
      // ~/.claude also holds the skill copies; move them along so only the redirection differs.
      cpSync(join(home, ".claude/skills"), join(elsewhere, "skills"), { recursive: true });
      redirect(join(home, ".claude"), elsewhere);
    }
    const copyBytes = readFileSync(copy);
    const otherCopy = snapshotObject(elsewhere);

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(readFileSync(copy), copyBytes, `${variant}: the linked file keeps the block t3-bridge did not add there`);
    assert.deepEqual(snapshotObject(elsewhere), otherCopy, `${variant}: nothing under the link target changes`);
    assert.ok(result.stderr.includes(`kept the skilled block in ${claudeMd}`), `${variant}: ${result.stderr}`);
    const agentsMd = join(home, ".codex/AGENTS.md");
    assert.equal(existsSync(agentsMd), false, `${variant}: the created instruction file that was not redirected is removed`);
  }
});

test("a created instruction file whose folder was replaced by a link: an empty file there is not removed, the link stays", () => {
  const plugin = skilledCopy();
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  const codex = join(home, ".codex");
  // The user keeps an empty AGENTS.md of their own in another folder and links the agent folder there.
  const other = tempDir("t3b-other-");
  writeFileSync(join(other, "AGENTS.md"), "");
  redirect(codex, other);

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.ok(existsSync(join(other, "AGENTS.md")), "the user's empty file is not removed");
  assert.ok(isLink(codex), "the folder t3-bridge created was replaced by the user: the link stays");
  assert.ok(result.stderr.includes(`kept ${join(codex, "AGENTS.md")}`), result.stderr);
  assert.ok(result.stderr.includes(`${codex} is now a symbolic link to ${other}`), result.stderr);
});

test("created folders reached through a link: the user's empty folder there is not removed", () => {
  const plugin = scaffold("demo");
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  // t3-bridge created ~/.agents and ~/.agents/skills. The user links ~/.agents to a folder of their own
  // that holds an empty skills folder, so ~/.agents/skills now leads there.
  const userRoot = tempDir("t3b-user-");
  const userEmpty = join(userRoot, "skills");
  mkdirSync(userEmpty);
  redirect(join(home, ".agents"), userRoot);

  const result = ok(runCli(["disable", "demo"], { env }));
  assert.ok(existsSync(userEmpty), "the user's empty folder survives");
  assert.ok(isLink(join(home, ".agents")));
  assert.ok(result.stderr.includes(`kept ${join(home, ".agents/skills")}:`), result.stderr);
  assert.equal(existsSync(join(home, ".claude/skills")), false, "the created folder that was not redirected is removed");
});

test("a redirected created file and folder are named once; later disables do not repeat it", () => {
  const plugin = skilledCopy();
  const other = scaffold("demo");
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  const codex = join(home, ".codex");
  redirect(codex, tempDir("t3b-other-"));
  const first = ok(runCli(["disable", "skilled"], { env }));
  assert.ok(first.stderr.includes(`kept ${codex}: ${codex} is now a symbolic link`), first.stderr);
  ok(runCli(["enable", other], { env }));
  const second = ok(runCli(["disable", "demo"], { env }));
  assert.equal(second.stderr, "", "the kept paths are no longer recorded");
});

test("uninstall applies the same rule to every plugin it disables", () => {
  const plugin = scaffold("demo");
  const source = snapshotObject(plugin);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  redirect(join(home, ".agents/skills/demo"), join(plugin, "skills/demo"));
  const result = ok(runCli(["uninstall"], { env }));
  assert.deepEqual(snapshotObject(plugin), source);
  assert.ok(result.stderr.includes(`kept ${join(home, ".agents/skills/demo")}`), result.stderr);
  assert.equal(existsSync(join(home, ".claude/skills")), false);
});

test("bridge home: folders install created that were replaced by links are kept and named; nothing is removed through them", () => {
  for (const variant of ["home", "parent"] as const) {
    const home = fakeHome();
    const state = tempDir("t3b-state-");
    const bridge = join(state, "outer", "bridge");
    const env = installedEnv(home, { T3_BRIDGE_HOME: bridge });
    // The user moves the folder (or its created parent) elsewhere and links it back.
    const linked = variant === "home" ? bridge : dirname(bridge);
    const target = join(tempDir("t3b-moved-"), "kept");
    renameSync(linked, target);
    symlinkSync(target, linked);

    const result = ok(runCli(["uninstall"], { env }));
    assert.ok(isLink(linked), `${variant}: the link stays`);
    assert.ok(existsSync(target), `${variant}: the folder it leads to is not removed`);
    if (variant === "parent") assert.ok(existsSync(join(target, "bridge")), "nor the folder below it");
    assert.ok(result.stdout.includes(`Kept ${linked}: it is now a symbolic link to ${target}`), `${variant}: ${result.stdout}`);
    assert.equal(existsSync(join(bridge, "config.json")), false, `${variant}: t3-bridge's own files are removed`);
    assert.equal(existsSync(join(bridge, "ledger.json")), false, `${variant}: t3-bridge's own files are removed`);
  }
});

test("control: without redirection, disable and uninstall still remove everything they added", () => {
  const plugin = skilledCopy();
  const home = fakeHome();
  const before = snapshotObject(home);
  const env = installedEnv(home);
  ok(runCli(["enable", plugin], { env }));
  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.equal(result.stderr, "", "no warning");
  assert.deepEqual(snapshotObject(home), before);
});
