import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, cliAsync, gitRepo, readLines, recordRequest, sandbox, tempDir, writePlugin } from "./helpers.ts";

function installed() {
  const box = sandbox();
  assert.equal(cli(["install"], { env: box.env }).status, 0);
  return box;
}

test("call runs an enabled plugin's command with the documented request and prints its output", () => {
  const { env, bridgeHome } = installed();
  const log = join(tempDir(), "requests.jsonl");
  const dir = writePlugin(tempDir(), { id: "greet", commands: { "greet.hi": { script: recordRequest(log, "hi there") } } });
  assert.equal(cli(["enable", dir, "--config", "x=1"], { env }).status, 1, "undeclared config key is refused");
  assert.equal(cli(["enable", dir], { env }).status, 0);
  const cwd = tempDir();
  const result = cli(["call", "greet.hi", '{"name":"Ada"}'], { env, cwd });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "hi there\n");
  const [request] = readLines(log) as Record<string, any>[];
  assert.equal(request!.apiVersion, 1);
  assert.equal(request!.type, "command");
  assert.equal(request!.name, "greet.hi");
  assert.deepEqual(request!.input, { name: "Ada" });
  assert.equal(request!.cwd, cwd);
  assert.equal(request!.plugin.id, "greet");
  assert.equal(request!.plugin.dir, dir);
  assert.equal(request!.plugin.dataDir, join(bridgeHome, "data", "greet"));

  assert.equal(cli(["call", "greet.hi", "not json"], { env }).status, 2);
  assert.equal(cli(["disable", "greet"], { env }).status, 0);
  const gone = cli(["call", "greet.hi"], { env });
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /not found among enabled plugins/);
});

test("a command's bad output, exit code, timeout and ok:false each fail with a message naming plugin and path", () => {
  const { env } = installed();
  const dir = writePlugin(tempDir(), {
    id: "bad",
    commands: {
      "bad.json": { script: 'console.log("not json")' },
      "bad.exit": { script: 'console.error("boom"); process.exit(3)' },
      "bad.slow": { script: "setTimeout(() => {}, 10000)" },
      "bad.refuse": { script: 'console.log(JSON.stringify({ ok: false, error: { message: "nope" } }))' },
    },
  });
  writeFileSync(join(dir, "bin", "shell.sh"), '#!/bin/sh\ncat >/dev/null\necho \'{"ok":true,"output":"from shell"}\'\n');
  chmodSync(join(dir, "bin", "shell.sh"), 0o755);
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  manifest.commands["bad.shell"] = { run: "bin/shell.sh", description: "A POSIX shell command" };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  assert.equal(cli(["enable", dir], { env }).status, 0);

  const json = cli(["call", "bad.json"], { env });
  assert.equal(json.status, 1);
  assert.match(json.stderr, /plugin "bad": .*bad-json\.mjs: printed invalid JSON/);
  const exit = cli(["call", "bad.exit"], { env });
  assert.match(exit.stderr, /plugin "bad": .*exited with code 3 \(boom\)/);
  const slow = cli(["call", "bad.slow"], { env: { ...env, T3_BRIDGE_TIMEOUT_MS: "300" } });
  assert.match(slow.stderr, /plugin "bad": .*timed out after 300 ms/);
  const refuse = cli(["call", "bad.refuse"], { env });
  assert.equal(refuse.status, 1);
  assert.match(refuse.stderr, /bad: nope/);
  const shell = cli(["call", "bad.shell"], { env });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(shell.stdout, "from shell\n");
});

test("a project-scoped plugin's command runs only inside its projects", () => {
  const { env } = installed();
  const repo = gitRepo();
  const dir = writePlugin(tempDir(), { id: "scoped", commands: { "scoped.go": { script: 'console.log(JSON.stringify({ ok: true, output: "go" }))' } } });
  assert.equal(cli(["enable", dir, "--project", repo], { env }).status, 0);
  assert.equal(cli(["call", "scoped.go"], { env, cwd: repo }).stdout, "go\n");
  const outside = cli(["call", "scoped.go"], { env, cwd: tempDir() });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /enabled only for/);
});

test("plugin.enabled and plugin.disabled reach only that plugin's hooks, with the documented request (criterion 5)", () => {
  const { env } = installed();
  const log = join(tempDir(), "hooks.jsonl");
  const other = join(tempDir(), "other.jsonl");
  const dir = writePlugin(tempDir(), { id: "life", hooks: { "plugin.enabled": recordRequest(log), "plugin.disabled": recordRequest(log) } });
  const bystander = writePlugin(tempDir(), { id: "bystander", hooks: { "plugin.enabled": recordRequest(other) } });
  assert.equal(cli(["enable", bystander], { env }).status, 0);
  assert.equal(readLines(other).length, 1);
  assert.equal(cli(["enable", dir], { env }).status, 0);
  assert.equal(cli(["disable", "life"], { env }).status, 0);
  const requests = readLines(log) as Record<string, any>[];
  assert.deepEqual(requests.map((r) => r.name), ["plugin.enabled", "plugin.disabled"]);
  assert.equal(requests[0]!.type, "hook");
  assert.deepEqual(requests[0]!.event, { pluginId: "life" });
  assert.equal(readLines(other).length, 1, "another plugin's lifecycle hook is not called");
});

test("emit reaches every plugin that declares the event and no other; failing hooks do not stop the rest (criterion 5)", async () => {
  const { env, bridgeHome } = installed();
  const logA = join(tempDir(), "a.jsonl");
  const logB = join(tempDir(), "b.jsonl");
  const logC = join(tempDir(), "c.jsonl");
  const plugins = tempDir();
  const dirs = [
    writePlugin(plugins, { id: "a", hooks: { "deploy.done": recordRequest(logA) } }),
    writePlugin(plugins, { id: "b", hooks: { "deploy.done": recordRequest(logB) } }),
    writePlugin(plugins, { id: "c", hooks: { "other.event": recordRequest(logC) } }),
    writePlugin(plugins, { id: "crash", hooks: { "deploy.done": "process.exit(1)" } }),
    writePlugin(plugins, { id: "hang", hooks: { "deploy.done": "setTimeout(() => {}, 20000)" } }),
  ];
  for (const dir of dirs) assert.equal(cli(["enable", dir], { env }).status, 0);
  const started = Date.now();
  const result = await cliAsync(["emit", "deploy.done", '{"version":"1.2.3"}'], { env: { ...env, T3_BRIDGE_TIMEOUT_MS: "500" } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() - started < 8000, "a hanging hook is cut off by the timeout");
  assert.deepEqual((readLines(logA)[0] as any).event, { version: "1.2.3" });
  assert.equal((readLines(logB)[0] as any).name, "deploy.done");
  assert.equal(readLines(logC).length, 0);
  assert.match(result.stdout, /failed\s+crash/);
  assert.match(result.stdout, /failed\s+hang: .*timed out/);
  const hookLog = readFileSync(join(bridgeHome, "logs", "hooks.log"), "utf8");
  assert.match(hookLog, /crash\tdeploy\.done\tfailed/);
  assert.match(hookLog, /hang\tdeploy\.done\tfailed: .*timed out/);

  assert.equal(cli(["emit", "run.finished"], { env }).status, 2, "core moments cannot be emitted by hand");
  assert.match(cli(["emit", "nobody.listens"], { env }).stdout, /No enabled plugin handles/);
});
