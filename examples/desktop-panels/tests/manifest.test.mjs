import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Run from the repository root, after `npm run build`.
const plugin = resolve("examples/desktop-panels");

test("the bridge accepts the manifest, which has the id desktop-panels and declares no command and no skill", async t => {
  const home = mkdtempSync(join(tmpdir(), "desktop-panels-manifest-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const check = spawnSync(process.execPath, [resolve("dist/cli.js"), "plugin", "check", plugin], {
    encoding: "utf8", env: { ...process.env, HOME: home, T3_BRIDGE_HOME: join(home, "bridge"), T3CODE_HOME: join(home, "t3") },
  });
  assert.equal(check.status, 0, check.stderr);
  const { loadManifest } = await import(resolve("dist/manifest.js"));
  const manifest = loadManifest(plugin);
  assert.equal(manifest.id, "desktop-panels");
  assert.deepEqual(Object.keys(manifest.commands), []);
  assert.deepEqual(manifest.skills, []);
  assert.deepEqual(Object.keys(manifest.hooks), []);
});
