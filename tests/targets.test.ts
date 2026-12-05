import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { expandPath, globalLocations, loadTargets, projectLocations } from "../src/targets.ts";
import { sandbox } from "./helpers.ts";

test("default targets load and expand ~ and ${VAR:-fallback}", () => {
  const { home, env } = sandbox();
  const targets = loadTargets(env);
  assert.ok(targets.skillFolders.length >= 1);
  const global = globalLocations(targets, env);
  for (const path of [...global.skillFolders, ...global.instructionFiles]) assert.ok(path.startsWith(home), path);

  assert.equal(expandPath("${CODEX_HOME:-~/.agent-home}/AGENTS.md", env), join(home, ".agent-home", "AGENTS.md"));
  assert.equal(expandPath("${CODEX_HOME:-~/.agent-home}/AGENTS.md", { ...env, CODEX_HOME: "/opt/x" }), "/opt/x/AGENTS.md");
  assert.equal(expandPath("~", env), home);
});

test("$T3_BRIDGE_HOME/targets.json overrides keys", () => {
  const { bridgeHome, env } = sandbox();
  mkdirSync(bridgeHome, { recursive: true });
  writeFileSync(join(bridgeHome, "targets.json"), JSON.stringify({ skillFolders: ["~/custom/skills"] }));
  const targets = loadTargets(env);
  assert.deepEqual(targets.skillFolders, ["~/custom/skills"]);
  assert.ok(targets.instructionFiles.length > 0, "other keys keep their defaults");
  assert.deepEqual(projectLocations(targets, "/repo", env).skillFolders.length, targets.projectSkillFolders.length);
});

test("an unknown key in targets.json is an error", () => {
  const { bridgeHome, env } = sandbox();
  mkdirSync(bridgeHome, { recursive: true });
  writeFileSync(join(bridgeHome, "targets.json"), JSON.stringify({ skilFolders: [] }));
  assert.throws(() => loadTargets(env), /unknown key "skilFolders"/);
});
