import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { cliPath, fixtures, repoRoot, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, git, gitRepo, installedEnv, makePlugin } from "./helpers/plugins.ts";

const skilled = join(fixtures, "plugins", "skilled");
const read = (path: string) => readFileSync(path, "utf8");
const BEGIN = "<!-- BEGIN t3-bridge:skilled -->";

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** The project's working tree (without .git) plus the exclude file. */
function projectState(dir: string) {
  const tree = snapshotObject(dir);
  for (const key of Object.keys(tree)) if (key === ".git" || key.startsWith(".git/")) delete tree[key];
  const exclude = join(dir, ".git", "info", "exclude");
  return { tree, exclude: existsSync(exclude) ? read(exclude) : null };
}

test("project scope: skills and block in the project, created paths excluded, git status clean, disable restores", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  const homeBefore = snapshotObject(home);
  const before = projectState(project);

  ok(runCli(["enable", skilled, "--project", project], { env }));
  for (const folder of [".agents/skills", ".claude/skills"]) {
    assert.equal(read(join(project, folder, "skilled-entry/SKILL.md")), read(join(skilled, "skills/skilled-entry/SKILL.md")));
    assert.ok(existsSync(join(project, folder, "skilled-extra/SKILL.md")));
  }
  assert.ok(read(join(project, "AGENTS.md")).startsWith(BEGIN));
  const exclude = read(join(project, ".git", "info", "exclude"));
  for (const path of [
    "/.agents/skills/skilled-entry/",
    "/.agents/skills/skilled-extra/",
    "/.claude/skills/skilled-entry/",
    "/.claude/skills/skilled-extra/",
    "/AGENTS.md",
  ]) {
    assert.match(exclude, new RegExp(`^${path.replace(/[.]/g, "\\.")}$`, "m"), path);
  }
  assert.equal(git(project, "status", "--porcelain"), "");
  assert.deepEqual(snapshotObject(home), homeBefore, "nothing global changes");
  assert.match(ok(runCli(["list"], { env })).stdout, new RegExp(`^skilled\\t.*projects: ${realpathSync(project)}\\t`, "m"));

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
  assert.equal(git(project, "status", "--porcelain"), "");
  assert.deepEqual(snapshotObject(home), homeBefore);
});

test("project scope never edits a tracked AGENTS.md and says why", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo({ "AGENTS.md": "# team rules\n" });
  const before = projectState(project);

  const result = ok(runCli(["enable", skilled, "--project", project], { env }));
  assert.equal(read(join(project, "AGENTS.md")), "# team rules\n");
  assert.match(result.stderr, new RegExp(`${join(realpathSync(project), "AGENTS.md").replace(/[.]/g, "\\.")}.*tracked by Git`));
  assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), "skills are still added");
  assert.doesNotMatch(read(join(project, ".git", "info", "exclude")), /^\/AGENTS\.md$/m);
  assert.equal(git(project, "status", "--porcelain"), "");

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
});

test("project scope with an untracked AGENTS.md appends the block and does not exclude the user's file", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  writeFileSync(join(project, "AGENTS.md"), "local notes\n");
  const before = projectState(project);
  const statusBefore = git(project, "status", "--porcelain");

  ok(runCli(["enable", skilled, "--project", project], { env }));
  assert.ok(read(join(project, "AGENTS.md")).startsWith("local notes\n\n" + BEGIN));
  assert.equal(git(project, "status", "--porcelain"), statusBefore);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
});

test("a missing exclude file is created and removed again", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  rmSync(join(project, ".git", "info"), { recursive: true });
  const before = projectState(project);

  ok(runCli(["enable", skilled, "--project", project, "--activation", "auto"], { env }));
  assert.match(read(join(project, ".git", "info", "exclude")), /^\/\.agents\/skills\/skilled-entry\/$/m);
  assert.equal(git(project, "status", "--porcelain"), "");
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
  assert.equal(existsSync(join(project, ".git", "info")), false);
});

test("several projects, one of them in a subfolder of a repository and one outside Git", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const repo = gitRepo({ "app/README.md": "app\n" });
  const sub = join(repo, "app");
  const plain = tempDir("t3b-plain-");
  mkdirSync(join(plain, "src"));
  const beforeRepo = projectState(repo);
  const beforePlain = snapshotObject(plain);

  ok(runCli(["enable", skilled, "--project", sub, "--project", plain], { env }));
  assert.ok(existsSync(join(sub, ".agents/skills/skilled-entry/SKILL.md")));
  assert.match(read(join(repo, ".git", "info", "exclude")), /^\/app\/\.agents\/skills\/skilled-entry\/$/m);
  assert.match(read(join(repo, ".git", "info", "exclude")), /^\/app\/AGENTS\.md$/m);
  assert.equal(git(repo, "status", "--porcelain"), "");
  assert.ok(read(join(plain, "AGENTS.md")).startsWith(BEGIN));

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(repo), beforeRepo);
  assert.deepEqual(snapshotObject(plain), beforePlain);
});

test("a project folder that does not exist is refused", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const result = runCli(["enable", skilled, "--project", join(tempDir(), "missing")], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /project folder .*missing.* does not exist/);
});

test("a project subfolder with gitignore special characters stays clean in git status", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const repo = gitRepo({ "my [app] #1 !x/README.md": "app\n" });
  const sub = join(repo, "my [app] #1 !x");
  const before = projectState(repo);
  ok(runCli(["enable", skilled, "--project", sub], { env }));
  assert.ok(existsSync(join(sub, "AGENTS.md")));
  assert.equal(git(repo, "status", "--porcelain"), "");
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(repo), before);
});

test("disable keeps a skill file the user changed, names it, and removes the unchanged copies", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  ok(runCli(["enable", skilled, "--project", project], { env }));
  const edited = join(realpathSync(project), ".agents/skills/skilled-entry/SKILL.md");
  appendFileSync(edited, "my own line\n");
  const editedBytes = readFileSync(edited);

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(edited), editedBytes, "the edited file survives byte for byte");
  assert.ok((result.stdout + result.stderr).includes(edited), `${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(join(project, ".agents/skills/skilled-entry/references")), false);
  assert.equal(existsSync(join(project, ".agents/skills/skilled-extra")), false);
  assert.equal(existsSync(join(project, ".claude/skills")), false);
  assert.equal(existsSync(join(project, "AGENTS.md")), false);
});

test("disable never edits an instruction file that Git began tracking after enable, and says why", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  writeFileSync(join(project, "AGENTS.md"), "local notes\n");
  ok(runCli(["enable", skilled, "--project", project], { env }));
  git(project, "add", "AGENTS.md");
  const bytes = readFileSync(join(project, "AGENTS.md"));
  assert.equal(git(project, "status", "--porcelain"), "A  AGENTS.md\n");

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(join(project, "AGENTS.md")), bytes, "working copy unchanged");
  assert.equal(git(project, "status", "--porcelain"), "A  AGENTS.md\n");
  assert.match(result.stderr, new RegExp(`${join(realpathSync(project), "AGENTS.md").replace(/[.]/g, "\\.")}.*tracked by Git`));
  assert.equal(existsSync(join(project, ".agents/skills/skilled-entry")), false, "the rest is still removed");
});

test("disable never deletes a skill file that Git began tracking after enable, and says why", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  ok(runCli(["enable", skilled, "--project", project, "--activation", "auto"], { env }));
  const rel = ".agents/skills/skilled-entry/SKILL.md";
  git(project, "add", "-f", rel);
  const bytes = readFileSync(join(project, rel));

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(join(project, rel)), bytes);
  assert.equal(git(project, "status", "--porcelain"), `A  ${rel}\n`);
  assert.match(result.stderr, new RegExp(`${join(realpathSync(project), rel).replace(/[.]/g, "\\.")}.*tracked by Git`));
  assert.equal(existsSync(join(project, ".agents/skills/skilled-entry/references")), false);
  assert.equal(existsSync(join(project, ".claude/skills")), false);
});

test("enable fails and changes nothing when an existing Git rule would show a created file in git status", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  writeFileSync(join(project, ".gitignore"), "*\n!AGENTS.md\n");
  git(project, "add", "-f", ".gitignore");
  git(project, "commit", "-q", "-m", "ignore rules");
  const before = projectState(project);
  const stateBefore = snapshotObject(env.T3_BRIDGE_HOME!);
  assert.equal(git(project, "status", "--porcelain"), "");

  const result = runCli(["enable", skilled, "--project", project], { env });
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /AGENTS\.md/);
  assert.match(result.stderr, /"!AGENTS\.md" in \.gitignore:2/);
  assert.equal(git(project, "status", "--porcelain"), "");
  assert.deepEqual(projectState(project), before, "working tree, .gitignore and exclude file unchanged");
  assert.deepEqual(snapshotObject(env.T3_BRIDGE_HOME!), stateBefore);
  assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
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

test("ten enables running at the same time against one bridge home all keep their records; uninstall removes everything", async () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const parent = tempDir("t3b-plugins-");
  const runs = Array.from({ length: 10 }, (_, i) => {
    const id = `p${i}`;
    const project = gitRepo();
    return { id, dir: makePlugin(parent, id), project, before: projectState(project) };
  });

  const results = await Promise.all(runs.map((run) => runCliAsync(["enable", run.dir, "--project", run.project], env)));
  const list = ok(runCli(["list"], { env })).stdout;
  results.forEach((result, i) => {
    const run = runs[i]!;
    assert.equal(result.status, 0, `${run.id}: ${result.stderr}`);
    assert.match(list, new RegExp(`^${run.id}\\t`, "m"), `${run.id} is listed`);
    assert.ok(existsSync(join(run.project, ".agents/skills", `${run.id}-skill`, "SKILL.md")));
    assert.equal(git(run.project, "status", "--porcelain"), "");
  });

  ok(runCli(["uninstall"], { env }));
  for (const run of runs) assert.deepEqual(projectState(run.project), run.before, `${run.id}: every skill and exclude entry removed`);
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

test("a project folder whose name starts with two dots keeps Git protection; a normal subfolder still works", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const repo = gitRepo({ "..project/AGENTS.md": "# team rules\n", "app/AGENTS.md": "# app rules\n" });
  const before = projectState(repo);

  for (const name of ["..project", "app"]) {
    const project = join(repo, name);
    const result = ok(runCli(["enable", skilled, "--project", project], { env }));
    assert.equal(read(join(project, "AGENTS.md")), name === "app" ? "# app rules\n" : "# team rules\n", `${name}: tracked file unchanged`);
    assert.match(result.stderr, new RegExp(`${join(realpathSync(project), "AGENTS.md").replace(/[.]/g, "\\.")}.*tracked by Git`), name);
    assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), `${name}: skills added`);
    assert.match(read(join(repo, ".git", "info", "exclude")), new RegExp(`^/${name.replace(/[.]/g, "\\.")}/\\.agents/skills/skilled-entry/$`, "m"));
    assert.equal(git(repo, "status", "--porcelain"), "", name);
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(repo), before, name);
  }
});

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("project scope never writes through a link to a path outside the selected project, and says why", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const other = gitRepo({ "AGENTS.md": "# other rules\n", "skills/README.md": "other skills\n" });
  const project = gitRepo();
  symlinkSync(join(other, "AGENTS.md"), join(project, "AGENTS.md"));
  mkdirSync(join(project, ".claude"));
  symlinkSync(join(other, "skills"), join(project, ".claude", "skills"));
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "links");
  const before = projectState(project);
  const otherBefore = projectState(other);

  const result = ok(runCli(["enable", skilled, "--project", project], { env }));
  assert.deepEqual(projectState(other), otherBefore, "the other repository is unchanged");
  assert.equal(git(other, "status", "--porcelain"), "");
  for (const path of ["AGENTS.md", ".claude/skills"]) {
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), path))}: .*outside the project`), path);
  }
  assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), "targets inside the project are still used");
  assert.equal(git(project, "status", "--porcelain"), "");

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
  assert.deepEqual(projectState(other), otherBefore);
});

test("project scope never writes through a link into another Git repository inside the project", () => {
  const home = fakeHome();
  const env = installedEnv(home);
  const project = gitRepo();
  const nested = join(project, "vendor");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(join(nested, "AGENTS.md"), "# vendor rules\n");
  git(nested, "add", "-A");
  git(nested, "commit", "-q", "-m", "vendor");
  symlinkSync(join("vendor", "AGENTS.md"), join(project, "AGENTS.md"));
  const nestedBefore = projectState(nested);

  const result = ok(runCli(["enable", skilled, "--project", project], { env }));
  assert.deepEqual(projectState(nested), nestedBefore, "the nested repository is unchanged");
  assert.equal(git(nested, "status", "--porcelain"), "");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), "AGENTS.md"))}: .*another Git repository`));

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(nested), nestedBefore);
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

test("an instruction file created for several plugins stays excluded until the last one is disabled, in every order", () => {
  const parent = tempDir("t3b-plugins-");
  const ids = ["one", "two", "three"];
  for (const id of ids) makePlugin(parent, id);
  for (const count of [2, 3]) {
    for (const order of permutations(ids.slice(0, count))) {
      const env = installedEnv(fakeHome());
      const project = gitRepo();
      const before = projectState(project);
      for (const id of ids.slice(0, count)) ok(runCli(["enable", join(parent, id), "--project", project], { env }));
      assert.equal(git(project, "status", "--porcelain"), "", `${count} enabled`);
      for (const [i, id] of order.entries()) {
        ok(runCli(["disable", id], { env }));
        assert.equal(git(project, "status", "--porcelain"), "", `order ${order.join(",")}: after disabling ${id}`);
        if (i < order.length - 1) assert.ok(existsSync(join(project, "AGENTS.md")), "AGENTS.md still holds another plugin's block");
      }
      assert.deepEqual(projectState(project), before, `order ${order.join(",")}: project and exclude file restored`);
    }
  }
});

test("disable never deletes an empty created instruction file that Git tracks now, and says why", () => {
  const env = installedEnv(fakeHome());
  const one = makePlugin(tempDir("t3b-plugins-"), "one");
  const project = gitRepo();
  ok(runCli(["enable", one, "--project", project], { env }));
  writeFileSync(join(project, "AGENTS.md"), "");
  git(project, "add", "-f", "AGENTS.md");
  git(project, "commit", "-q", "-m", "keep an empty AGENTS.md");

  const result = ok(runCli(["disable", "one"], { env }));
  const path = join(realpathSync(project), "AGENTS.md");
  assert.equal(existsSync(path), true, "the tracked file is still there");
  assert.equal(git(project, "status", "--porcelain"), "");
  assert.match(result.stderr, new RegExp(`${escape(path)}.*tracked by Git`));
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(`removed ${escape(path)}`));
  assert.equal(existsSync(join(project, ".agents/skills")), false, "the rest is still removed");
});

test("disable never deletes a committed skill file or a created folder that Git tracks now", () => {
  const env = installedEnv(fakeHome());
  const project = gitRepo();
  ok(runCli(["enable", skilled, "--project", project, "--activation", "auto"], { env }));
  const kept = ".claude/skills/skilled-extra/SKILL.md";
  const deleted = ".agents/skills/skilled-entry/references/details.md";
  git(project, "add", "-f", kept, deleted);
  git(project, "commit", "-q", "-m", "track two installed files");
  rmSync(join(project, deleted));
  const keptBytes = readFileSync(join(project, kept));
  const status = git(project, "status", "--porcelain");
  assert.equal(status, ` D ${deleted}\n`);

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(join(project, kept)), keptBytes, "the tracked skill file is kept");
  assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(project), kept))}.*tracked by Git`));
  for (const folder of [".agents/skills/skilled-entry/references", ".agents/skills/skilled-entry", ".agents/skills", ".agents"]) {
    assert.ok(existsSync(join(project, folder)), `${folder}: Git tracks a file in it, so it stays`);
  }
  assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(project), ".agents/skills/skilled-entry/references"))}.*tracked by Git`));
  assert.equal(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), false, "untracked copies are still removed");
  assert.equal(git(project, "status", "--porcelain"), status);
});

// ---------------------------------------------------------------------------------------------------
// Repair round 3: every project change goes through one guard.

const status = (dir: string) => git(dir, "status", "--porcelain", "--untracked-files=all");

test("enable skips an instruction file that is a second name (hard link) of a committed file, and says why", () => {
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo({ "policy.md": "# team policy\n" });
    linkSync(join(project, "policy.md"), join(project, "AGENTS.md"));
    appendFileSync(join(project, ".git", "info", "exclude"), "/AGENTS.md\n");
    assert.equal(status(project), "");
    const before = projectState(project);

    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    assert.equal(read(join(project, "policy.md")), "# team policy\n");
    assert.equal(read(join(project, "AGENTS.md")), "# team policy\n");
    assert.equal(status(project), "");
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), "AGENTS.md"))}: .*2 names \\(hard links\\)`));
    assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), "the other targets are still used");
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before);
  }
});

test("disable skips the block of a created instruction file that got a second, committed name (hard link), and says why", () => {
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    linkSync(join(project, "AGENTS.md"), join(project, "policy.md"));
    git(project, "add", "policy.md");
    git(project, "commit", "-q", "-m", "policy");
    const bytes = readFileSync(join(project, "policy.md"));
    assert.equal(status(project), "");

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(readFileSync(join(project, "policy.md")), bytes);
    assert.deepEqual(readFileSync(join(project, "AGENTS.md")), bytes);
    assert.equal(git(project, "status", "--porcelain", "--untracked-files=no"), "", "nothing Git tracks changed");
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), "AGENTS.md"))}: .*2 names \\(hard links\\)`));
    assert.equal(existsSync(join(project, ".agents")), false, "the skills are still removed");
  }
});

test("enable writes nothing that needs the exclude file when it is a second name (hard link) of a committed file, and says why", () => {
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    linkSync(join(project, ".git", "info", "exclude"), join(project, "exclude.txt"));
    git(project, "add", "exclude.txt");
    git(project, "commit", "-q", "-m", "exclude copy");
    const before = projectState(project);
    assert.equal(status(project), "");

    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    assert.deepEqual(projectState(project), before, "exclude.txt, the exclude file and the tree are unchanged");
    assert.equal(status(project), "");
    assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(project), ".git", "info", "exclude"))}: .*2 names \\(hard links\\)`));
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before);
  }
});

test("disable leaves an exclude file that got a second, committed name (hard link) as it is, and says why", () => {
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    ok(runCli(["enable", skilled, "--activation", "auto", "--project", project], { env }));
    linkSync(join(project, ".git", "info", "exclude"), join(project, "exclude.txt"));
    git(project, "add", "exclude.txt");
    git(project, "commit", "-q", "-m", "exclude copy");
    const bytes = readFileSync(join(project, "exclude.txt"));

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(readFileSync(join(project, "exclude.txt")), bytes);
    assert.equal(status(project), "");
    assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(project), ".git", "info", "exclude"))}: .*2 names \\(hard links\\)`));
    assert.equal(existsSync(join(project, ".agents")), false, "the skills are still removed");
  }
});

test("disable keeps skill files and folders that a Git repository created inside the project after enable tracks, and removes the rest", () => {
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    ok(runCli(["enable", skilled, "--activation", "auto", "--project", project], { env }));
    const nested = join(project, ".agents");
    git(nested, "init", "-q");
    git(nested, "add", "skills");
    git(nested, "commit", "-q", "-m", "skills");
    const nestedBefore = projectState(nested);
    assert.equal(status(nested), "");

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.equal(status(nested), "", "the nested worktree stays clean");
    assert.deepEqual(projectState(nested), nestedBefore);
    assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(nested), "skills/skilled-entry/SKILL.md"))}.*tracked by Git`));
    assert.equal(existsSync(join(project, ".claude")), false, "eligible files elsewhere are removed");
  }
});

test("disable keeps a block and created file that a Git repository created inside the project after enable tracks, and removes the rest", () => {
  {
    const env = installedEnv(fakeHome());
    writeFileSync(join(env.T3_BRIDGE_HOME!, "targets.json"), JSON.stringify({ projectInstructionFiles: ["AGENTS.md", "docs/AGENTS.md"] }));
    const project = gitRepo({ "docs/README.md": "docs\n" });
    ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    const nested = join(project, "docs");
    git(nested, "init", "-q");
    git(nested, "add", "AGENTS.md");
    git(nested, "commit", "-q", "-m", "agents");
    const bytes = readFileSync(join(nested, "AGENTS.md"));
    assert.equal(status(nested), "?? README.md\n");

    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(readFileSync(join(nested, "AGENTS.md")), bytes);
    assert.equal(status(nested), "?? README.md\n", "the nested worktree is unchanged");
    assert.match(result.stderr, new RegExp(`${escape(join(realpathSync(nested), "AGENTS.md"))}.*tracked by Git`));
    assert.equal(existsSync(join(project, "AGENTS.md")), false, "the block and file at the project root are removed");
    assert.equal(existsSync(join(project, ".agents")), false);
  }
});

/** Two ways Git cannot answer: no git on PATH, and Git refusing the repository as of dubious ownership. */
const brokenGit = [
  { name: "git missing", extra: () => ({ PATH: tempDir("t3b-nogit-") }), error: /cannot run git.*ENOENT/ },
  { name: "dubious ownership", extra: () => ({ GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }), error: /dubious ownership/ },
];

test("when Git cannot tell whether a project path is tracked, enable and disable change nothing, report the Git error, and can be retried", () => {
  for (const broken of brokenGit) {
    const env = installedEnv(fakeHome());
    const project = gitRepo({ "AGENTS.md": "# team rules\n" });
    const before = projectState(project);
    const brokenEnv = { ...env, ...broken.extra() };

    const enable = runCli(["enable", skilled, "--activation", "always", "--project", project], { env: brokenEnv });
    assert.equal(enable.status, 1, `${broken.name}: ${enable.stdout}${enable.stderr}`);
    assert.match(enable.stderr, broken.error, broken.name);
    assert.deepEqual(projectState(project), before, `${broken.name}: enable changed nothing`);
    assert.equal(status(project), "");
    assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);

    ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    const enabled = projectState(project);
    const disable = runCli(["disable", "skilled"], { env: brokenEnv });
    assert.equal(disable.status, 1, `${broken.name}: ${disable.stdout}${disable.stderr}`);
    assert.match(disable.stderr, broken.error, broken.name);
    assert.deepEqual(projectState(project), enabled, `${broken.name}: disable changed nothing`);
    assert.equal(read(join(project, "AGENTS.md")), "# team rules\n");
    assert.match(ok(runCli(["list"], { env })).stdout, /^skilled\t/m, `${broken.name}: still enabled, so disable can be retried`);

    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before, `${broken.name}: the retry restores the project`);
  }
});

test("a project that Git confirms is in no repository is still used, with Git present or missing", () => {
  for (const withGit of [true, false]) {
    const env = installedEnv(fakeHome());
    const project = tempDir("t3b-plain-");
    writeFileSync(join(project, "AGENTS.md"), "# my rules\n");
    const before = snapshotObject(project);
    const runEnv = withGit ? env : { ...env, PATH: tempDir("t3b-nogit-") };
    ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env: runEnv }));
    assert.ok(read(join(project, "AGENTS.md")).startsWith("# my rules\n\n" + BEGIN));
    assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")));
    ok(runCli(["disable", "skilled"], { env: runEnv }));
    assert.deepEqual(snapshotObject(project), before);
  }
});

test("project instruction files that are two names (hard links) of one file are one target: planned once, skipped once with the reason", () => {
  const env = installedEnv(fakeHome());
  writeFileSync(join(env.T3_BRIDGE_HOME!, "targets.json"), JSON.stringify({ projectInstructionFiles: ["AGENTS.md", "CLAUDE.md"] }));
  const project = gitRepo();
  writeFileSync(join(project, "AGENTS.md"), "rules\n");
  linkSync(join(project, "AGENTS.md"), join(project, "CLAUDE.md"));
  appendFileSync(join(project, ".git", "info", "exclude"), "/AGENTS.md\n/CLAUDE.md\n");
  const before = projectState(project);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
  assert.equal(read(join(project, "AGENTS.md")), "rules\n");
  assert.equal(result.stderr.split("2 names (hard links)").length - 1, 1, `one warning for the one file: ${result.stderr}`);
  assert.ok(existsSync(join(project, ".agents", "skills", "skilled-entry", "SKILL.md")), "the skills are still added");
  assert.equal(status(project), "");
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(projectState(project), before);
});

// The exclude file's exception is a location allowance for real Git metadata only (repair round 4,
// finding 3): an exclude file that resolves elsewhere gets every protection of any other project path.

/** Replaces the repository's exclude file with a symbolic link to `target`, moving its content there. */
function linkExclude(project: string, target: string): void {
  const exclude = join(project, ".git", "info", "exclude");
  writeFileSync(target, readFileSync(exclude));
  rmSync(exclude);
  symlinkSync(target, exclude);
}

test("enable never appends to a Git-tracked file that the exclude file links to; the additions that need it are skipped and reported", () => {
  const env = installedEnv(fakeHome());
  const project = gitRepo();
  linkExclude(project, join(project, "project.ignore"));
  git(project, "add", "project.ignore");
  git(project, "commit", "-q", "-m", "ignore rules");
  const bytes = readFileSync(join(project, "project.ignore"));
  const before = projectState(project);
  assert.equal(status(project), "");

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
  assert.deepEqual(readFileSync(join(project, "project.ignore")), bytes, "the tracked file is unchanged");
  assert.deepEqual(projectState(project), before, "nothing that would need the exclude file was added");
  assert.equal(status(project), "");
  const exclude = escape(join(realpathSync(project), ".git", "info", "exclude"));
  assert.match(result.stderr, new RegExp(`skipped ${exclude}: .*tracked by Git`));
  assert.match(result.stderr, /nothing that it would have to list was added: .*skilled-entry.*AGENTS\.md/);

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(join(project, "project.ignore")), bytes);
  assert.deepEqual(projectState(project), before);
});

test("disable never strips a block from a Git-tracked file that the exclude file came to link to, and says why", () => {
  const env = installedEnv(fakeHome());
  const project = gitRepo();
  ok(runCli(["enable", skilled, "--activation", "auto", "--project", project], { env }));
  linkExclude(project, join(project, "project.ignore"));
  git(project, "add", "project.ignore");
  git(project, "commit", "-q", "-m", "ignore rules");
  const bytes = readFileSync(join(project, "project.ignore"));

  const result = ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(join(project, "project.ignore")), bytes, "the tracked file is unchanged");
  assert.equal(status(project), "");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), ".git", "info", "exclude"))}: .*tracked by Git`));
  assert.equal(existsSync(join(project, ".agents")), false, "the skills are still removed");
});

test("enable never writes through an exclude file that links outside the project and its Git directory", () => {
  const env = installedEnv(fakeHome());
  const other = gitRepo({ "shared.ignore": "# shared\n" });
  const project = gitRepo();
  linkExclude(project, join(other, "outside.ignore"));
  writeFileSync(join(other, "outside.ignore"), "# outside\n");
  const otherBefore = snapshotObject(other);
  const before = projectState(project);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
  assert.deepEqual(snapshotObject(other), otherBefore, "the file outside is unchanged");
  assert.deepEqual(projectState(project), before);
  assert.match(result.stderr, /skipped .*\.git\/info\/exclude: it resolves to .*outside\.ignore, outside the project/);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(snapshotObject(other), otherBefore);
});

test("the exclude file still works in a linked worktree and when it links to another file inside the Git directory", () => {
  {
    const env = installedEnv(fakeHome());
    const main = gitRepo();
    const worktree = join(tempDir("t3b-wt-"), "wt");
    git(main, "worktree", "add", "-q", worktree);
    const mainExclude = join(main, ".git", "info", "exclude");
    const excludeBefore = read(mainExclude);
    const treeBefore = snapshotObject(worktree);

    ok(runCli(["enable", skilled, "--activation", "always", "--project", worktree], { env }));
    assert.match(read(mainExclude), /^\/AGENTS\.md$/m, "the shared exclude file lists the created file");
    assert.match(read(mainExclude), /^\/\.agents\/skills\/skilled-entry\/$/m);
    assert.ok(read(join(worktree, "AGENTS.md")).includes(BEGIN));
    assert.equal(status(worktree), "", "the linked worktree stays clean");
    ok(runCli(["disable", "skilled"], { env }));
    assert.equal(read(mainExclude), excludeBefore);
    assert.deepEqual(snapshotObject(worktree), treeBefore);
  }
  {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    linkExclude(project, join(project, ".git", "info", "exclude.real"));
    const before = projectState(project);
    ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    assert.match(read(join(project, ".git", "info", "exclude.real")), /^\/AGENTS\.md$/m);
    assert.equal(status(project), "");
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before);
  }
});

test("the exclude file of a submodule (a Git directory inside the superproject's .git) still works", () => {
  const env = installedEnv(fakeHome());
  const source = gitRepo();
  const superproject = gitRepo();
  git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
  git(superproject, "commit", "-q", "-m", "submodule");
  const sub = join(superproject, "sub");
  const exclude = join(superproject, ".git", "modules", "sub", "info", "exclude");
  const excludeBefore = read(exclude);
  const treeBefore = snapshotObject(superproject);

  ok(runCli(["enable", skilled, "--activation", "always", "--project", sub], { env }));
  assert.match(read(exclude), /^\/AGENTS\.md$/m);
  assert.equal(status(sub), "");
  assert.equal(status(superproject), "");
  ok(runCli(["disable", "skilled"], { env }));
  assert.equal(read(exclude), excludeBefore);
  assert.deepEqual(snapshotObject(superproject), treeBefore);
});

test("an exclude file in a separate Git directory that another repository tracks is never changed; dependent additions are skipped", () => {
  const env = installedEnv(fakeHome());
  const outer = gitRepo();
  const project = join(tempDir("t3b-sep-"), "project");
  git(outer, "init", "-q", `--separate-git-dir=${join(outer, "gitdata")}`, project);
  git(project, "commit", "-q", "--allow-empty", "-m", "initial");
  git(outer, "add", "-f", "gitdata/info/exclude");
  git(outer, "commit", "-q", "-m", "tracked metadata");
  const exclude = join(outer, "gitdata", "info", "exclude");
  const bytes = readFileSync(exclude);
  const treeBefore = snapshotObject(project);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
  assert.deepEqual(readFileSync(exclude), bytes);
  assert.deepEqual(snapshotObject(project), treeBefore, "nothing that needs the exclude file was added");
  assert.match(result.stderr, /gitdata\/info\/exclude: .*tracked by Git.*nothing that it would have to list was added/);
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(exclude), bytes);
});
