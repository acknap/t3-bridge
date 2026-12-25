// The bridge's targets for the programs a user runs directly: a command gets them in its request, these programs ask the
// bridge, with the input {"targets": true} of local-sandbox.logins.
import { spawnSync } from "node:child_process";

export function bridgeTargets() {
  const { error, status, stdout, stderr } = spawnSync("t3-bridge", ["call", "local-sandbox.logins", '{"targets": true}'], { encoding: "utf8", timeout: 30_000 });
  if (error) throw new Error(error.code === "ENOENT" ? "t3-bridge is not on PATH" : "t3-bridge: " + error.message);
  if (status !== 0) throw new Error(stderr.trim().split("\n").at(-1) || "t3-bridge ended with exit status " + status);
  return JSON.parse(stdout);
}
