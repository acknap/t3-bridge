import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtures, runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, git, gitRepo, installedEnv } from "./helpers/plugins.ts";
import { Guard } from "../src/guard.ts";

// Repair round 5: one tracked-file rule for every project change. Before each change, every working tree
// whose index can track the path (the nearest repository and every repository enclosing it) is asked;
// the change is made only if every index answers that the path is untracked.

const skilled = join(fixtures, "plugins", "skilled");
const BEGIN = "<!-- BEGIN t3-bridge:skilled -->";
const read = (path: string) => readFileSync(path, "utf8");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const status = (dir: string) => git(dir, "status", "--porcelain", "--untracked-files=all");
const trackedStatus = (dir: string) => git(dir, "status", "--porcelain", "--untracked-files=no");

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** The folder's tree without any `.git` entry (file or folder) at any depth. */
function tree(dir: string): Record<string, string> {
  const out = snapshotObject(dir);
  for (const key of Object.keys(out)) if (/(^|\/)\.git(\/|$)/.test(key)) delete out[key];
  return out;
}

/** Makes the index of the repository at `top` track `rel` with the file's current content, as `git add` would. */
function trackInIndex(top: string, rel: string): void {
  const hash = git(top, "hash-object", "-w", "--", rel).trim();
  git(top, "update-index", "--add", "--cacheinfo", `100644,${hash},${rel}`);
}

type Tracking = "inner" | "outer" | "both" | "neither";
const trackings: Tracking[] = ["inner", "outer", "both", "neither"];
const outerTracks = (t: Tracking) => t === "outer" || t === "both";
const innerTracks = (t: Tracking) => t === "inner" || t === "both";

/**
 * An outer repository with a folder `app` that is a separate repository (the reported case), with
 * `app/AGENTS.md` tracked as `tracking` says. With `deleted`, the tracked file is then deleted from disk.
 */
function nestedProject(tracking: Tracking, deleted = false): { outer: string; app: string } {
  const outer = gitRepo();
  const app = join(outer, "app");
  mkdirSync(app);
  writeFileSync(join(app, "AGENTS.md"), "# app rules\n");
  if (outerTracks(tracking)) {
    git(outer, "add", "app/AGENTS.md");
    git(outer, "commit", "-q", "-m", "app rules");
  }
  git(app, "init", "-q");
  if (innerTracks(tracking)) {
    git(app, "add", "AGENTS.md");
    git(app, "commit", "-q", "-m", "app rules");
  }
  if (deleted) rmSync(join(app, "AGENTS.md"));
  return { outer, app };
}

test("the reported case: enable never edits an instruction file that an enclosing repository tracks, and says why", () => {
  const env = installedEnv(fakeHome());
  const { outer, app } = nestedProject("outer");
  const bytes = readFileSync(join(app, "AGENTS.md"));
  const outerBefore = status(outer);
  const before = tree(app);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
  assert.deepEqual(readFileSync(join(app, "AGENTS.md")), bytes, "the file the outer repository tracks is unchanged");
  assert.equal(trackedStatus(outer), "", "nothing the outer repository tracks changed");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "AGENTS.md"))}: .*tracked by Git in ${escape(realpathSync(outer))}`));
  assert.ok(existsSync(join(app, ".agents/skills/skilled-entry/SKILL.md")), "the other targets are still used");
  assert.equal(status(app), "?? AGENTS.md\n", "the project's own status is unchanged");

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(tree(app), before);
  assert.equal(status(outer), outerBefore);
});

test("enable on an existing instruction file: inner-only, outer-only, both and neither index tracking", () => {
  for (const tracking of trackings) {
    const env = installedEnv(fakeHome());
    const { outer, app } = nestedProject(tracking);
    const bytes = readFileSync(join(app, "AGENTS.md"));
    const before = tree(app);
    const outerBefore = status(outer);
    const appBefore = status(app);

    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
    if (tracking === "neither") {
      assert.ok(read(join(app, "AGENTS.md")).startsWith("# app rules\n\n" + BEGIN), tracking);
    } else {
      assert.deepEqual(readFileSync(join(app, "AGENTS.md")), bytes, tracking);
      assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "AGENTS.md"))}: .*tracked by Git`), tracking);
      assert.equal(trackedStatus(outer), "", tracking);
      assert.equal(trackedStatus(app), "", tracking);
    }
    assert.equal(status(app), appBefore, `${tracking}: the project's status is unchanged`);
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(tree(app), before, tracking);
    assert.equal(status(outer), outerBefore, tracking);
  }
});

test("enable never creates an instruction file that an index tracks as deleted: inner-only, outer-only, both and neither", () => {
  for (const tracking of trackings) {
    const env = installedEnv(fakeHome());
    const { outer, app } = nestedProject(tracking, true);
    const before = tree(app);
    const outerBefore = status(outer);
    const appBefore = status(app);

    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
    if (tracking === "neither") {
      assert.ok(read(join(app, "AGENTS.md")).startsWith(BEGIN), tracking);
      assert.equal(status(app), appBefore, tracking);
    } else {
      assert.equal(existsSync(join(app, "AGENTS.md")), false, `${tracking}: the deleted tracked file is not created again`);
      assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "AGENTS.md"))}: .*tracked by Git`), tracking);
      assert.equal(trackedStatus(outer), outerTracks(tracking) ? " D app/AGENTS.md\n" : "", tracking);
      assert.equal(status(app), appBefore, tracking);
    }
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(tree(app), before, tracking);
    assert.equal(status(outer), outerBefore, tracking);
  }
});

test("disable keeps what any index began tracking after enable (file, block, skill file, folder with a tracked descendant): inner-only, outer-only, both and neither", () => {
  for (const tracking of trackings) {
    const env = installedEnv(fakeHome());
    const outer = gitRepo();
    const app = join(outer, "app");
    mkdirSync(app);
    git(app, "init", "-q");
    const before = tree(app);
    ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
    const paths = ["AGENTS.md", ".agents/skills/skilled-entry/SKILL.md", ".agents/skills/skilled-entry/references/details.md"];
    if (innerTracks(tracking)) for (const rel of paths) trackInIndex(app, rel);
    if (outerTracks(tracking)) for (const rel of paths) trackInIndex(outer, `app/${rel}`);
    // The tracked file below `references` is deleted, so that folder becomes empty: only a tracked descendant keeps it.
    rmSync(join(app, paths[2]!));
    const kept = { agents: readFileSync(join(app, "AGENTS.md")), skill: readFileSync(join(app, paths[1]!)) };
    const outerBefore = trackedStatus(outer);
    const appBefore = trackedStatus(app);

    const result = ok(runCli(["disable", "skilled"], { env }));
    if (tracking === "neither") {
      assert.deepEqual(tree(app), before, tracking);
      continue;
    }
    const real = realpathSync(app);
    assert.ok(existsSync(join(app, "AGENTS.md")), `${tracking}: the tracked instruction file is not deleted`);
    assert.deepEqual(readFileSync(join(app, "AGENTS.md")), kept.agents, `${tracking}: the tracked file keeps its block`);
    assert.deepEqual(readFileSync(join(app, paths[1]!)), kept.skill, `${tracking}: the tracked skill file is kept`);
    assert.ok(existsSync(join(app, ".agents/skills/skilled-entry/references")), `${tracking}: a folder with a tracked descendant is kept`);
    for (const rel of ["AGENTS.md", paths[1]!, ".agents/skills/skilled-entry/references"]) {
      assert.match(result.stderr, new RegExp(`${escape(join(real, rel))}.*tracked by Git`), `${tracking}: ${rel}`);
    }
    assert.equal(existsSync(join(app, ".claude")), false, `${tracking}: untracked additions are still removed`);
    assert.equal(existsSync(join(app, ".agents/skills/skilled-extra")), false, tracking);
    assert.equal(trackedStatus(outer), outerBefore, `${tracking}: nothing the outer index tracks changed`);
    assert.equal(trackedStatus(app), appBefore, `${tracking}: nothing the inner index tracks changed`);
  }
});

test("the guard answers for every index that can track the path, for each kind of change", () => {
  for (const tracking of trackings) {
    const { app } = nestedProject(tracking);
    mkdirSync(join(app, "folder"));
    writeFileSync(join(app, "folder", "file.md"), "x\n");
    if (innerTracks(tracking)) trackInIndex(app, "folder/file.md");
    if (outerTracks(tracking)) trackInIndex(join(app, ".."), "app/folder/file.md");
    const guard = new Guard(process.env);
    const cases: [string, "create" | "append" | "strip" | "remove", "instruction" | "skill"][] = [
      ["AGENTS.md", "append", "instruction"],
      ["AGENTS.md", "strip", "instruction"],
      ["AGENTS.md", "remove", "instruction"],
      ["folder", "remove", "skill"],
      ["folder/file.md", "remove", "skill"],
      ["folder/file.md", "create", "skill"],
    ];
    for (const [rel, change, purpose] of cases) {
      const reason = guard.refuse(app, join(app, rel), change, purpose);
      if (tracking === "neither") assert.equal(reason, undefined, `${tracking} ${change} ${rel}`);
      else assert.match(reason ?? "", /tracked by Git/, `${tracking} ${change} ${rel}`);
    }
  }
});

test("a repository two levels up that tracks the file is asked too", () => {
  const env = installedEnv(fakeHome());
  const grand = gitRepo({ "o/app/AGENTS.md": "# grand rules\n" });
  const middle = join(grand, "o");
  git(middle, "init", "-q");
  const app = join(middle, "app");
  const before = tree(app);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
  assert.equal(read(join(app, "AGENTS.md")), "# grand rules\n");
  assert.equal(trackedStatus(grand), "");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "AGENTS.md"))}: .*tracked by Git in ${escape(realpathSync(grand))}`));
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(tree(app), before);
});

test("a symbolic link to a file that an enclosing repository tracks is skipped; so is a hard link to one", () => {
  {
    const env = installedEnv(fakeHome());
    const outer = gitRepo({ "app/docs/AGENTS.md": "# docs rules\n" });
    const app = join(outer, "app");
    git(app, "init", "-q");
    symlinkSync(join("docs", "AGENTS.md"), join(app, "AGENTS.md"));
    const before = tree(app);
    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
    assert.equal(read(join(app, "docs", "AGENTS.md")), "# docs rules\n");
    assert.equal(trackedStatus(outer), "");
    // The target is planned under the name it resolves to (one name per file), so the warning names that.
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "docs", "AGENTS.md"))}: .*tracked by Git in ${escape(realpathSync(outer))}`));
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(tree(app), before);
  }
  {
    const env = installedEnv(fakeHome());
    const outer = gitRepo({ "app/policy.md": "# policy\n" });
    const app = join(outer, "app");
    git(app, "init", "-q");
    linkSync(join(app, "policy.md"), join(app, "AGENTS.md"));
    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", app], { env }));
    assert.equal(read(join(app, "policy.md")), "# policy\n");
    assert.equal(trackedStatus(outer), "");
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(app), "AGENTS.md"))}: `));
    ok(runCli(["disable", "skilled"], { env }));
    assert.equal(read(join(app, "AGENTS.md")), "# policy\n");
  }
});

test("a linked worktree inside a repository that tracks its instruction file: skipped, the shared exclude file still maintained", () => {
  const env = installedEnv(fakeHome());
  const main = gitRepo();
  const outer = gitRepo();
  const worktree = join(outer, "wt");
  git(main, "worktree", "add", "-q", worktree);
  writeFileSync(join(worktree, "AGENTS.md"), "# wt rules\n");
  trackInIndex(outer, "wt/AGENTS.md");
  git(outer, "commit", "-q", "-m", "wt rules");
  const mainExclude = join(main, ".git", "info", "exclude");
  const excludeBefore = read(mainExclude);
  const before = tree(worktree);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", worktree], { env }));
  assert.equal(read(join(worktree, "AGENTS.md")), "# wt rules\n");
  assert.equal(trackedStatus(outer), "");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(worktree), "AGENTS.md"))}: .*tracked by Git in ${escape(realpathSync(outer))}`));
  assert.match(read(mainExclude), /^\/\.agents\/skills\/skilled-entry\/$/m);
  ok(runCli(["disable", "skilled"], { env }));
  assert.equal(read(mainExclude), excludeBefore);
  assert.deepEqual(tree(worktree), before);
});

test("a submodule's own index tracking the instruction file is respected; the superproject stays unchanged", () => {
  const env = installedEnv(fakeHome());
  const source = gitRepo({ "AGENTS.md": "# sub rules\n" });
  const superproject = gitRepo();
  git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
  git(superproject, "commit", "-q", "-m", "submodule");
  const sub = join(superproject, "sub");
  const before = tree(superproject);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", sub], { env }));
  assert.equal(read(join(sub, "AGENTS.md")), "# sub rules\n");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(sub), "AGENTS.md"))}: .*tracked by Git`));
  assert.ok(existsSync(join(sub, ".agents/skills/skilled-entry/SKILL.md")));
  assert.equal(status(sub), "");
  assert.equal(status(superproject), "");
  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(tree(superproject), before);
});

/** Makes Git fail in `outer` (its `.git` names a Git directory that does not exist); returns how to undo it. */
function breakRepository(outer: string): () => void {
  renameSync(join(outer, ".git"), join(outer, ".git-real"));
  writeFileSync(join(outer, ".git"), `gitdir: ${join(outer, "missing-git-dir")}\n`);
  return () => {
    rmSync(join(outer, ".git"));
    renameSync(join(outer, ".git-real"), join(outer, ".git"));
  };
}

test("when Git cannot answer for an enclosing repository, enable and disable change nothing, report it, and can be retried", () => {
  const env = installedEnv(fakeHome());
  const outer = gitRepo();
  const app = join(outer, "app");
  mkdirSync(app);
  writeFileSync(join(app, "AGENTS.md"), "# app rules\n");
  git(app, "init", "-q");
  const before = tree(app);

  let repair = breakRepository(outer);
  const enable = runCli(["enable", skilled, "--activation", "always", "--project", app], { env });
  assert.equal(enable.status, 1, `${enable.stdout}${enable.stderr}`);
  assert.match(enable.stderr, /not a git repository: .*missing-git-dir/);
  assert.deepEqual(tree(app), before, "enable changed nothing");
  assert.match(ok(runCli(["list"], { env })).stdout, /^No plugins enabled\.$/m);
  repair();

  // A second project elsewhere, whose paths are removed first (newest first): Git is asked about every
  // path of the plugin before anything is removed.
  const other = gitRepo();
  const otherBefore = tree(other);
  ok(runCli(["enable", skilled, "--activation", "always", "--project", app, "--project", other], { env }));
  const enabled = tree(app);
  const otherEnabled = tree(other);
  repair = breakRepository(outer);
  const disable = runCli(["disable", "skilled"], { env });
  assert.equal(disable.status, 1, `${disable.stdout}${disable.stderr}`);
  assert.match(disable.stderr, /not a git repository: .*missing-git-dir/);
  assert.deepEqual(tree(app), enabled, "disable changed nothing");
  assert.deepEqual(tree(other), otherEnabled, "disable changed nothing in the other project either");
  assert.match(ok(runCli(["list"], { env })).stdout, /^skilled\t/m, "still enabled, so disable can be retried");
  repair();

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(tree(app), before);
  assert.deepEqual(tree(other), otherBefore);
});

test("rollback after a failed enable keeps the file an enclosing repository tracks and restores the rest", () => {
  const env = installedEnv(fakeHome());
  const { outer, app } = nestedProject("outer");
  writeFileSync(join(app, ".gitignore"), "!/.agents/skills/skilled-entry/\n");
  git(app, "add", ".gitignore");
  git(app, "commit", "-q", "-m", "rules");
  const bytes = readFileSync(join(app, "AGENTS.md"));
  const before = tree(app);
  const exclude = read(join(app, ".git", "info", "exclude"));
  const stateBefore = snapshotObject(env.T3_BRIDGE_HOME!);

  const result = runCli(["enable", skilled, "--activation", "always", "--project", app], { env });
  assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /would show in git status/);
  assert.deepEqual(readFileSync(join(app, "AGENTS.md")), bytes);
  assert.deepEqual(tree(app), before, "everything enable added is removed again");
  assert.equal(read(join(app, ".git", "info", "exclude")), exclude);
  assert.equal(trackedStatus(outer), "");
  assert.deepEqual(snapshotObject(env.T3_BRIDGE_HOME!), stateBefore);
});

// Repair round 5, finding 2: the location allowance for Git metadata belongs to exclude-file maintenance
// only. Instruction files and skill folders must resolve inside the selected project on their own.

/** A main repository and a linked worktree of it; returns both and the shared exclude file. */
function linkedWorktree(): { main: string; worktree: string; exclude: string } {
  const main = gitRepo();
  const worktree = join(tempDir("t3b-wt-"), "wt");
  git(main, "worktree", "add", "-q", worktree);
  return { main, worktree, exclude: join(main, ".git", "info", "exclude") };
}

test("the reported case: in a linked worktree, an instruction file linking into the common Git directory is skipped, not written", () => {
  const env = installedEnv(fakeHome());
  const { main, worktree, exclude } = linkedWorktree();
  const notes = join(main, ".git", "agent-notes.md");
  writeFileSync(notes, "# notes\n");
  symlinkSync(notes, join(worktree, "AGENTS.md"));
  const notesBytes = readFileSync(notes);
  const excludeBefore = read(exclude);
  const before = tree(worktree);
  const statusBefore = status(worktree);

  const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", worktree], { env }));
  assert.deepEqual(readFileSync(notes), notesBytes, "the file in the Git directory is byte-identical");
  assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(worktree), "AGENTS.md"))}: it resolves to ${escape(realpathSync(notes))}, outside the project`));
  assert.doesNotMatch(result.stdout, /added the skilled block to .*agent-notes\.md/);
  assert.ok(existsSync(join(worktree, ".agents/skills/skilled-entry/SKILL.md")), "valid targets are enabled");
  assert.match(read(exclude), /^\/\.agents\/skills\/skilled-entry\/$/m, "exclude maintenance still works");
  assert.equal(status(worktree), statusBefore);

  ok(runCli(["disable", "skilled"], { env }));
  assert.deepEqual(readFileSync(notes), notesBytes);
  assert.equal(read(exclude), excludeBefore);
  assert.deepEqual(tree(worktree), before);
});

test("instruction files and skill folders that resolve into a Git directory are skipped, in a linked worktree and in a main worktree", () => {
  for (const linked of [true, false]) {
    const env = installedEnv(fakeHome());
    const { main, worktree, exclude } = linked ? linkedWorktree() : { main: gitRepo(), worktree: "", exclude: "" };
    const project = linked ? worktree : main;
    const excludeFile = linked ? exclude : join(main, ".git", "info", "exclude");
    const store = join(main, ".git", "skill-store");
    mkdirSync(store);
    // The instruction file links to the exclude file itself; the skill folder links to a folder in the Git directory.
    symlinkSync(excludeFile, join(project, "AGENTS.md"));
    mkdirSync(join(project, ".claude"));
    symlinkSync(store, join(project, ".claude", "skills"));
    const gitDirBefore = snapshotObject(join(main, ".git"));
    const before = tree(project);

    const result = ok(runCli(["enable", skilled, "--activation", "always", "--project", project], { env }));
    const name = linked ? "linked worktree" : "main worktree";
    assert.doesNotMatch(read(excludeFile), /<!-- BEGIN t3-bridge/, `${name}: no instruction block in the exclude file`);
    assert.deepEqual(snapshotObject(store), {}, `${name}: nothing copied into the Git directory`);
    for (const rel of ["AGENTS.md", ".claude/skills"]) {
      assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(project), rel))}: it resolves to .*\\.git`), `${name}: ${rel}`);
    }
    assert.ok(existsSync(join(project, ".agents/skills/skilled-entry/SKILL.md")), `${name}: valid targets are enabled`);
    assert.match(read(excludeFile), /^\/\.agents\/skills\/skilled-entry\/$/m, `${name}: exclude maintenance still works`);

    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(snapshotObject(join(main, ".git")), gitDirBefore, name);
    assert.deepEqual(tree(project), before, name);
  }
});

test("in a linked worktree, exclude maintenance still creates and removes a missing info folder, also when enable is undone", () => {
  {
    const env = installedEnv(fakeHome());
    const { main, worktree } = linkedWorktree();
    rmSync(join(main, ".git", "info"), { recursive: true });
    const gitDirBefore = snapshotObject(join(main, ".git"));
    const before = tree(worktree);
    ok(runCli(["enable", skilled, "--activation", "always", "--project", worktree], { env }));
    assert.match(read(join(main, ".git", "info", "exclude")), /^\/AGENTS\.md$/m);
    assert.equal(status(worktree), "");
    const result = ok(runCli(["disable", "skilled"], { env }));
    assert.equal(result.stderr, "", "nothing is kept");
    assert.deepEqual(snapshotObject(join(main, ".git")), gitDirBefore);
    assert.deepEqual(tree(worktree), before);
  }
  {
    const env = installedEnv(fakeHome());
    const { main, worktree, exclude } = linkedWorktree();
    writeFileSync(join(worktree, ".gitignore"), "!/AGENTS.md\n");
    const excludeBefore = read(exclude);
    const before = tree(worktree);
    const result = runCli(["enable", skilled, "--activation", "always", "--project", worktree], { env });
    assert.equal(result.status, 1, `${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /would show in git status/);
    assert.doesNotMatch(result.stderr, /undoing what enable added/, "rollback kept nothing");
    assert.equal(read(exclude), excludeBefore, "rollback removed the exclude block");
    assert.deepEqual(tree(worktree), before);
    assert.ok(existsSync(join(main, ".git")));
  }
});

// Repair round 5, finding 3: each target is checked for eligibility in its own project, then the eligible
// additions are merged by plugin and file system destination across the whole enable request.

const count = (text: string, part: string) => text.split(part).length - 1;
const ledgerEntries = (env: Record<string, string>) =>
  (JSON.parse(read(join(env.T3_BRIDGE_HOME!, "ledger.json"))) as { entries: { kind: string; path: string; purpose?: string }[] }).entries;

/** The project's tree (without .git), its status and its exclude file. */
function projectState(project: string) {
  return { tree: tree(project), status: status(project), exclude: read(join(project, ".git", "info", "exclude")) };
}

test("the reported case: two selected projects sharing an instruction file (a symbolic link) get one block, in both orders", () => {
  for (const reversed of [false, true]) {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    const sub = join(project, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "AGENTS.md"), "# sub rules\n");
    symlinkSync(join("sub", "AGENTS.md"), join(project, "AGENTS.md"));
    const before = projectState(project);
    const projects = reversed ? [sub, project] : [project, sub];

    const result = ok(runCli(["enable", skilled, "--activation", "always", ...projects.flatMap((p) => ["--project", p])], { env }));
    const order = reversed ? "sub first" : "project first";
    assert.equal(count(read(join(sub, "AGENTS.md")), BEGIN), 1, `${order}: one marker`);
    assert.equal(count(result.stdout, "added the skilled block to "), 2, `${order}: one instruction block and one exclude block: ${result.stdout}`);
    assert.equal(count(result.stdout, `added the skilled block to ${join(realpathSync(sub), "AGENTS.md")}`), 1, order);
    const blocks = ledgerEntries(env).filter((entry) => entry.kind === "block" && entry.purpose === "instruction");
    assert.equal(blocks.length, 1, `${order}: one append recorded in the ledger`);
    assert.equal(status(project), before.status, order);

    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before, `${order}: byte-identical after disable`);
  }
});

test("a target that is not eligible in one project but is in another is added once, for the project where it is eligible", () => {
  for (const reversed of [false, true]) {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    const sub = join(project, "sub");
    mkdirSync(sub);
    writeFileSync(join(project, "AGENTS.md"), "# project rules\n");
    symlinkSync(join("..", "AGENTS.md"), join(sub, "AGENTS.md"));
    const before = projectState(project);
    const projects = reversed ? [sub, project] : [project, sub];

    const result = ok(runCli(["enable", skilled, "--activation", "always", ...projects.flatMap((p) => ["--project", p])], { env }));
    const order = reversed ? "sub first" : "project first";
    assert.equal(count(read(join(project, "AGENTS.md")), BEGIN), 1, order);
    assert.match(result.stderr, new RegExp(`skipped ${escape(join(realpathSync(sub), "AGENTS.md"))}: .*outside the project`), order);
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before, order);
  }
});

test("two selected projects sharing a skill folder (a symbolic link) get each skill once, in both orders", () => {
  for (const reversed of [false, true]) {
    const env = installedEnv(fakeHome());
    const project = gitRepo();
    const sub = join(project, "sub");
    mkdirSync(sub);
    // The project's .agents is a link to the subproject's, so the folder is inside both projects.
    mkdirSync(join(sub, ".agents"));
    symlinkSync(join("sub", ".agents"), join(project, ".agents"));
    const before = projectState(project);
    const projects = reversed ? [sub, project] : [project, sub];

    const result = ok(runCli(["enable", skilled, "--activation", "auto", ...projects.flatMap((p) => ["--project", p])], { env }));
    const order = reversed ? "sub first" : "project first";
    assert.equal(count(result.stdout, `added skill skilled-entry to ${join(realpathSync(sub), ".agents", "skills")}\n`), 1, `${order}: ${result.stdout}`);
    assert.equal(count(result.stdout, "added skill skilled-entry to "), 3, `${order}: .agents once, .claude/skills of each project`);
    assert.ok(existsSync(join(sub, ".agents/skills/skilled-entry/SKILL.md")), order);
    assert.equal(status(project), before.status, order);
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before, order);
  }
});

test("two selected projects in one repository get one exclude block, with each path once, in both orders", () => {
  for (const reversed of [false, true]) {
    const env = installedEnv(fakeHome());
    const project = gitRepo({ "sub/README.md": "sub\n" });
    const sub = join(project, "sub");
    const before = projectState(project);
    const projects = reversed ? [sub, project] : [project, sub];

    ok(runCli(["enable", skilled, "--activation", "always", ...projects.flatMap((p) => ["--project", p])], { env }));
    const order = reversed ? "sub first" : "project first";
    const exclude = read(join(project, ".git", "info", "exclude"));
    assert.equal(count(exclude, "# BEGIN t3-bridge:skilled"), 1, `${order}: ${exclude}`);
    const lines = exclude.split("\n").filter((line) => line.startsWith("/"));
    assert.deepEqual(lines, [...new Set(lines)], `${order}: each path once`);
    for (const path of ["/AGENTS.md", "/sub/AGENTS.md", "/.agents/skills/skilled-entry/", "/sub/.claude/skills/skilled-extra/"]) {
      assert.ok(lines.includes(path), `${order}: ${path}`);
    }
    assert.equal(ledgerEntries(env).filter((entry) => entry.purpose === "exclude").length, 1, `${order}: one exclude append recorded`);
    assert.equal(status(project), "", order);
    ok(runCli(["disable", "skilled"], { env }));
    assert.deepEqual(projectState(project), before, order);
  }
});

test("the main worktree and a linked worktree selected together share one exclude file: one block, each line once, both clean", () => {
  const env = installedEnv(fakeHome());
  const { main, worktree, exclude } = linkedWorktree();
  const excludeBefore = read(exclude);
  const mainBefore = tree(main);
  const worktreeBefore = tree(worktree);

  ok(runCli(["enable", skilled, "--activation", "always", "--project", main, "--project", worktree], { env }));
  const text = read(exclude);
  assert.equal(count(text, "# BEGIN t3-bridge:skilled"), 1, text);
  const lines = text.split("\n").filter((line) => line.startsWith("/"));
  assert.deepEqual(lines, [...new Set(lines)], "each line once");
  assert.ok(read(join(main, "AGENTS.md")).startsWith(BEGIN));
  assert.ok(read(join(worktree, "AGENTS.md")).startsWith(BEGIN));
  assert.equal(status(main), "");
  assert.equal(status(worktree), "");

  ok(runCli(["disable", "skilled"], { env }));
  assert.equal(read(exclude), excludeBefore);
  assert.deepEqual(tree(main), mainBefore);
  assert.deepEqual(tree(worktree), worktreeBefore);
});
