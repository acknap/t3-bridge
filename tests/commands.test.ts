import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtures, runCli, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";
import { callExecutable, CallError } from "../src/protocol.ts";

const cmds = join(fixtures, "plugins", "cmds");
const binPath = (name: string) => join(cmds, "bin", name);

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

function enabledEnv(extra: Record<string, string> = {}) {
  const env = installedEnv(fakeHome(), extra);
  ok(runCli(["enable", cmds], { env }));
  return env;
}

test("call runs the command of an enabled plugin with the documented request and prints its output", () => {
  const env = enabledEnv();
  const result = ok(runCli(["call", "cmds.echo", '{"a":1,"b":[true]}'], { env }));
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.request, {
    apiVersion: 1,
    type: "command",
    name: "cmds.echo",
    plugin: { id: "cmds", dir: cmds, config: { greeting: "hi" } },
    input: { a: 1, b: [true] },
  });
  assert.equal(output.cwd, realpathSync(cmds), "the command runs in the plugin folder");
  assert.match(result.stderr, /echo: diagnostics go to stderr/);
});

test("call without input sends an empty object", () => {
  const env = enabledEnv();
  assert.deepEqual(JSON.parse(ok(runCli(["call", "cmds.echo"], { env })).stdout).request.input, {});
});

test("a POSIX shell command works and a string output prints as text", () => {
  const env = enabledEnv();
  assert.equal(ok(runCli(["call", "cmds.text"], { env })).stdout, "hello from sh\n");
});

test("a disabled plugin's command is not found", () => {
  const env = enabledEnv();
  ok(runCli(["disable", "cmds"], { env }));
  const result = runCli(["call", "cmds.echo"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /command "cmds\.echo" not found in any enabled plugin/);
});

test("an answer with ok: false fails with the plugin's message", () => {
  const env = enabledEnv();
  const result = runCli(["call", "cmds.fail"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /plugin "cmds": command "cmds\.fail" failed: boom/);
});

test("invalid JSON on stdout fails naming the plugin and the path", () => {
  const env = enabledEnv();
  const result = runCli(["call", "cmds.bad-json"], { env });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`plugin "cmds": ${binPath("bad-json.mjs")}: printed invalid JSON on stdout`), result.stderr);
});

test("a non-zero exit fails naming the plugin and the path", () => {
  const env = enabledEnv();
  const result = runCli(["call", "cmds.exit"], { env });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`plugin "cmds": ${binPath("exit.mjs")}: exited with code 3`), result.stderr);
});

test("T3_BRIDGE_TIMEOUT_MS=200: a slow command times out, naming the plugin and the path, and its children stop", async () => {
  const pidFile = join(tempDir("t3b-pid-"), "pid");
  const env = enabledEnv({ T3_BRIDGE_TIMEOUT_MS: "200", SLOW_PID_FILE: pidFile });
  const started = Date.now();
  const result = runCli(["call", "cmds.slow"], { env });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`plugin "cmds": ${binPath("slow.sh")}: timed out after 200 ms`), result.stderr);
  assert.ok(elapsed < 5_000, `the call returned after ${elapsed} ms; the sleeping child must be killed`);
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, `the command's child process ${pid} still runs after the timeout`);
});

test("invalid JSON input and a bad timeout are usage errors", () => {
  const env = enabledEnv();
  const input = runCli(["call", "cmds.echo", "{nope"], { env });
  assert.equal(input.status, 2);
  assert.match(input.stderr, /input must be JSON/);
  const timeout = runCli(["call", "cmds.echo"], { env: { ...env, T3_BRIDGE_TIMEOUT_MS: "soon" } });
  assert.equal(timeout.status, 1);
  assert.match(timeout.stderr, /T3_BRIDGE_TIMEOUT_MS must be a positive integer/);
});

test("two enabled plugins declaring the same command is an error naming both", () => {
  const env = enabledEnv();
  const parent = tempDir("t3b-plugins-");
  const dir = join(parent, "twin");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "echo.sh"), "#!/bin/sh\ncat >/dev/null\necho '{\"ok\":true}'\n");
  chmodSync(join(dir, "bin", "echo.sh"), 0o755);
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({ apiVersion: 1, id: "twin", version: "1.0.0", description: "Twin.", commands: { "cmds.echo": { run: "bin/echo.sh", description: "Same name." } } }),
  );
  ok(runCli(["enable", dir], { env }));
  const result = runCli(["call", "cmds.echo"], { env });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /command "cmds\.echo" is declared by several enabled plugins: cmds, twin/);
});

test("callExecutable: an executable that cannot start is a CallError naming the plugin and path", async () => {
  const dir = tempDir("t3b-exec-");
  const path = join(dir, "not-executable.sh");
  writeFileSync(path, "#!/bin/sh\necho '{\"ok\":true}'\n");
  const request = { apiVersion: 1 as const, type: "command" as const, name: "x", plugin: { id: "p", dir, config: {} }, input: {} };
  await assert.rejects(callExecutable(path, request, { timeoutMs: 5_000 }), (error: unknown) => {
    assert.ok(error instanceof CallError);
    assert.ok(error.message.startsWith(`plugin "p": ${path}: cannot run`), error.message);
    return true;
  });
  chmodSync(path, 0o755);
  assert.deepEqual(await callExecutable(path, request, { timeoutMs: 5_000 }), { ok: true });
});

test("call takes a negative number as its JSON input, with or without --, and still rejects malformed JSON", () => {
  const env = enabledEnv();
  const input = (args: string[]) => JSON.parse(ok(runCli(["call", "cmds.echo", ...args], { env })).stdout).request.input;
  for (const [text, value] of [["-1", -1], ["-0.5", -0.5], ["-2e3", -2000], ["-1.5E-2", -0.015]] as const) {
    assert.equal(input([text]), value, text);
    assert.equal(input(["--", text]), value, `-- ${text}`);
  }
  for (const args of [["{bad"], ["-1x"], ["--", "-"]]) {
    const result = runCli(["call", "cmds.echo", ...args], { env });
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /input must be JSON/, args.join(" "));
  }
  const tooMany = runCli(["call", "cmds.echo", "-1", "2"], { env });
  assert.equal(tooMany.status, 2);
  assert.match(tooMany.stderr, /expected a command name and an optional JSON input/);
  const unknown = runCli(["call", "cmds.echo", "--verbose"], { env });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option '--verbose'/);
});

test("commands and config options named constructor, toString and __proto__ work like any other name", () => {
  const env = installedEnv(fakeHome());
  const dir = join(tempDir("t3b-plugins-"), "proto");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "echo.mjs"), readFileSync(binPath("echo.mjs")));
  chmodSync(join(dir, "bin", "echo.mjs"), 0o755);
  // Written as text: a JavaScript object literal would turn a "__proto__" key into a prototype.
  writeFileSync(
    join(dir, "plugin.json"),
    `{ "apiVersion": 1, "id": "proto", "version": "1.0.0", "description": "Prototype names.",
       "commands": { "constructor": { "run": "bin/echo.mjs", "description": "c" }, "toString": { "run": "bin/echo.mjs", "description": "t" } },
       "config": { "__proto__": { "type": "string", "description": "p", "default": "P" },
                   "constructor": { "type": "number", "description": "c" },
                   "toString": { "type": "boolean", "description": "t", "default": true } } }`,
  );
  const notFound = runCli(["call", "constructor"], { env });
  assert.equal(notFound.status, 1);
  assert.match(notFound.stderr, /command "constructor" not found in any enabled plugin/);

  ok(runCli(["enable", dir], { env }));
  for (const name of ["constructor", "toString"]) {
    const request = JSON.parse(ok(runCli(["call", name, "1"], { env })).stdout).request;
    assert.equal(request.name, name);
    assert.equal(request.input, 1);
    assert.equal(JSON.stringify(request.plugin.config), '{"__proto__":"P","constructor":null,"toString":true}', name);
  }
  const hasOwnProperty = runCli(["call", "hasOwnProperty"], { env });
  assert.equal(hasOwnProperty.status, 1);
  assert.match(hasOwnProperty.stderr, /command "hasOwnProperty" not found in any enabled plugin/);

  // Values the user set in config.json, under the same names, reach the plugin.
  const configPath = join(env.T3_BRIDGE_HOME!, "config.json");
  const text = readFileSync(configPath, "utf8");
  const withValues = text.replace('"applied": "auto"', '"applied": "auto",\n      "config": { "__proto__": "U", "constructor": 5, "toString": false }');
  assert.notEqual(withValues, text);
  writeFileSync(configPath, withValues);
  const request = JSON.parse(ok(runCli(["call", "toString"], { env })).stdout).request;
  assert.equal(JSON.stringify(request.plugin.config), '{"__proto__":"U","constructor":5,"toString":false}');
});
