#!/usr/bin/env node
// Spec rule: the core and the examples name no agent or vendor. Agent-specific data lives in config/.
import { spawnSync } from "node:child_process";

const pattern = ["claude", "codex", "anthropic", "openai", "gemini", "antigravity", "grok", "opencode"].join("|");
const result = spawnSync("git", ["grep", "--untracked", "-niE", pattern, "--", "src", "examples"], { encoding: "utf8" });
if (result.status === 0) {
  process.stdout.write(result.stdout);
  console.error("lint:names: agent or vendor names found in src/ or examples/ (see above).");
  process.exit(1);
}
if (result.status !== 1) {
  console.error(result.stderr || "lint:names: git grep failed");
  process.exit(2);
}
console.log("lint:names: no agent or vendor names in src/ or examples/.");
