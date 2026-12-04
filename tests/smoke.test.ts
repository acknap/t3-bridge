import { test } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "./helpers/cli.ts";

test("--help exits 0 and lists every PR 1 command", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  for (const command of ["install", "uninstall", "enable", "disable", "list", "call", "plugin new", "plugin check"]) {
    assert.match(result.stdout, new RegExp(`^\\s+t3-bridge ${command}\\b`, "m"), `help lists ${command}`);
  }
});

test("an unknown command exits 2 with a usage message", () => {
  const result = runCli(["no-such-command"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown command: no-such-command/);
});
