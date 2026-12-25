import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Run from the repository root, after `npm run build`.
const cli = resolve("dist/cli.js");
const plugin = resolve("examples/local-sandbox");
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));

/** A temporary HOME and bridge home, a `docker` that only records its calls, and `call`, which runs the bridge CLI there. */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "lsb-enable-"));
  const home = join(root, "home"), state = join(home, "bridge"), tools = join(root, "tools"), record = join(root, "engine-calls");
  mkdirSync(home);
  mkdirSync(tools);
  for (const name of ["docker", "sg", "sudo", "systemctl"]) {
    writeFileSync(join(tools, name), "#!/bin/sh\necho " + name + ' "$@" >> "' + record + '"\n');
    chmodSync(join(tools, name), 0o755);
  }
  t.after(() => rmSync(root, { force: true, recursive: true }));
  // T3CODE_HOME too: `disable` edits the settings of the T3 it names, which must never be this machine's.
  const env = { ...process.env, HOME: home, T3_BRIDGE_HOME: state, T3CODE_HOME: join(home, ".t3"), PATH: tools + ":" + process.env.PATH };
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
  return { root, home, state, record, call };
}

/** Every file and folder under `root`, with each file's contents. */
function snapshot(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length), entry.isDirectory() ? null : readFileSync(path).toString("base64")];
  }).sort();
}

test("local-sandbox passes plugin check without an engine call, and enable by name installs its skill and block, which disable removes", t => {
  const { root, home, state, record, call } = setup(t);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const instructions = [join(home, ".agentrc", "INSTRUCTIONS.md"), join(home, ".other", "RULES.md")];
  call(["plugin", "check", plugin]);
  assert.equal(existsSync(record), false, "plugin check called the engine or a host tool");
  call(["install"]);
  writeJson(join(state, "targets.json"), { skillFolders: ["~/.agentrc/skills", "~/.other/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md", "~/.other/RULES.md"] });
  const before = snapshot(home).filter(([file]) => !file.startsWith("/bridge"));
  const enabled = call(["enable", "local-sandbox"], { cwd: elsewhere });
  assert.equal(enabled.stdout, "Enabled local-sandbox\n");
  // The plugin.enabled hook only reads: it asks the engine and systemd, and names the setup on one line.
  assert.match(enabled.stderr, /^local-sandbox: .* Run: \S*\/bin\/setup\.mjs\n$/);
  const calls = readFileSync(record, "utf8");
  for (const line of calls.trim().split("\n")) assert.match(line, /^(docker (version|network inspect|image inspect)|systemctl is-(enabled|active)) /);
  const copy = join(state, "plugins", "local-sandbox");
  assert.deepEqual(snapshot(copy), snapshot(plugin));
  assert.equal(call(["list"]).stdout, "local-sandbox\talways\tenabled\t" + copy + "\n");
  for (const folder of [join(home, ".agentrc", "skills"), join(home, ".other", "skills")]) {
    assert.ok(existsSync(join(folder, "local-sandbox", "SKILL.md")), folder);
  }
  for (const file of instructions) {
    assert.match(readFileSync(file, "utf8"), /<!-- BEGIN t3-bridge:local-sandbox -->\n[\s\S]*local-sandbox[\s\S]*\n<!-- END t3-bridge:local-sandbox -->/);
  }
  assert.deepEqual(JSON.parse(call(["call", "local-sandbox.list"], { cwd: elsewhere }).stdout), []);
  call(["disable", "local-sandbox"], { cwd: elsewhere });
  assert.deepEqual(snapshot(home).filter(([file]) => !file.startsWith("/bridge")), before);
  assert.equal(existsSync(copy), false);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
  assert.equal(readFileSync(record, "utf8"), calls, "list and disable without a run called the engine or a host tool");
});
