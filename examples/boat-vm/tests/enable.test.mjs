import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Run from the repository root, after `npm run build`.
const cli = resolve("dist/cli.js");
const plugin = resolve("examples/boat-vm");
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));

/** A temporary HOME and bridge home, and `call`, which runs the bridge CLI there and checks its exit code. */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "boat-vm-enable-test-"));
  const home = join(root, "home");
  const state = join(home, "bridge");
  mkdirSync(home);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  // T3CODE_HOME too: `disable` edits the settings of the T3 it names, which must never be this machine's.
  const env = { ...process.env, HOME: home, T3_BRIDGE_HOME: state, T3CODE_HOME: join(home, ".t3") };
  delete env.T3_BRIDGE_TIMEOUT_MS;
  delete env.T3_BRIDGE_MCP_TOKEN;
  // The variables the default targets expand, as this machine sets them: unset, so every default path lies under the
  // test's home folder.
  for (const [, name] of readFileSync(resolve("config/targets.default.json"), "utf8").matchAll(/\$\{([A-Z_][A-Z0-9_]*):-/g)) {
    if (env[name] === process.env[name]) delete env[name];
  }
  const call = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8", env: { ...env, ...options.env }, cwd: options.cwd, input: options.input, timeout: 15_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, options.code ?? 0, result.stderr);
    return result;
  };
  return { root, home, state, env, call };
}

/** Every file and folder under `root`, with each file's contents. */
function snapshot(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length), entry.isDirectory() ? null : readFileSync(path).toString("base64")];
  }).sort();
}

test("boat-vm passes plugin check, and enable boat-vm by name installs its skill and block, which disable removes", t => {
  const { root, home, state, call } = setup(t);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const instructions = [join(home, ".agentrc", "INSTRUCTIONS.md"), join(home, ".other", "RULES.md")];
  call(["plugin", "check", plugin]);
  call(["install"]);
  writeJson(join(state, "targets.json"), { skillFolders: ["~/.agentrc/skills", "~/.other/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md", "~/.other/RULES.md"] });
  const before = snapshot(home).filter(([file]) => !file.startsWith("/bridge"));
  assert.equal(call(["enable", "boat-vm"], { cwd: elsewhere }).stdout, "Enabled boat-vm\n");
  const copy = join(state, "plugins", "boat-vm");
  assert.deepEqual(snapshot(copy), snapshot(plugin));
  assert.equal(call(["list"]).stdout, "boat-vm\talways\tenabled\t" + copy + "\n");
  for (const folder of [join(home, ".agentrc", "skills"), join(home, ".other", "skills")]) {
    assert.ok(existsSync(join(folder, "boat-vm", "SKILL.md")), folder);
  }
  for (const file of instructions) {
    assert.match(readFileSync(file, "utf8"), /<!-- BEGIN t3-bridge:boat-vm -->\n[\s\S]*boat-vm[\s\S]*\n<!-- END t3-bridge:boat-vm -->/);
  }
  assert.deepEqual(JSON.parse(call(["call", "boat-vm.list"], { cwd: elsewhere }).stdout), []);
  call(["disable", "boat-vm"], { cwd: elsewhere });
  assert.deepEqual(snapshot(home).filter(([file]) => !file.startsWith("/bridge")), before);
  assert.equal(existsSync(copy), false);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
});
