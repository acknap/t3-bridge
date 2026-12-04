import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandPath, loadTargets, TargetsError } from "../src/targets.ts";
import { repoRoot, tempDir } from "./helpers/cli.ts";

test("the default targets file holds the two lists of user-level targets", () => {
  const defaults = JSON.parse(readFileSync(join(repoRoot, "config", "targets.default.json"), "utf8"));
  assert.deepEqual(defaults, {
    skillFolders: ["~/.agents/skills", "~/.claude/skills"],
    instructionFiles: ["~/.claude/CLAUDE.md", "${CODEX_HOME:-~/.codex}/AGENTS.md"],
  });
});

test("defaults load and expand ~ and ${VAR:-default} with the given environment", () => {
  const home = tempDir("t3b-home-");
  const targets = loadTargets({ HOME: home });
  assert.deepEqual(targets, {
    skillFolders: [join(home, ".agents/skills"), join(home, ".claude/skills")],
    instructionFiles: [join(home, ".claude/CLAUDE.md"), join(home, ".codex/AGENTS.md")],
  });
});

test("a set variable replaces its default", () => {
  const home = tempDir("t3b-home-");
  const targets = loadTargets({ HOME: home, CODEX_HOME: "/opt/agent-home" });
  assert.deepEqual(targets.instructionFiles, [join(home, ".claude/CLAUDE.md"), "/opt/agent-home/AGENTS.md"]);
});

test("expandPath handles ~, ${VAR}, ${VAR:-default} and an empty variable", () => {
  const env = { HOME: "/h", A: "/a", EMPTY: "" };
  assert.equal(expandPath("~", env), "/h");
  assert.equal(expandPath("~/x", env), "/h/x");
  assert.equal(expandPath("${A}/x", env), "/a/x");
  assert.equal(expandPath("${A:-~/d}/x", env), "/a/x");
  assert.equal(expandPath("${UNSET:-~/d}/x", env), "/h/d/x");
  assert.equal(expandPath("${EMPTY:-~/d}/x", env), "/h/d/x");
  assert.throws(() => expandPath("${UNSET}/x", env), /UNSET is not set/);
});

test("$T3_BRIDGE_HOME/targets.json overrides the keys it sets", () => {
  const home = tempDir("t3b-home-");
  const bridgeHome = join(home, "state");
  mkdirSync(bridgeHome);
  writeFileSync(join(bridgeHome, "targets.json"), JSON.stringify({ skillFolders: ["~/skills-a"] }));
  const targets = loadTargets({ HOME: home, T3_BRIDGE_HOME: bridgeHome });
  assert.deepEqual(targets.skillFolders, [join(home, "skills-a")]);
  assert.deepEqual(targets.instructionFiles, [join(home, ".claude/CLAUDE.md"), join(home, ".codex/AGENTS.md")]);
});

test("invalid targets are rejected with the file and key named", () => {
  const home = tempDir("t3b-home-");
  const write = (value: unknown) => writeFileSync(join(home, "targets.json"), JSON.stringify(value));
  const env = { HOME: home, T3_BRIDGE_HOME: home };
  write({ skillFolder: [] });
  assert.throws(() => loadTargets(env), (e: unknown) => e instanceof TargetsError && /targets\.json: skillFolder: unknown key/.test(e.message));
  write({ skillFolders: "x" });
  assert.throws(() => loadTargets(env), /skillFolders: must be a list of strings/);
  write({ skillFolders: ["relative/path"] });
  assert.throws(() => loadTargets(env), /skillFolders: "relative\/path" must expand to an absolute path/);
  // Project targets were removed with project scope (spec v8); a targets.json that still sets them is refused.
  write({ projectSkillFolders: [".agents/skills"] });
  assert.throws(() => loadTargets(env), /targets\.json: projectSkillFolders: unknown key/);
  write({ projectInstructionFiles: ["AGENTS.md"] });
  assert.throws(() => loadTargets(env), /targets\.json: projectInstructionFiles: unknown key/);
});

test("expandPath reads only variables the environment holds, also for prototype names", () => {
  const env = { HOME: "/h" };
  assert.throws(() => expandPath("${constructor}/x", env), /variable constructor is not set/);
  assert.equal(expandPath("${toString:-/d}/x", env), "/d/x");
  assert.equal(expandPath("${constructor}/x", { HOME: "/h", constructor: "/c" }), "/c/x");
});
