// What the plugin asks the bridge for besides its requests.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { isText, readJson } from "./common.mjs";

/**
 * How the user creates a GitHub token, {hint, url}: the guidance in the bridge's default targets file, which lies beside
 * the CLI that T3_BRIDGE_CLI names. A request does not carry it. Undefined when the bridge has none.
 */
export function githubGuidance() {
  let guidance;
  try { guidance = readJson(join(dirname(process.env.T3_BRIDGE_CLI), "..", "config", "targets.default.json")).githubToken; } catch {}
  return isText(guidance?.hint) && isText(guidance.url) ? { hint: guidance.hint, url: guidance.url } : undefined;
}

/**
 * {targets, githubToken} for the programs a user runs directly: a command has the bridge's targets in its request, these
 * programs ask the bridge, with the input {"targets": true} of local-sandbox.logins.
 */
export function askBridge() {
  const { error, status, stdout, stderr } = spawnSync("t3-bridge", ["call", "local-sandbox.logins", '{"targets": true}'], { encoding: "utf8", timeout: 30_000 });
  if (error) throw new Error(error.code === "ENOENT" ? "t3-bridge is not on PATH" : "t3-bridge: " + error.message);
  if (status !== 0) throw new Error(stderr.trim().split("\n").at(-1) || "t3-bridge ended with exit status " + status);
  return JSON.parse(stdout);
}
