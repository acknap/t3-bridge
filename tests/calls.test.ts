import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, makeEnv, makePlugin, READ_REQUEST, recordingScript } from "./helpers.ts";

const ECHO = `${READ_REQUEST}console.log(JSON.stringify({ok:true,output:{got:request.input,type:request.type,name:request.name}}));`;

test("call runs a command of an enabled plugin with the documented request", () => {
  const { env, dir } = makeEnv();
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "echo", commands: { "echo.it": ECHO } })], env);
  const result = cli(["call", "echo.it", '{"x":1}'], env);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { got: { x: 1 }, type: "command", name: "echo.it" });
  assert.match(cli(["commands"], env).stdout, /echo\.it\techo\tcommand echo\.it/);
});

test("a disabled plugin's command is not found", () => {
  const { env, dir } = makeEnv();
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "gone", commands: { "gone.cmd": ECHO } })], env);
  cli(["disable", "gone"], env);
  const result = cli(["call", "gone.cmd"], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /not found/);
});

test("invalid JSON, a non-zero exit and a timeout each fail naming plugin and path", () => {
  const { env, dir } = makeEnv({ T3_BRIDGE_TIMEOUT_MS: "300" });
  cli(["install"], env);
  cli(["enable", makePlugin(dir, {
    id: "bad",
    commands: {
      "bad.json": `console.log("not json")`,
      "bad.exit": `console.error("boom"); process.exit(3)`,
      "bad.slow": `setTimeout(() => console.log("{}"), 5000)`,
      "bad.no": `${READ_REQUEST}console.log(JSON.stringify({ok:false,error:{message:"nope"}}))`,
    },
  })], env);
  const json = cli(["call", "bad.json"], env);
  assert.match(json.stderr, /plugin bad: bin\/s0\.mjs: did not print a JSON response/);
  const exit = cli(["call", "bad.exit"], env);
  assert.match(exit.stderr, /plugin bad: bin\/s1\.mjs: exited with code 3/);
  assert.match(exit.stderr, /boom/);
  const slow = cli(["call", "bad.slow"], env);
  assert.match(slow.stderr, /plugin bad: bin\/s2\.mjs: timed out after 300 ms/);
  const no = cli(["call", "bad.no"], env);
  assert.match(no.stderr, /command "bad.no" failed: nope/);
  for (const result of [json, exit, slow, no]) assert.notEqual(result.code, 0);
});

test("a plugin executable can be a shell script", () => {
  const { env, dir } = makeEnv();
  cli(["install"], env);
  const plugin = makePlugin(dir, { id: "sh", commands: { "sh.hi": "" } });
  const script = join(plugin, "bin", "s0.mjs");
  writeFileSync(script, '#!/bin/sh\ncat >/dev/null\necho \'{"ok":true,"output":"hi from sh"}\'\n');
  chmodSync(script, 0o755);
  cli(["enable", plugin], env);
  assert.equal(cli(["call", "sh.hi"], env).stdout, "hi from sh\n");
});

test("hooks: enable/disable moments, custom events reach only their listeners, failures stay isolated (criterion 5)", () => {
  const { env, dir } = makeEnv({ T3_BRIDGE_TIMEOUT_MS: "300" });
  const log = join(dir, "events.jsonl");
  cli(["install"], env);
  cli(["enable", makePlugin(dir, {
    id: "listener",
    hooks: {
      "plugin.enabled": recordingScript(log),
      "plugin.disabled": recordingScript(log),
      "deploy.done": recordingScript(log),
    },
  })], env);
  cli(["enable", makePlugin(dir, { id: "failing", hooks: { "deploy.done": `process.exit(1)` } })], env);
  cli(["enable", makePlugin(dir, { id: "slow", hooks: { "deploy.done": `setTimeout(()=>{}, 5000)` } })], env);
  cli(["enable", makePlugin(dir, { id: "deaf", hooks: { "other.event": recordingScript(join(dir, "deaf.jsonl")) } })], env);

  const emitted = cli(["emit", "deploy.done", '{"version":"1.2"}'], env);
  assert.notEqual(emitted.code, 0, "a failing hook makes emit report failure");
  assert.match(emitted.stdout, /listener\tok/);
  assert.match(emitted.stdout, /failing\tfailed/);
  assert.match(emitted.stdout, /slow\tfailed: .*timed out/);
  assert.ok(!existsSync(join(dir, "deaf.jsonl")), "a plugin without the hook is not called");
  cli(["disable", "listener"], env);

  const requests = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const names = requests.map((request) => `${request.name}:${request.event.pluginId ?? request.event.version}`);
  // listener heard its own enable, the three later enables, the custom event, and its own disable.
  assert.deepEqual(names, [
    "plugin.enabled:listener",
    "plugin.enabled:failing",
    "plugin.enabled:slow",
    "plugin.enabled:deaf",
    "deploy.done:1.2",
    "plugin.disabled:listener",
  ]);
  assert.equal(requests[0].apiVersion, 1);
  assert.equal(requests[0].type, "hook");
  assert.equal(requests[0].plugin.id, "listener");
  const hooksLog = readFileSync(join(env.T3_BRIDGE_HOME!, "logs", "hooks.log"), "utf8");
  assert.match(hooksLog, /deploy\.done\tfailing\tfailed/);
  assert.match(hooksLog, /deploy\.done\tslow\tfailed/);
});
