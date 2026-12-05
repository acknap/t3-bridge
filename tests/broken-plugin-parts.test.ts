import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 3 of repair round 8 (decision 8). A part of one plugin that cannot be read (a skill entry that is a
// dangling or looping link, an unreadable skills folder or manifest, a missing executable) is a validation
// problem of that plugin: `plugin check` names it with its path, and every other enabled plugin keeps working.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** Scaffolded plugins `alpha` and `beta`, both enabled in a fresh HOME. */
function twoEnabled() {
  const parent = tempDir("t3b-plugins-");
  ok(runCli(["plugin", "new", "alpha", "--dir", parent]));
  ok(runCli(["plugin", "new", "beta", "--dir", parent]));
  const env = installedEnv(fakeHome());
  ok(runCli(["enable", join(parent, "alpha")], { env }));
  ok(runCli(["enable", join(parent, "beta")], { env }));
  return { env, alpha: join(parent, "alpha") };
}

/** Each way of breaking one part of `alpha`; returns the text `plugin check` must name. */
const breakages: [string, (alpha: string) => string][] = [
  [
    "a skill entry that is a dangling link (the reported case)",
    (alpha) => {
      symlinkSync("missing", join(alpha, "skills", "old"));
      return join(alpha, "skills", "old");
    },
  ],
  [
    "a skill entry that is a looping link",
    (alpha) => {
      symlinkSync("loop", join(alpha, "skills", "loop"));
      return join(alpha, "skills", "loop");
    },
  ],
  [
    "a skill entry that is a link to a link that leads nowhere",
    (alpha) => {
      symlinkSync("gone", join(alpha, "skills", "hop"));
      symlinkSync("missing", join(alpha, "skills", "gone"));
      return join(alpha, "skills", "hop");
    },
  ],
  [
    "a skills folder that cannot be read",
    (alpha) => {
      chmodSync(join(alpha, "skills"), 0o000);
      return join(alpha, "skills");
    },
  ],
  [
    "a skill folder that cannot be read",
    (alpha) => {
      mkdirSync(join(alpha, "skills", "locked"));
      writeFileSync(join(alpha, "skills", "locked", "SKILL.md"), "---\nname: locked\n---\n");
      chmodSync(join(alpha, "skills", "locked"), 0o000);
      return join(alpha, "skills", "locked");
    },
  ],
  [
    "a manifest that cannot be read",
    (alpha) => {
      chmodSync(join(alpha, "plugin.json"), 0o000);
      return join(alpha, "plugin.json");
    },
  ],
  [
    "a missing executable",
    (alpha) => {
      unlinkSync(join(alpha, "bin", "hello.mjs"));
      return "bin/hello.mjs";
    },
  ],
];

for (const [name, breakAlpha] of breakages) {
  test(`${name} in one enabled plugin: plugin check names it; the other plugin's command still runs`, () => {
    const { env, alpha } = twoEnabled();
    const named = breakAlpha(alpha);
    try {
      const beta = ok(runCli(["call", "beta.hello", '{"name":"Ada"}'], { env }));
      assert.equal(beta.stdout, "Hello, Ada, from the beta plugin.\n");

      const own = runCli(["call", "alpha.hello"], { env });
      assert.equal(own.status, 1, own.stdout);
      assert.match(own.stderr, /command "alpha\.hello" not found in any enabled plugin \(enabled plugins skipped: /);
      assert.ok(own.stderr.includes(named), own.stderr);

      const check = runCli(["plugin", "check", alpha]);
      assert.equal(check.status, 1, check.stdout + check.stderr);
      assert.equal(check.stderr, "", "a problem, not a crash");
      assert.match(check.stdout, /FAILED: \d+ problems? in /);
      assert.ok(check.stdout.includes(named), check.stdout);

      // The other commands that read the configuration keep working too.
      assert.match(ok(runCli(["list"], { env })).stdout, /^beta\t/m);
      ok(runCli(["disable", "alpha"], { env }));
      ok(runCli(["call", "beta.hello"], { env }));
    } finally {
      for (const path of [join(alpha, "skills"), join(alpha, "skills", "locked"), join(alpha, "plugin.json")]) {
        try {
          chmodSync(path, path.endsWith(".json") ? 0o644 : 0o755);
        } catch {
          // not created by this breakage
        }
      }
    }
  });
}

test("a dangling skill entry: plugin check reports it as a problem of the skills folder and also checks the rest", () => {
  const parent = tempDir("t3b-plugins-");
  ok(runCli(["plugin", "new", "alpha", "--dir", parent]));
  const alpha = join(parent, "alpha");
  symlinkSync("missing", join(alpha, "skills", "old"));
  writeFileSync(join(alpha, "plugin.json"), JSON.stringify({ apiVersion: 1, id: "alpha", version: "0.1.0", description: "x", skills: "skills", extra: 1 }));
  const check = runCli(["plugin", "check", alpha]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /error: .*skills: "old" .*leads nowhere/);
  assert.match(check.stdout, /error: .*extra: unknown key/, "the other problems are still found");
});
