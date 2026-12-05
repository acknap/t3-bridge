import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, makeEnv, makePlugin, snapshot } from "./helpers.ts";

function seededHome() {
  const t = makeEnv();
  // A pre-existing instruction file without a trailing newline, and no Codex AGENTS.md.
  mkdirSync(join(t.home, ".claude"), { recursive: true });
  writeFileSync(join(t.home, ".claude", "CLAUDE.md"), "# my own rules\nkeep this");
  cli(["install"], t.env);
  return t;
}

const skip = (path: string) => path.startsWith(".t3-bridge");

test("always: skills in every skill folder, one block per instruction file; disable restores bytes (criterion 4)", () => {
  const { env, dir, home } = seededHome();
  const before = snapshot(home, skip);
  const plugin = makePlugin(dir, { id: "team", skills: ["team-a", "team-b"], activation: "always", entrySkill: "team-a" });
  assert.equal(cli(["enable", plugin], env).code, 0);
  for (const folder of [".agents/skills", ".claude/skills"]) {
    for (const name of ["team-a", "team-b"]) assert.ok(existsSync(join(home, folder, name, "SKILL.md")), `${folder}/${name}`);
  }
  for (const file of [".claude/CLAUDE.md", ".codex/AGENTS.md"]) {
    const text = readFileSync(join(home, file), "utf8");
    assert.equal(text.split("<!-- BEGIN t3-bridge:team -->").length - 1, 1, file);
    assert.match(text, /team-a/);
  }
  assert.match(readFileSync(join(home, ".claude/CLAUDE.md"), "utf8"), /^# my own rules\nkeep this\n<!-- BEGIN/);
  assert.equal(cli(["disable", "team"], env).code, 0);
  assert.deepEqual(snapshot(home, skip), before);
});

test("CODEX_HOME moves the Codex instruction file", () => {
  const t = makeEnv();
  const codexHome = join(t.dir, "codex-home");
  t.env.CODEX_HOME = codexHome;
  cli(["install"], t.env);
  const plugin = makePlugin(t.dir, { id: "c", skills: ["c-skill"], activation: "always" });
  assert.equal(cli(["enable", plugin], t.env).code, 0);
  assert.ok(existsSync(join(codexHome, "AGENTS.md")));
  assert.ok(!existsSync(join(t.home, ".codex")));
  cli(["disable", "c"], t.env);
  assert.ok(!existsSync(codexHome));
});

test("auto copies skills only; manual adds nothing (criterion 4)", () => {
  const { env, dir, home } = seededHome();
  const before = snapshot(home, skip);
  const auto = makePlugin(dir, { id: "auto-p", skills: ["auto-skill"], activation: "auto" });
  cli(["enable", auto], env);
  assert.ok(existsSync(join(home, ".agents/skills/auto-skill")));
  assert.ok(!readFileSync(join(home, ".claude/CLAUDE.md"), "utf8").includes("BEGIN t3-bridge"));
  assert.ok(!existsSync(join(home, ".codex")));
  cli(["disable", "auto-p"], env);
  assert.deepEqual(snapshot(home, skip), before);

  const manual = makePlugin(dir, { id: "manual-p", skills: ["manual-skill"], activation: "manual", entrySkill: "manual-skill" });
  cli(["enable", manual], env);
  assert.deepEqual(snapshot(home, skip), before);
  cli(["disable", "manual-p"], env);
  assert.deepEqual(snapshot(home, skip), before);
});

test("the user's --activation override wins", () => {
  const { env, dir, home } = seededHome();
  const plugin = makePlugin(dir, { id: "o", skills: ["o-skill"], activation: "auto" });
  assert.equal(cli(["enable", plugin, "--activation", "always"], env).code, 0);
  assert.match(readFileSync(join(home, ".claude/CLAUDE.md"), "utf8"), /BEGIN t3-bridge:o/);
});

test("a skill that already exists and is not ours: enable fails and changes nothing", () => {
  const { env, dir, home } = seededHome();
  mkdirSync(join(home, ".claude", "skills", "taken"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "taken", "SKILL.md"), "someone else's\n");
  const before = snapshot(home);
  const plugin = makePlugin(dir, { id: "clash", skills: ["taken"], activation: "always", entrySkill: "taken" });
  const result = cli(["enable", plugin], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /already exists/);
  assert.deepEqual(snapshot(home), before);
});

function gitRepo(path: string, files: Record<string, string> = {}) {
  mkdirSync(path, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(path, "README.md"), "project\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
  git("add", ".");
  git("commit", "-qm", "init");
  return git;
}

test("project scope: files go to the project, are excluded from Git, and are removed (criterion 4)", () => {
  const { env, dir, home } = seededHome();
  const project = join(dir, "project");
  const git = gitRepo(project);
  const homeBefore = snapshot(home, skip);
  const projectBefore = snapshot(project);
  const plugin = makePlugin(dir, { id: "proj", skills: ["proj-skill"], activation: "always", entrySkill: "proj-skill" });
  assert.equal(cli(["enable", plugin, "--project", project], env).code, 0);
  for (const folder of [".agents/skills", ".claude/skills"]) assert.ok(existsSync(join(project, folder, "proj-skill")));
  assert.match(readFileSync(join(project, "AGENTS.md"), "utf8"), /BEGIN t3-bridge:proj/);
  const exclude = readFileSync(join(project, ".git", "info", "exclude"), "utf8");
  for (const line of ["/.agents", "/.claude", "/AGENTS.md"]) assert.ok(exclude.includes(`${line}\n`), line);
  assert.equal(git("status", "--porcelain"), "");
  assert.deepEqual(snapshot(home, skip), homeBefore, "user-level folders untouched");
  assert.equal(cli(["disable", "proj"], env).code, 0);
  assert.deepEqual(snapshot(project), projectBefore);
});

test("project scope: a tracked AGENTS.md is never edited and the reason is reported (criterion 4)", () => {
  const { env, dir } = seededHome();
  const project = join(dir, "tracked");
  const git = gitRepo(project, { "AGENTS.md": "# team rules\n" });
  const plugin = makePlugin(dir, { id: "tr", skills: ["tr-skill"], activation: "always", entrySkill: "tr-skill" });
  const result = cli(["enable", plugin, "--project", project], env);
  assert.equal(result.code, 0);
  assert.match(result.stderr, /AGENTS\.md.*tracked by Git/);
  assert.equal(readFileSync(join(project, "AGENTS.md"), "utf8"), "# team rules\n");
  assert.equal(git("status", "--porcelain"), "");
  cli(["disable", "tr"], env);
  assert.equal(git("status", "--porcelain"), "");
});
