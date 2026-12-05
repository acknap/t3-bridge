import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { nextSchedule, Schedules } from "../dist/schedule.js";

const cli = resolve("dist/cli.js");
const example = resolve("examples/journal");
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));
const readJson = file => JSON.parse(readFileSync(file, "utf8"));

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "bridge-test-"));
  const home = join(root, "home");
  const state = join(home, "bridge");
  mkdirSync(home);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const env = { ...process.env, HOME: home, CODEX_HOME: join(home, "alt"), T3_BRIDGE_HOME: state };
  delete env.T3_BRIDGE_TIMEOUT_MS;
  delete env.T3_BRIDGE_MCP_TOKEN;
  const call = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...env, ...options.env }, timeout: 5000 });
    if (result.error) throw result.error;
    assert.equal(result.status, options.code ?? 0, result.stderr);
    return result;
  };
  return { root, home, state, env, call };
}

function fixture(root, id, fields = {}, executable) {
  const dir = join(root, id);
  mkdirSync(dir);
  writeJson(join(dir, "plugin.json"), { apiVersion: 1, id, version: "1.0.0", description: id, ...fields });
  if (executable) writeFileSync(join(dir, "handler"), executable, { mode: 0o755 });
  return dir;
}

const echo = '#!/usr/bin/env node\n' +
  'import { readFileSync, appendFileSync } from "node:fs";\n' +
  'const req = JSON.parse(readFileSync(0, "utf8"));\n' +
  'if (req.type === "hook") appendFileSync(process.env.T3_BRIDGE_HOME + "/test-events", JSON.stringify(req) + "\\n");\n' +
  'console.log(JSON.stringify({ok:true,output:req}));\n';

function records(state) {
  const file = join(state, "test-events");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

function snapshot(root) {
  return readdirSync(root, { withFileTypes: true, recursive: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length), entry.isDirectory() ? null : readFileSync(path).toString("base64")];
  }).sort();
}

async function start(t, ctx, args, extraEnv = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...ctx.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"],
  });
  const done = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  t.after(async () => { child.kill(); await done; });
  const lines = createInterface({ input: child.stdout });
  const line = await Promise.race([
    once(lines, "line").then(([value]) => value),
    done.then(([code]) => { throw new Error("Bridge exited " + code + ": " + stderr); }),
  ]);
  return { child, done, line, errors: () => stderr };
}

async function eventually(predicate, description) {
  const deadline = Date.now() + 7000;
  do {
    if (predicate()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

test("install is inert and ten plugins can be enabled simultaneously", t => {
  const { root, home, call } = setup(t);
  mkdirSync(join(home, ".t3"));
  writeFileSync(join(home, ".t3", "settings"), "existing");
  const before = snapshot(home);
  call(["install"]);
  call(["install"]);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
  for (let index = 0; index < 10; index++) call(["enable", fixture(root, "plug-" + index)]);
  assert.equal(call(["list"]).stdout.trim().split("\n").length, 10);
  call(["uninstall"]);
  assert.deepEqual(snapshot(home), before);
});

test("global activation restores instructions byte for byte and keeps user edits", t => {
  const { root, home, call } = setup(t);
  mkdirSync(join(home, ".claude"));
  const instructions = join(home, ".claude", "CLAUDE.md");
  const original = Buffer.from([8, 255, 13, 10, 65]);
  writeFileSync(instructions, original);
  const a = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const b = call(["plugin", "new", "beta", "--dir", root]).stdout.trim();
  const before = snapshot(home);
  call(["install"]);
  call(["enable", a, "--activation", "always"]);
  call(["enable", b, "--activation", "always"]);
  for (const id of ["alpha", "beta"]) {
    assert.ok(existsSync(join(home, ".claude", "skills", id, "SKILL.md")));
    assert.ok(existsSync(join(home, ".agents", "skills", id, "SKILL.md")));
    assert.match(readFileSync(join(home, "alt", "AGENTS.md"), "utf8"), new RegExp("BEGIN t3-bridge:" + id));
  }
  call(["disable", "alpha"]);
  assert.doesNotMatch(readFileSync(instructions, "utf8"), /t3-bridge:alpha/);
  assert.match(readFileSync(instructions, "utf8"), /t3-bridge:beta/);
  call(["disable", "beta"]);
  assert.deepEqual(readFileSync(instructions), original);
  call(["enable", "alpha", "--activation", "auto"]);
  assert.deepEqual(readFileSync(instructions), original);
  assert.ok(existsSync(join(home, ".agents", "skills", "alpha", "SKILL.md")));
  call(["disable", "alpha"]);
  call(["enable", "alpha", "--activation", "manual"]);
  assert.equal(existsSync(join(home, ".agents")), false);
  call(["uninstall"]);
  assert.deepEqual(snapshot(home), before);
});

test("removal preserves edited files without using a damaged config", t => {
  const { root, home, state, call } = setup(t);
  const a = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  call(["install"]);
  call(["enable", a, "--activation", "always"]);
  const skill = join(home, ".agents", "skills", "alpha", "SKILL.md");
  writeFileSync(skill, "my edit");
  const instructions = join(home, "alt", "AGENTS.md");
  writeFileSync(instructions, Buffer.concat([readFileSync(instructions), Buffer.from("keep user content")]));
  writeFileSync(join(state, "config.json"), "{corrupt");
  call(["uninstall"]);
  assert.equal(readFileSync(skill, "utf8"), "my edit");
  assert.equal(readFileSync(instructions, "utf8"), "keep user content");
});

test("uninstall retries a protected instruction file and preserves intervening edits", { skip: process.getuid() === 0 }, t => {
  const { root, home, state, call } = setup(t);
  const a = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const b = call(["plugin", "new", "beta", "--dir", root]).stdout.trim();
  mkdirSync(join(home, "alt"));
  const file = join(home, "alt", "AGENTS.md");
  writeFileSync(file, "keep\nold\n");
  call(["install"]);
  call(["enable", a, "--activation", "always"]);
  call(["enable", b, "--activation", "always"]);
  chmodSync(file, 0o400);
  const failure = call(["uninstall"], { code: 1 });
  assert.match(failure.stderr, /Cleanup incomplete/);
  assert.match(readFileSync(file, "utf8"), /t3-bridge:alpha/);
  assert.match(readFileSync(file, "utf8"), /t3-bridge:beta/);
  assert.match(call(["list"]).stdout, /removing/);
  chmodSync(file, 0o600);
  writeFileSync(file, readFileSync(file, "utf8").replace("old\n", ""));
  call(["uninstall"]);
  assert.equal(readFileSync(file, "utf8"), "keep\n");
  assert.equal(existsSync(state), false);
});

test("install and uninstall preserve an existing bridge directory", t => {
  const { call, state } = setup(t);
  mkdirSync(state);
  call(["install"]);
  call(["uninstall"]);
  assert.deepEqual(readdirSync(state), []);
});

test("existing skill collisions fail without partial activation", t => {
  const { root, home, call } = setup(t);
  const plugin = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  mkdirSync(join(home, ".claude", "skills", "alpha"), { recursive: true });
  const before = snapshot(home);
  call(["install"]);
  assert.match(call(["enable", plugin], { code: 1 }).stderr, /already exists/);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
  call(["uninstall"]);
  assert.deepEqual(snapshot(home), before);
});

test("checker runs scaffold and example and diagnoses broken declarations and responses", t => {
  const { root, call } = setup(t);
  const plugin = call(["plugin", "new", "demo", "--dir", root]).stdout.trim();
  call(["plugin", "check", plugin]);
  call(["plugin", "check", example]);
  const checkFailure = (path, pattern) => assert.match(call(["plugin", "check", path], { code: 1 }).stderr, pattern);
  const missing = fixture(root, "missing");
  writeJson(join(missing, "plugin.json"), { apiVersion: 1, version: "1.0.0", description: "no id" });
  checkFailure(missing, /\bid\b/);
  checkFailure(fixture(root, "unsupported", { apiVersion: 2 }), /apiVersion/);
  checkFailure(fixture(root, "notfound", { hooks: { "run.finished": "absent" } }), /hooks\.run\.finished.*absent/);
  checkFailure(fixture(root, "badjson", { commands: { test: { run: "handler", description: "test" } } },
    "#!/bin/sh\nprintf 'invalid\\n'\n"), /badjson test .*stdout is not valid JSON/);
  checkFailure(fixture(root, "badcron", { hooks: { schedule: [{ cron: "not cron", run: "handler" }] } }, echo), /schedule\.0\.cron/);
});

test("command, lifecycle, custom event and hook failures have isolated JSON contracts", t => {
  const { root, state, call } = setup(t);
  const hooks = { "plugin.enabled": "handler", "plugin.disabled": "handler", "deploy.done": "handler" };
  const plugin = fixture(root, "good", {
    hooks, config: { color: { type: "string", description: "color", default: "blue" } },
    commands: { hello: { run: "handler", description: "hello" } },
  }, echo);
  const other = fixture(root, "other", { hooks: { "deploy.done": "handler" } }, echo);
  const fail = fixture(root, "fails", { hooks: { "deploy.done": "handler" } }, "#!/bin/sh\nexit 9\n");
  const slow = fixture(root, "slow", { hooks: { "deploy.done": "handler" } }, "#!/bin/sh\nsleep 30\n");
  call(["install"]);
  for (const dir of [plugin, other, fail, slow]) call(["enable", dir]);
  const command = JSON.parse(call(["call", "hello", '{"first":true}']).stdout);
  assert.deepEqual(command, {
    apiVersion: 1, type: "command", name: "hello", plugin: { id: "good", dir: plugin, config: { color: "blue" } },
    input: { first: true },
  });
  const result = call(["emit", "deploy.done", '{"x":1}'], { env: { T3_BRIDGE_TIMEOUT_MS: "1000" } });
  assert.match(result.stderr, /fails deploy\.done .*exited with 9/);
  assert.match(result.stderr, /slow deploy\.done .*timed out/);
  const delivered = records(state).filter(event => event.name === "deploy.done");
  assert.deepEqual(delivered.map(item => item.plugin.id).sort(), ["good", "other"]);
  assert.ok(delivered.every(item => item.apiVersion === 1 && item.type === "hook" && item.event.x === 1));
  assert.match(readFileSync(join(state, "logs", "hooks.log"), "utf8"), /timed out/);
  call(["disable", "good"]);
  assert.match(call(["call", "hello"], { code: 1 }).stderr, /Command not found/);
  assert.deepEqual(records(state).filter(event => event.name.startsWith("plugin.")).map(event => [event.name, event.event.pluginId]),
    [["plugin.enabled", "good"], ["plugin.disabled", "good"]]);
});

test("manual run sends the skill body and task on stdin to the public starting command", t => {
  const { root, home, call } = setup(t);
  const plugin = call(["plugin", "new", "demo", "--dir", root]).stdout.trim();
  call(["install"]);
  call(["enable", plugin, "--activation", "manual"]);
  assert.deepEqual(readdirSync(home), ["bridge"]);
  const t3 = join(root, "fake-t3");
  writeFileSync(t3, echo.replace(/console\.log\(.*\);/, 'console.log(JSON.stringify({args:process.argv.slice(2),request:req}));')
    .replace('JSON.parse(readFileSync(0, "utf8"))', 'readFileSync(0, "utf8")'), { mode: 0o755 });
  const result = call(["run", "--plugin", "demo", "--project", root, "--provider", "test", "--model", "test",
    "--option", "effort=high", "greet me"], { env: { T3_BRIDGE_T3_BIN: t3 } });
  const data = JSON.parse(result.stdout);
  assert.deepEqual(data.args, ["thread", "start", "--provider", "test", "--model", "test", "--option", "effort=high", "--", root, "-"]);
  assert.equal(data.request, "Run t3-bridge call demo.hello and share its output.\n\ngreet me");
});

test("cron uses five fields and fires once at each minute boundary", () => {
  const schedules = new Schedules();
  const time = Date.UTC(2026, 11, 5, 10);
  const calls = [];
  const entries = [{ key: "a", cron: "*/1 * * * *", fire: due => calls.push(due) }];
  for (const offset of [1, 1500, 60_000, 60_001, 119_999, 120_000]) schedules.tick(time + offset, entries);
  assert.deepEqual(calls, [time + 60_000, time + 120_000]);
  assert.throws(() => nextSchedule("0 0 0 * * *", time), /five-field/);
});

test("serve polls T3 events, recovers from unauthorized and restarted sessions, and stores the cursor", async t => {
  const ctx = setup(t);
  const { state, root, call } = ctx;
  call(["install"]);
  call(["enable", example]);
  call(["enable", fixture(root, "input", { hooks: { "input.needed": "handler" } }, echo)]);
  let rebooted = false;
  let authenticated = false;
  let sawRestartCursor = false;
  const issued = [];
  const server = createServer(async (req, res) => {
    try {
      const body = JSON.parse(await readStream(req));
      assert.equal(req.url, "/mcp");
      assert.equal(req.headers["mcp-method"], "events/poll");
      assert.equal(req.headers["mcp-name"], body.params.name);
      assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
      assert.deepEqual(body.params._meta["io.modelcontextprotocol/clientCapabilities"],
        { extensions: { "io.modelcontextprotocol/events": {} } });
      if (req.headers.authorization === "Bearer expired") {
        authenticated = true;
        res.writeHead(401).end();
        return;
      }
      assert.equal(req.headers.authorization, "Bearer fresh");
      const { name, cursor } = body.params;
      issued.push([name, cursor]);
      const run = name === "thread.run_settled";
      const outcome = rebooted ? "failed" : "completed";
      const id = rebooted ? "second" : "first";
      const upcoming = rebooted ? "boot2.1" : "boot1.1";
      if (rebooted && cursor === "boot1.1") sawRestartCursor = true;
      const event = {
        eventId: id,
        timestamp: "2026-12-05T00:00:00.000Z",
        data: {
          type: name, threadId: id, projectId: "project", runId: "run", occurredAt: "2026-12-05T00:00:00.000Z",
          ...(run ? { outcome } : { requestId: "request", kind: "question" }),
        },
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {
        events: cursor === upcoming ? [] : [event], cursor: upcoming, hasMore: false, truncated: rebooted && cursor === "boot1.1",
      } }));
    } catch (error) {
      res.writeHead(500).end(error.message);
    }
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const token = value => writeJson(join(state, "mcp.json"), { endpoint: url + "/mcp", token: value });
  token("expired");
  const runner = await start(t, ctx, ["serve", "--t3-url", url]);
  await eventually(() => authenticated, "initial authentication did not happen");
  token("fresh");
  await eventually(() => records(state).length > 0 && call(["call", "journal.show"]).stdout.includes("first\tcompleted"), "first T3 events not delivered");
  const first = records(state)[0];
  assert.deepEqual(first.event, {
    threadId: "first", projectId: "project", runId: "run", requestId: "request", kind: "question",
    occurredAt: "2026-12-05T00:00:00.000Z",
  });
  runner.child.kill();
  assert.equal((await runner.done)[0], 0);
  assert.match(runner.errors(), /credential rejected/);
  const saved = readJson(join(state, "cursor.json"));
  assert.equal(saved.cursors["thread.run_settled"], "boot1.1");
  rebooted = true;
  const resumed = await start(t, ctx, ["serve", "--t3-url", url]);
  await eventually(() => call(["call", "journal.show"]).stdout.includes("second\tfailed"), "T3 poll did not recover");
  assert.ok(sawRestartCursor);
  assert.ok(issued.some(([name]) => name === "thread.needs_input"));
  call(["disable", "journal"]);
  assert.match(call(["call", "journal.show"], { code: 1 }).stderr, /Command not found/);
  resumed.child.kill();
  await resumed.done;
});

async function readStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test("outside MCP OAuth verifies callback state and exchanges a PKCE code", async t => {
  const ctx = setup(t);
  ctx.call(["install"]);
  let redirect;
  let challenge;
  const server = createServer(async (req, res) => {
    const answer = body => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    try {
      if (req.url === "/.well-known/oauth-authorization-server") {
        const base = "http://" + req.headers.host;
        answer({ authorization_endpoint: base + "/authorize", registration_endpoint: base + "/register", token_endpoint: base + "/token" });
      } else if (req.url === "/register") {
        const body = JSON.parse(await readStream(req));
        assert.equal(body.token_endpoint_auth_method, "none");
        [redirect] = body.redirect_uris;
        answer({ client_id: "bridge-client" });
      } else if (req.url === "/token") {
        const params = new URLSearchParams(await readStream(req));
        assert.equal(params.get("redirect_uri"), redirect);
        assert.equal(params.get("code"), "owner-approved");
        assert.equal(createHash("sha256").update(params.get("code_verifier")).digest("base64url"), challenge);
        answer({ token_type: "Bearer", access_token: "fixture-token" });
      } else res.writeHead(404).end();
    } catch (error) { res.writeHead(500).end(error.message); }
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const child = spawn(process.execPath, [cli, "auth", "--t3-url", url], { env: ctx.env, stdio: ["ignore", "pipe", "pipe"] });
  const done = once(child, "close");
  t.after(async () => { child.kill(); await done; });
  const read = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.match((await read.next()).value, /approve read-only/);
  const auth = new URL((await read.next()).value);
  challenge = auth.searchParams.get("code_challenge");
  assert.equal(auth.searchParams.get("scope"), "orchestration:read");
  assert.equal(auth.searchParams.get("redirect_uri"), redirect);
  assert.equal((await fetch(redirect + "?code=owner-approved&state=wrong")).status, 400);
  const good = new URL(redirect);
  good.search = new URLSearchParams({ code: "owner-approved", state: auth.searchParams.get("state"), iss: url });
  assert.equal((await fetch(good)).status, 200);
  assert.equal((await done)[0], 0);
  assert.deepEqual(readJson(join(ctx.state, "mcp.json")), { endpoint: url + "/mcp", token: "fixture-token" });
});
