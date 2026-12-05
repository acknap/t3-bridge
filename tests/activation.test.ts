import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, git, gitRepo, sandbox, snapshot, tempDir, writePlugin } from "./helpers.ts";

function setup() {
  const box = sandbox();
  mkdirSync(join(box.home, ".claude"), { recursive: true });
  writeFileSync(join(box.home, ".claude", "CLAUDE.md"), "# My rules\n\nBe brief."); // no trailing newline on purpose
  assert.equal(cli(["install"], { env: box.env }).status, 0);
  return box;
}

const agentFolders = [".claude", ".codex", ".agents"];

test("always: skills in every skill folder and one block per instruction file; disable restores bytes (criterion 4)", () => {
  const { home, env } = setup();
  const before = snapshot(home, [".t3-bridge"]);
  const dir = writePlugin(tempDir(), { id: "team", activation: "always", skills: ["team-rules", "team-review"], entrySkill: "team-rules" });

  const enable = cli(["enable", dir], { env });
  assert.equal(enable.status, 0, enable.stderr);
  for (const folder of [join(home, ".agents", "skills"), join(home, ".claude", "skills")]) {
    for (const skill of ["team-rules", "team-review"]) {
      assert.ok(existsSync(join(folder, skill, "SKILL.md")), `${folder}/${skill}`);
    }
  }
  const claude = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8");
  assert.ok(claude.startsWith("# My rules\n\nBe brief.\n\n<!-- BEGIN t3-bridge:team -->"), claude);
  assert.equal(claude.match(/BEGIN t3-bridge:team/g)?.length, 1);
  assert.match(claude, /load and follow the skill `team-rules`/);
  const agents = readFileSync(join(home, ".codex", "AGENTS.md"), "utf8");
  assert.ok(agents.startsWith("<!-- BEGIN t3-bridge:team -->"), "missing file is created with just the block");

  const disable = cli(["disable", "team"], { env });
  assert.equal(disable.status, 0, disable.stderr);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before, "every file and folder is back to its prior state");
});

test("auto installs only skills; manual installs nothing", () => {
  const { home, env } = setup();
  const before = snapshot(home, [".t3-bridge"]);
  const auto = writePlugin(tempDir(), { id: "auto-one", activation: "auto", skills: ["auto-skill"] });
  assert.equal(cli(["enable", auto], { env }).status, 0);
  assert.ok(existsSync(join(home, ".agents", "skills", "auto-skill", "SKILL.md")));
  assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), "# My rules\n\nBe brief.");
  assert.equal(existsSync(join(home, ".codex")), false);
  assert.equal(cli(["disable", "auto-one"], { env }).status, 0);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before);

  const manual = writePlugin(tempDir(), { id: "manual-one", activation: "manual", skills: ["manual-skill"], entrySkill: "manual-skill" });
  const result = cli(["enable", manual], { env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /t3-bridge run --plugin manual-one/);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before, "manual changes nothing in agent folders");
});

test("the user can override activation when enabling", () => {
  const { home, env } = setup();
  const dir = writePlugin(tempDir(), { id: "flex", activation: "auto", skills: ["flex"], entrySkill: "flex" });
  assert.equal(cli(["enable", dir, "--activation", "always"], { env }).status, 0);
  assert.match(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8"), /BEGIN t3-bridge:flex/);
  assert.equal(cli(["enable", dir, "--activation", "sometimes"], { env }).status, 2);
  const noEntry = writePlugin(tempDir(), { id: "no-entry", activation: "auto", skills: ["no-entry"] });
  const refused = cli(["enable", noEntry, "--activation", "always"], { env });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /activation "always" needs "entrySkill"/);
});

test("a skill name that already exists and was not added by t3-bridge blocks enabling and changes nothing", () => {
  const { home, env } = setup();
  mkdirSync(join(home, ".claude", "skills", "taken"), { recursive: true });
  writeFileSync(join(home, ".claude", "skills", "taken", "SKILL.md"), "user's own skill\n");
  const before = snapshot(home, [".t3-bridge"]);
  const dir = writePlugin(tempDir(), { id: "clash", activation: "always", skills: ["taken"], entrySkill: "taken" });
  const result = cli(["enable", dir], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already exists.*Nothing was changed/);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before);
  assert.match(cli(["list"], { env }).stdout, /No plugin is enabled/);
});

test("enabling twice is refused; disable of an unknown plugin fails", () => {
  const { env } = setup();
  const dir = writePlugin(tempDir(), { id: "once", skills: ["once"] });
  assert.equal(cli(["enable", dir], { env }).status, 0);
  const again = cli(["enable", dir], { env });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already enabled/);
  assert.equal(cli(["disable", "nobody"], { env }).status, 1);
  // A disabled plugin can be enabled again by id.
  assert.equal(cli(["disable", "once"], { env }).status, 0);
  assert.equal(cli(["enable", "once"], { env }).status, 0);
});

test("two plugins sharing a file t3-bridge created: each removal keeps the other's block; the last removes the file", () => {
  const { home, env } = setup();
  const before = snapshot(home, [".t3-bridge"]);
  const a = writePlugin(tempDir(), { id: "alpha", activation: "always", skills: ["alpha"], entrySkill: "alpha" });
  const b = writePlugin(tempDir(), { id: "beta", activation: "always", skills: ["beta"], entrySkill: "beta" });
  assert.equal(cli(["enable", a], { env }).status, 0);
  assert.equal(cli(["enable", b], { env }).status, 0);
  const shared = join(home, ".codex", "AGENTS.md");
  assert.equal(cli(["disable", "alpha"], { env }).status, 0);
  const left = readFileSync(shared, "utf8");
  assert.doesNotMatch(left, /t3-bridge:alpha/);
  assert.match(left, /BEGIN t3-bridge:beta/);
  assert.ok(existsSync(join(home, ".agents", "skills", "beta")));
  assert.equal(cli(["disable", "beta"], { env }).status, 0);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before);
});

test("uninstall removes everything enabled plugins added", () => {
  const { home, env } = setup();
  const before = snapshot(home, [".t3-bridge"]);
  for (const id of ["one", "two"]) {
    const dir = writePlugin(tempDir(), { id, activation: "always", skills: [id], entrySkill: id });
    assert.equal(cli(["enable", dir], { env }).status, 0);
  }
  assert.equal(cli(["uninstall"], { env }).status, 0);
  assert.deepEqual(snapshot(home), before);
});

test("project scope: files go into the project, are excluded from Git, and a tracked AGENTS.md is skipped (criterion 4)", () => {
  const { home, env } = setup();
  const homeBefore = snapshot(home, [".t3-bridge"]);
  const repo = gitRepo();
  const excludeFile = join(repo, ".git", "info", "exclude");
  const excludeBefore = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : null;
  const repoBefore = snapshot(repo);
  const dir = writePlugin(tempDir(), { id: "local", activation: "always", skills: ["local-rules"], entrySkill: "local-rules" });

  const enable = cli(["enable", dir, "--project", repo], { env });
  assert.equal(enable.status, 0, enable.stderr);
  assert.ok(existsSync(join(repo, ".agents", "skills", "local-rules", "SKILL.md")));
  assert.ok(existsSync(join(repo, ".claude", "skills", "local-rules", "SKILL.md")));
  assert.match(readFileSync(join(repo, "AGENTS.md"), "utf8"), /BEGIN t3-bridge:local/);
  const exclude = readFileSync(excludeFile, "utf8");
  assert.match(exclude, /# t3-bridge:local/);
  assert.match(exclude, /^\/\.agents\/skills\/local-rules\/$/m);
  assert.match(exclude, /^\/AGENTS\.md$/m);
  assert.equal(git(repo, ["status", "--porcelain"]), "", "git status stays clean");
  assert.deepEqual(snapshot(home, [".t3-bridge"]), homeBefore, "global folders are untouched");

  assert.equal(cli(["disable", "local"], { env }).status, 0);
  assert.deepEqual(snapshot(repo), repoBefore, "the project is back to its prior state");
  assert.equal(existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : null, excludeBefore);

  // Now with AGENTS.md tracked by Git.
  writeFileSync(join(repo, "AGENTS.md"), "# Team rules\n");
  git(repo, ["add", "AGENTS.md"]);
  git(repo, ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "agents"]);
  const tracked = cli(["enable", dir, "--project", repo], { env });
  assert.equal(tracked.status, 0, tracked.stderr);
  assert.match(tracked.stdout, /skipped .*AGENTS\.md: the file is tracked by Git/);
  assert.equal(readFileSync(join(repo, "AGENTS.md"), "utf8"), "# Team rules\n");
  assert.equal(git(repo, ["status", "--porcelain"]), "");
  assert.equal(cli(["disable", "local"], { env }).status, 0);
  assert.equal(git(repo, ["status", "--porcelain"]), "");
});

test("a plugin without skills changes no agent folder", () => {
  const { home, env } = setup();
  const before = snapshot(home, [".t3-bridge"]);
  const dir = writePlugin(tempDir(), { id: "hooks-only", hooks: { "deploy.done": "console.log(JSON.stringify({ok:true}))" } });
  assert.equal(cli(["enable", dir], { env }).status, 0);
  assert.deepEqual(snapshot(home, [".t3-bridge"]), before);
  for (const folder of agentFolders) assert.equal(existsSync(join(home, folder, "skills", "hooks-only")), false);
});
