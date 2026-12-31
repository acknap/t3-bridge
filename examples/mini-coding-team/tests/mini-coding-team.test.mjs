import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

// Run from the repository root, after `npm run build`.
const cli = resolve("dist/cli.js");
const plugin = resolve("examples/mini-coding-team");

/** A temporary HOME and bridge home, and `call`, which runs the bridge CLI there and checks its exit code. */
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "mini-coding-team-test-"));
  const home = join(root, "home");
  const state = join(home, "bridge");
  mkdirSync(home);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const env = { ...process.env, HOME: home, T3_BRIDGE_HOME: state };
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

test("mini-coding-team example checks and saves models", t => {
  const { state, call } = setup(t);
  const roles = ["executor", "reviewer", "scout", "researcher", "arbiter"];
  const saved = join(state, "data", "mini-coding-team", "models.json");
  call(["plugin", "check", plugin]);
  call(["install"]);
  call(["enable", plugin, "--activation", "auto"]);
  const models = () => JSON.parse(call(["call", "mini-coding-team.models"]).stdout);
  assert.deepEqual(models(), { models: {}, missing: roles });
  const scout = { providerInstanceId: "p", model: "m", options: { effort: "low" } };
  const expected = { models: { scout }, missing: roles.filter(role => role !== "scout") };
  assert.deepEqual(JSON.parse(call(["call", "mini-coding-team.set-models", JSON.stringify({ scout })]).stdout), expected);
  assert.deepEqual(models(), expected);
  const before = readFileSync(saved);
  assert.match(call(["call", "mini-coding-team.set-models", '{"boss":{}}'], { code: 1 }).stderr, /boss/);
  assert.match(call(["call", "mini-coding-team.set-models", '{"scout":{"model":"m"}}'], { code: 1 }).stderr, /scout/);
  assert.deepEqual(readFileSync(saved), before);
  assert.deepEqual(models(), expected);
});

/** The plugin enabled in a temporary home, `file`, where it saves its settings, and `ownerReview`, which reads the saved one. */
function enabled(t) {
  const { state, call } = setup(t);
  call(["install"]);
  call(["enable", plugin, "--activation", "auto"]);
  const ownerReview = () => JSON.parse(call(["call", "mini-coding-team.owner-review"]).stdout);
  return { call, file: join(state, "data", "mini-coding-team", "settings.json"), ownerReview };
}

test("owner-review is null, and creates no file, when nothing is saved", t => {
  const { file, ownerReview } = enabled(t);
  assert.deepEqual(ownerReview(), { "owner-review": null });
  assert.equal(existsSync(file), false);
});

test("set-owner-review saves yes and no, and owner-review reads each back", t => {
  const { call, file, ownerReview } = enabled(t);
  for (const value of ["yes", "no"]) {
    const input = JSON.stringify({ "owner-review": value });
    assert.deepEqual(JSON.parse(call(["call", "mini-coding-team.set-owner-review", input]).stdout), { "owner-review": value });
    assert.deepEqual(ownerReview(), { "owner-review": value });
    assert.equal(readFileSync(file, "utf8").trim(), `{"owner-review": "${value}"}`);
  }
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
  call(["disable", "mini-coding-team"]);
  call(["enable", plugin, "--activation", "auto"]);
  assert.deepEqual(ownerReview(), { "owner-review": "no" });
});

test("set-owner-review refuses any other input and leaves the file as it is", t => {
  const { call, file, ownerReview } = enabled(t);
  const refuse = input => {
    const { stderr } = call(["call", "mini-coding-team.set-owner-review", input], { code: 1 });
    assert.match(stderr, /\byes\b/, input);
    assert.match(stderr, /\bno\b/, input);
  };
  refuse('{"owner-review":"maybe"}');
  assert.equal(existsSync(file), false);
  call(["call", "mini-coding-team.set-owner-review", '{"owner-review":"yes"}']);
  const before = readFileSync(file);
  const invalid = [
    '"no"', "null", '["no"]', "{}", '{"owner-review":"maybe"}', '{"owner-review":true}', '{"ownerReview":"no"}',
    '{"owner-review":"no","other":1}',
  ];
  for (const input of invalid) {
    refuse(input);
    assert.deepEqual(readFileSync(file), before, input);
  }
  assert.deepEqual(ownerReview(), { "owner-review": "yes" });
});
