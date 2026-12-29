import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { request } from "node:http";
import { join, resolve } from "node:path";
import test from "node:test";
import { containerDir, dockerCalls, engineCallCount } from "./fakes.mjs";
import { collect, entries, harness, plugin, readJson, until, wait, writeJson } from "./harness.mjs";

/** Runs the provider wrapper as T3 does, for sandbox `id`; writes `lines` to its input, then ends it unless `open`. */
function wrapper(h, id, args, { cwd = h.home, env = {}, lines = [], open = false } = {}) {
  const child = spawn(process.execPath, [join(plugin, "bin", "sandbox-provider.mjs"), ...args], { cwd, env: { ...h.env, T3_SANDBOX_RUN: id, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  child.stdin.on("error", () => {});
  for (const line of lines) child.stdin.write(line + "\n");
  if (!open) child.stdin.end();
  const done = new Promise(resolvePromise => child.on("close", (code, signal) => resolvePromise({ code, signal, stdout, stderr })));
  if (open) h.closers.push(() => { child.stdin.end(); child.kill("SIGTERM"); return done; });
  return { child, done, output: () => stdout };
}

const cliLog = (h, id) => {
  const path = join(containerDir(h.dockerRoot, id), "home", "cli.log");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
};
const linesOf = (h, id) => cliLog(h, id).filter(entry => entry.line).map(entry => JSON.parse(entry.line));
const everythingSent = h => readFileSync(join(h.dockerRoot, "calls"), "utf8") +
  entries(join(h.dockerRoot, "exec-input")).map(name => readFileSync(join(h.dockerRoot, "exec-input", name), "utf8")).join("\n");
const t3Url = h => "http://127.0.0.1:" + h.t3.port + "/mcp";
const alive = pid => { try { return !/\) Z /.test(readFileSync("/proc/" + pid + "/stat", "utf8")); } catch { return false; } };

/** A live provider process of the sandbox for `thread`: resolves with the log entry of its start. */
async function live(h, id, { args = ["--serve"], thread, cwd, env, lines } = {}) {
  const before = cliLog(h, id).filter(entry => entry.args).length;
  const started = wrapper(h, id, args, { cwd, env: { ...(thread ? { T3CODE_THREAD_ID: thread } : {}), ...env }, lines, open: true });
  const entry = await until("the provider starts", () => cliLog(h, id).filter(entry => entry.args)[before]);
  return { ...started, entry };
}

/** A live provider process with T3's MCP server in its first frame: resolves with T3's token and the opaque credential. */
async function liveMcp(h, id, thread) {
  const token = h.t3.issue(thread);
  const before = linesOf(h, id).length;
  const frame = { id: 1, method: "start", params: { mcp: { url: t3Url(h), headers: { authorization: "Bearer " + token } } } };
  const started = await live(h, id, { thread, lines: [JSON.stringify(frame)] });
  const sent = await until("the first frame arrives", () => linesOf(h, id)[before]);
  return { ...started, token, credential: sent.params.mcp.headers.authorization.slice(7) };
}

/** POSTs `message` to T3's MCP endpoint as the sandbox reaches it. */
async function mcp(record, credential, message, headers = {}) {
  const response = await fetch("http://127.0.0.1:" + record.port + "/mcp", {
    method: "POST", body: JSON.stringify(message),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(credential ? { authorization: "Bearer " + credential } : {}), ...headers },
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

// The wrapper ------------------------------------------------------------------------------------------------------

test("the wrapper runs the command in the sandbox's workspace with the same arguments, the passed variables and the template's variables file", async t => {
  const h = await harness(t);
  writeFileSync(join(h.data, "template", ".config", "t3-sandbox", "env"),
    "# a login\nTEMPLATE_LOGIN=a value=with = signs\nbad-name=x\nnot a variable\n\nPASS_ME=from the template\nT3_BRIDGE_CALL_TOKEN=forged\nLAST=no newline");
  const id = await h.start();
  const version = await wrapper(h, id, ["--version"]).done;
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout, "fakecli 9.9.9\n");
  const folder = join(h.home, "projects", "app");
  mkdirSync(folder, { recursive: true });
  const run = await wrapper(h, id, ["--stderr", "--exit", "3", "a b", "it's", ""], { cwd: folder, env: { T3CODE_THREAD_ID: "thread-1", PASS_ME: "passed value", NOT_PASSED: "kept here" } }).done;
  assert.equal(run.code, 3, run.stderr);
  assert.match(run.stderr, /cli-stderr/);
  const [entry] = cliLog(h, id);
  assert.deepEqual(entry.args, ["--stderr", "--exit", "3", "a b", "it's", ""]);
  assert.equal(entry.cwd, realpathSync(join(containerDir(h.dockerRoot, id), "workspace")));
  assert.equal(entry.env.T3CODE_THREAD_ID, "thread-1");
  assert.equal(entry.env.PASS_ME, "passed value", "a passed variable wins over the template's");
  assert.equal(entry.env.TEMPLATE_LOGIN, "a value=with = signs");
  assert.equal(entry.env.LAST, "no newline");
  assert.equal(entry.env.T3_BRIDGE_CALL_URL, "http://127.0.0.1:" + h.record(id).port + "/call");
  assert.match(entry.env.T3_BRIDGE_CALL_TOKEN, /^t3c_[A-Za-z0-9_-]{43}$/);
  for (const name of ["NOT_PASSED", "T3_SANDBOX_RUN", "bad-name", "T3_BRIDGE_HOME"]) assert.equal(name in entry.env, false, name);
  // Nothing mirrors this machine's folder in the sandbox.
  assert.equal(existsSync(join(containerDir(h.dockerRoot, id), "coord", h.home)), false);
  // Without a passed value, the template's variable stands.
  await wrapper(h, id, ["--exit", "0"]).done;
  assert.equal(cliLog(h, id)[1].env.PASS_ME, "from the template");
  // No value of a passed variable is on the engine's command line, which other users of this machine can read.
  assert.equal(readFileSync(join(h.dockerRoot, "calls"), "utf8").includes("passed value"), false);
  assert.equal(readFileSync(join(h.dockerRoot, "calls"), "utf8").includes(entry.env.T3_BRIDGE_CALL_TOKEN), false);
});

test("T3's bearer token reaches the sandbox in no argument, variable or frame, and a frame that still holds it is not sent", async t => {
  const h = await harness(t);
  const id = await h.start();
  const record = h.record(id);
  const token = h.t3.issue("thread-1");
  writeFileSync(join(h.dockerRoot, "probe"), token);
  const server = { name: "t3", url: t3Url(h), headers: { Authorization: "Bearer " + token } };
  const own = { type: "http", name: "own", url: "https://mcp.example.test/mcp", headers: [{ name: "Authorization", value: "Bearer users-own-token" }] };
  const relayUrl = "http://127.0.0.1:" + record.port + "/mcp";
  const shapes = [
    { mcpServers: [server], other: "kept" },
    { mcpServers: [{ url: t3Url(h), headers: [{ name: "Authorization", value: "Bearer " + token }, { name: "X-Other", value: "kept" }] }, own] },
    { mcpServers: [{ command: "/opt/x", env: [{ name: "ENDPOINT", value: t3Url(h) }, { name: "AUTH", value: "Bearer " + token }] }] },
  ];
  const run = await wrapper(h, id, ["--serve", "--mcp-config", JSON.stringify({ mcpServers: { t3: server } }), "--mcp-url", t3Url(h)], {
    env: { PASS_ME: "x", T3_MCP_URL: t3Url(h), T3_MCP_BEARER_TOKEN: token }, lines: [...shapes.map(params => JSON.stringify({ id: 1, params })), '{"plain":"frame"}'],
  }).done;
  assert.equal(run.code, 0, run.stderr);
  const [started] = cliLog(h, id);
  const opaque = JSON.parse(started.args[2]).mcpServers.t3.headers.Authorization;
  assert.match(opaque, /^Bearer t3b_[A-Za-z0-9_-]{43}$/);
  assert.equal(started.args[4], relayUrl);
  const [headers, listed, variables, plain] = linesOf(h, id);
  assert.deepEqual(headers.params, { mcpServers: [{ name: "t3", url: relayUrl, headers: { Authorization: opaque } }], other: "kept" });
  assert.deepEqual(listed.params.mcpServers, [{ url: relayUrl, headers: [{ name: "Authorization", value: opaque }, { name: "X-Other", value: "kept" }] }, own]);
  assert.deepEqual(variables.params.mcpServers[0].env, [{ name: "ENDPOINT", value: relayUrl }, { name: "AUTH", value: opaque }]);
  assert.deepEqual(plain, { plain: "frame" });

  // Frames that still hold the token after the rewriting: neither they nor what follows is sent.
  const escaped = [...token].map(c => "\\u00" + c.charCodeAt(0).toString(16)).join("");
  for (const frame of [JSON.stringify({ note: "copy " + token }), '{"note":"' + escaped + '"}', JSON.stringify({ url: t3Url(h), auth: [{ key: "Authorization", val: "Bearer " + token }] })]) {
    const before = linesOf(h, id).length;
    const leaked = await wrapper(h, id, ["--serve"], { lines: [JSON.stringify({ params: shapes[0] }), frame, '{"after":1}'] }).done;
    assert.notEqual(leaked.code, 0);
    assert.match(leaked.stderr, /T3 credential.*not passed to the sandbox/);
    assert.equal(linesOf(h, id).length, before + 1, "only the frame before it was sent");
  }
  // The same for an argument and for a passed variable.
  const argument = await wrapper(h, id, ["--mcp-config", JSON.stringify({ t3: server, note: token })]).done;
  assert.match(argument.stderr, /T3 credential.*not passed to the sandbox/);
  const variable = await wrapper(h, id, ["--mcp-config", JSON.stringify(server)], { env: { PASS_ME: "copy of " + token } }).done;
  assert.match(variable.stderr, /T3 credential.*not passed to the sandbox/);

  assert.equal(everythingSent(h).includes(token), false, "T3's token reached the engine");
  assert.ok(dockerCalls(h.dockerRoot).some(call => call.probe === false));
  assert.deepEqual(dockerCalls(h.dockerRoot).filter(call => call.probe), [], "T3's token was in an argument or variable of an engine call");
});

test("T3's MCP variables reach the sandbox with the relay's URL and an opaque token that the relay turns into T3's own", async t => {
  const h = await harness(t);
  const id = await h.start();
  const token = h.t3.issue("thread-env");
  const { entry } = await live(h, id, { thread: "thread-env", env: { T3_MCP_URL: t3Url(h), T3_MCP_BEARER_TOKEN: token } });
  assert.equal(entry.env.T3_MCP_URL, "http://127.0.0.1:" + h.record(id).port + "/mcp");
  assert.match(entry.env.T3_MCP_BEARER_TOKEN, /^t3b_[A-Za-z0-9_-]{43}$/);
  const answer = await mcp(h.record(id), entry.env.T3_MCP_BEARER_TOKEN, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(answer.body.result.tools.map(tool => tool.name).sort(), ["request_secret", "send_to_user"]);
  assert.equal(h.t3.received.at(-1).bearer, token);
  // Without them on this machine, the sandbox gets neither.
  const other = await live(h, id);
  assert.equal("T3_MCP_URL" in other.entry.env || "T3_MCP_BEARER_TOKEN" in other.entry.env, false);
});

test("the folder T3 starts the provider in becomes the workspace in arguments and frames", async t => {
  const h = await harness(t);
  const id = await h.start();
  const folder = join(h.home, "projects", "app");
  mkdirSync(folder, { recursive: true });
  const frame = { method: "session/new", params: { cwd: folder, roots: [folder, folder + "/sub"], text: "look at " + folder } };
  const run = await wrapper(h, id, ["--serve", "--add-dir=" + folder, "--cwd", folder, "--other=" + folder + "/sub"], { cwd: folder, lines: [JSON.stringify(frame)] }).done;
  assert.equal(run.code, 0, run.stderr);
  // The fake sandbox maps /workspace in arguments to its own folder, and leaves input as it is.
  const workspace = join(containerDir(h.dockerRoot, id), "workspace");
  assert.deepEqual(cliLog(h, id)[0].args.slice(0, 4), ["--serve", "--add-dir=" + workspace, "--cwd", workspace]);
  assert.deepEqual(linesOf(h, id)[0].params, { cwd: "/workspace", roots: ["/workspace", folder + "/sub"], text: "look at " + folder });
});

const freePort = () => new Promise(resolvePromise => {
  const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolvePromise(port)); });
});

test("a server port in the provider's arguments is reachable on this machine's loopback at the same port", async t => {
  const h = await harness(t);
  const id = await h.start();
  // A fake sandbox shares this machine's loopback, so its server and the pipe into it use a shifted port.
  h.env.FAKE_PORT_SHIFT = "1";
  for (const form of [port => ["serve", "--port=" + port], port => ["serve", "--port", String(port)]]) {
    const port = await freePort();
    const { entry, child, done, output } = await live(h, id, { args: form(port) });
    assert.deepEqual(entry.args, form(port), "the arguments reach the provider unchanged");
    await until("the provider listens", () => output().includes("listening"));
    child.stdin.end(); // T3 starts such a server without input; it keeps running.
    const ask = () => new Promise((resolvePromise, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write("hello"));
      let data = "";
      socket.on("data", chunk => { data += chunk; });
      socket.on("end", () => resolvePromise(data));
      socket.on("error", reject);
    });
    assert.deepEqual(await Promise.all([ask(), ask()]), ["served " + port + " hello", "served " + port + " hello"]);
    child.kill("SIGTERM");
    await done;
    await assert.rejects(ask(), /ECONNREFUSED/);
  }
  const taken = createServer();
  const port = await freePort();
  await new Promise(resolvePromise => taken.listen(port, "127.0.0.1", resolvePromise));
  const refused = await wrapper(h, id, ["serve", "--port=" + port]).done;
  taken.close();
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, new RegExp("port " + port));
});

test("terminating the wrapper ends the process it started in the sandbox, also one that ignores the end of its input", async t => {
  const h = await harness(t);
  const id = await h.start();
  const first = await live(h, id, { args: ["--stay"] });
  const second = await live(h, id, { args: ["--stay"] });
  first.child.stdin.end();
  await wait(300);
  assert.equal(alive(first.entry.pid), true, "the end of the input is passed on, not turned into a signal");
  first.child.kill("SIGTERM");
  const result = await first.done;
  assert.notEqual(result.code, 0);
  await until("the process in the sandbox ends", () => !alive(first.entry.pid));
  assert.equal(alive(second.entry.pid), true, "another provider process of the sandbox goes on");
});

test("the wrapper refuses an unknown or ended sandbox before any engine call", async t => {
  const h = await harness(t);
  const id = await h.start();
  const before = engineCallCount(h.dockerRoot);
  assert.match((await wrapper(h, "sb_nosuchrun1", ["--version"]).done).stderr, /sb_nosuchrun1/);
  assert.notEqual((await wrapper(h, "", ["--version"]).done).code, 0);
  writeJson(join(h.data, "runs", id + ".json"), { ...h.record(id), state: "ended" });
  const ended = await wrapper(h, id, ["--version"]).done;
  assert.notEqual(ended.code, 0);
  assert.match(ended.stderr, /has ended/);
  assert.equal(engineCallCount(h.dockerRoot), before);
});

// The relay --------------------------------------------------------------------------------------------------------

/** One request on the relay's own Unix socket, as the sandbox's listener makes it. */
function onSocket(h, id, path, { method = "POST", headers = {}, body = "" } = {}) {
  return new Promise((resolvePromise, reject) => {
    const call = request({ socketPath: join(h.data, "runs", id, "sock", "relay.sock"), path, method, headers: { "content-length": Buffer.byteLength(body), ...headers } }, response => {
      let text = "";
      response.on("data", data => { text += data; });
      response.on("end", () => resolvePromise({ status: response.statusCode, text }));
    });
    call.on("error", reject);
    call.end(body);
  });
}

test("the relay passes only the two T3 tools, on /mcp and /call alone, with T3's token added on this side", async t => {
  const h = await harness(t);
  const id = await h.start();
  const record = h.record(id);
  assert.deepEqual(entries(join(h.data, "runs", id, "sock")), ["relay.sock"]);
  const { token, credential } = await liveMcp(h, id, "thread-1");
  const authorization = { authorization: "Bearer " + credential, "content-type": "application/json" };
  const listed = await onSocket(h, id, "/mcp", { headers: authorization, body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }) });
  assert.deepEqual(JSON.parse(listed.text).result.tools.map(tool => tool.name), ["request_secret", "send_to_user"]);
  const call = (name, args, number = 9) => ({ jsonrpc: "2.0", id: number, method: "tools/call", params: { name, arguments: args } });
  const allowed = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    call("send_to_user", { message: "hello" }),
    call("request_secret", { label: "Key", reason: "deploy", delivery: "secretRef", clientRequestId: "c0" }),
  ];
  for (const message of allowed) {
    const before = h.t3.received.length;
    const answer = await mcp(record, credential, message);
    assert.ok(answer.status < 300, message.method + " " + answer.status);
    assert.equal(h.t3.received.length, before + 1, message.method + " reached T3");
    assert.equal(h.t3.received.at(-1).bearer, token);
    if (answer.headers.get("mcp-session-id")) assert.match(answer.headers.get("mcp-session-id"), /^t3s_/);
    assert.equal(answer.headers.get("set-cookie"), null);
  }
  const before = h.t3.received.length;
  for (const message of [
    { jsonrpc: "2.0", id: 6, method: "resources/list" }, call("t3_thread_list", {}), call("delegate_task", { task: "x" }),
    call("send_to_user", { message: "hi", threadId: "other" }), [{ jsonrpc: "2.0", id: 7, method: "ping" }, call("t3_thread_send", {})],
  ]) {
    const answer = await mcp(record, credential, message);
    assert.ok([answer.body].flat().every(reply => reply.error || reply.result?.isError), JSON.stringify(answer.body));
  }
  for (const [used, headers] of [[null, {}], ["t3b_" + "x".repeat(43), {}], [token, {}], [credential, { authorization: "Bearer " + credential + ", Bearer x" }]]) {
    assert.equal((await mcp(record, used, { jsonrpc: "2.0", id: 8, method: "ping" }, headers)).status, 403);
  }
  for (const path of ["/", "/api/auth/websocket-ticket/rpc", "/mcp/", "/mcp?x=1", "/ws", "/call/x"]) {
    assert.equal((await onSocket(h, id, path, { headers: authorization })).status, 404, path);
  }
  assert.equal(h.t3.received.length, before, "a refused request reached T3");
});

test("a request_secret delivery file arrives at the same path in the sandbox before the worker gets its answer", async t => {
  const h = await harness(t);
  const id = await h.start();
  const inSandbox = path => join(containerDir(h.dockerRoot, id), "coord", path);
  assert.equal(existsSync(inSandbox(h.t3home)), false, "the folder does not exist before a delivery");
  const { credential } = await liveMcp(h, id, "thread-2");
  const answer = await mcp(h.record(id), credential, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_secret", arguments: { label: "Key", delivery: "file", clientRequestId: "c1" } } });
  const { file } = answer.body.result.structuredContent;
  assert.equal(readFileSync(inSandbox(file), "utf8"), "value-for-thread-2");
  assert.equal(statSync(inSandbox(file)).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(h.dockerRoot, "calls"), "utf8").includes("value-for"), false);
});

/** A host plugin whose command records what it saw in $T3_BRIDGE_HOME/probe-seen and answers as its input asks. */
const PROBE = String.raw`#!/usr/bin/env node
import { appendFileSync, readFileSync, readlinkSync } from "node:fs";
const { name, input } = JSON.parse(readFileSync(0, "utf8")), env = process.env;
appendFileSync(env.T3_BRIDGE_HOME + "/probe-seen", JSON.stringify({ name, input, pwd: env.PWD, cwd: readlinkSync("/proc/" + process.ppid + "/cwd"),
  thread: env.T3CODE_THREAD_ID ?? null, dir: env.LOCAL_SANDBOX_CALLER_DIR, sandbox: env.LOCAL_SANDBOX_CALLER, inside: env.INSIDE ?? null, token: env.T3_BRIDGE_CALL_TOKEN ?? null }) + "\n");
if (input.stderr) process.stderr.write(input.stderr);
process.stdout.write(JSON.stringify(input.fail ? { ok: false, error: { message: input.fail } } : { ok: true, output: input.output }));
`;

/** This machine's bridge with the probe plugin and local-sandbox enabled, and a started sandbox. */
async function callSetup(h) {
  const probe = join(h.root, "probe");
  mkdirSync(join(probe, "bin"), { recursive: true });
  writeFileSync(join(probe, "bin", "probe.mjs"), PROBE, { mode: 0o755 });
  writeJson(join(probe, "plugin.json"), { apiVersion: 1, id: "probe", version: "1.0.0", description: "probe", commands: { "probe.run": { run: "bin/probe.mjs", description: "probe" } } });
  writeJson(join(h.bridge, "targets.json"), { skillFolders: ["~/.agentrc/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md"], providerCommands: { fakedriver: "fakecli" } });
  for (const args of [["install"], ["enable", probe], ["enable", "local-sandbox"]]) {
    const result = await collect(process.execPath, [resolve("dist/cli.js"), ...args], { env: h.env });
    assert.equal(result.code, 0, result.stderr);
  }
  return h.start({}, { T3CODE_THREAD_ID: "lead-thread", PWD: "/" });
}
const seen = h => existsSync(join(h.bridge, "probe-seen")) ? readFileSync(join(h.bridge, "probe-seen"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

/** Runs `t3-bridge <args>` in the sandbox with the variables a provider process has there. */
const sandboxBridge = (h, id, args, env) => collect("docker", ["exec", ...Object.keys(env).flatMap(name => ["-e", name]), "t3-sandbox-" + id, "/home/agent/.local/bin/t3-bridge", ...args], { env: { ...h.env, ...env } });
const callEnv = ({ entry }) => ({ T3_BRIDGE_CALL_URL: entry.env.T3_BRIDGE_CALL_URL, T3_BRIDGE_CALL_TOKEN: entry.env.T3_BRIDGE_CALL_TOKEN });

test("t3-bridge call in a sandbox runs another plugin's command on this machine and refuses this plugin's own", async t => {
  const h = await harness(t);
  const id = await callSetup(h);
  const folder = join(h.home, "projects", "app");
  mkdirSync(folder, { recursive: true });
  const caller = await live(h, id, { cwd: folder, thread: "thread-7" });
  const input = { output: "héllo\nwörld\n", stderr: "probe-stderr ü\n" };
  const args = ["call", "probe.run", JSON.stringify(input)];
  const inside = await sandboxBridge(h, id, args, { ...callEnv(caller), INSIDE: "from the sandbox" });
  const onHost = await collect(process.execPath, [resolve("dist/cli.js"), ...args], { env: h.env, cwd: folder });
  assert.deepEqual([inside.code, inside.stdout, inside.stderr], [0, onHost.stdout, onHost.stderr]);
  assert.deepEqual(seen(h)[0], {
    name: "probe.run", input, pwd: folder, cwd: folder, thread: "thread-7", dir: join(containerDir(h.dockerRoot, id), "workspace"), sandbox: id, inside: null, token: null,
  });
  const failing = await sandboxBridge(h, id, ["call", "probe.run", '{"fail":"probe says no"}'], callEnv(caller));
  assert.equal(failing.code, 1);
  assert.match(failing.stderr, /probe says no/);
  // As the agent's own shell runs it.
  const agent = await wrapper(h, id, ["--run", "t3-bridge call probe.run '{\"output\":\"via-agent\"}'"], { cwd: folder }).done;
  assert.deepEqual([agent.code, agent.stdout], [0, "via-agent\n"], agent.stderr);

  const before = seen(h).length;
  const refused = async (env, args, pattern) => {
    const result = await sandboxBridge(h, id, args, env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
  };
  for (const name of Object.keys(readJson(join(plugin, "plugin.json")).commands)) {
    await refused(callEnv(caller), ["call", name, JSON.stringify({ sandbox: id })], new RegExp(name.replace(".", "\\.") + " cannot be called from a sandbox"));
  }
  assert.equal(h.record(id).state, "active");
  const { credential } = await liveMcp(h, id, "thread-mcp");
  const killed = await live(h, id, { thread: "thread-killed" });
  killed.child.kill("SIGKILL");
  await killed.done;
  for (const token of ["t3c_" + "x".repeat(43), credential, killed.entry.env.T3_BRIDGE_CALL_TOKEN]) {
    await refused({ ...callEnv(caller), T3_BRIDGE_CALL_TOKEN: token }, ["call", "probe.run"], /the call was refused: .*credential/);
  }
  await refused(callEnv(caller), ["call", "probe.run", "not json"], /Invalid JSON argument/);
  await refused(callEnv(caller), ["list"], /only "call" works in a sandbox/);
  assert.equal(seen(h).length, before, "no refused call reached a command");
  assert.equal((await mcp(h.record(id), caller.entry.env.T3_BRIDGE_CALL_TOKEN, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403);
  const log = readFileSync(join(h.data, "runs", id, "relay.log"), "utf8");
  assert.match(log, /call probe\.run thread thread-7 exit 0 \d+ ms\n/);
  for (const text of ["héllo", "probe says no", caller.entry.env.T3_BRIDGE_CALL_TOKEN]) assert.equal(log.includes(text), false);
});

test("the relay runs detached, and after it was killed a running provider's credentials work again", async t => {
  const h = await harness(t);
  const id = await callSetup(h);
  const caller = await liveMcp(h, id, "thread-4");
  const pidFile = join(h.data, "runs", id, "relay.pid");
  const { pid } = readJson(pidFile);
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  assert.equal(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]), pid, "the relay leads its own session");
  process.kill(pid, "SIGKILL");
  await until("a new relay answers calls", async () => (await sandboxBridge(h, id, ["call", "probe.run"], callEnv(caller))).code === 0);
  assert.notEqual(readJson(pidFile).pid, pid);
  await until("a new relay answers T3's tools", async () => (await mcp(h.record(id), caller.credential, { jsonrpc: "2.0", id: 1, method: "ping" })).status === 200);
});

test("a worker that drops a request while T3 is still answering does not end the relay", async t => {
  const h = await harness(t);
  const id = await h.start();
  const { credential } = await liveMcp(h, id, "thread-5");
  const { pid } = readJson(join(h.data, "runs", id, "relay.pid"));
  h.t3.hold = true;
  const before = h.t3.received.length;
  const abort = new AbortController();
  const dropped = fetch("http://127.0.0.1:" + h.record(id).port + "/mcp", {
    method: "POST", signal: abort.signal, headers: { "content-type": "application/json", authorization: "Bearer " + credential },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_secret", arguments: { label: "Key" } } }),
  }).catch(() => {});
  await until("the request reaches T3", () => h.t3.received.length > before);
  await wait(200);
  abort.abort();
  await dropped;
  await wait(500);
  h.t3.hold = false;
  assert.equal(alive(pid), true);
  assert.equal((await mcp(h.record(id), credential, { jsonrpc: "2.0", id: 2, method: "ping" })).status, 200);
});

// The lease --------------------------------------------------------------------------------------------------------

test("the lease is extended only at renewBelowSeconds left, only while a bound thread is running, and never past the maximum", async t => {
  const h = await harness(t);
  const id = await h.start();
  const path = join(h.data, "leases", id + ".json");
  const first = readJson(path);
  const renew = async now => {
    const script = "import { renewLease } from " + JSON.stringify(join(plugin, "lib", "lease.mjs")) + "; console.log(JSON.stringify(await renewLease(" + JSON.stringify(id) + ", { now: " + now + " })));";
    const result = await collect(process.execPath, ["--input-type=module", "-e", script], { env: h.env });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).renewed;
  };
  const due = first.deadline - 900;
  const threads = states => writeJson(join(h.t3Root, "threads.json"), states);
  assert.equal(await renew(due), false, "no thread is bound");
  h.t3.bind("sandbox-" + id, "session-1", ["thread-a", "thread-b"]);
  h.t3.bind("src", "session-2", ["thread-other"]);
  threads({ "thread-a": "idle", "thread-b": "ready", "thread-other": "running" });
  assert.equal(await renew(due), false, "no bound thread is running");
  threads({ "thread-a": "idle" });
  assert.equal(await renew(due), false, "a thread's status is unknown");
  threads({ "thread-a": "idle", "thread-b": "running" });
  assert.equal(await renew(due - 1), false, "901 s are left");
  assert.equal(await renew(first.deadline), false, "the deadline has passed");
  assert.deepEqual(readJson(path), first);
  assert.equal(await renew(due), true);
  assert.deepEqual(readJson(path), { createdAt: first.createdAt, deadline: due + 3600 });

  // An extension that would pass the maximum lifetime is not made; one that ends exactly at it is, and none follows.
  const last = first.createdAt + 43200;
  writeJson(path, { ...first, deadline: last - 2700 });
  assert.equal(await renew(last - 3599), false, "it would end 1 s past the maximum");
  assert.equal(readJson(path).deadline, last - 2700);
  assert.equal(await renew(last - 3600), true);
  assert.equal(readJson(path).deadline, last);
  assert.equal(await renew(last - 100), false);
  assert.equal(readJson(path).deadline, last);

  // A missing lease record is not written again: the reaper releases that sandbox.
  rmSync(path);
  assert.equal(await renew(due), false);
  assert.equal(existsSync(path), false);
});

test("the relay renews the lease by itself, and a config value changes the durations", async t => {
  const h = await harness(t);
  const id = await h.start({ leaseSeconds: 50, renewBelowSeconds: 50, maxLifetimeSeconds: 600 }, { LOCAL_SANDBOX_RENEW_INTERVAL_MS: "200" });
  const path = join(h.data, "leases", id + ".json");
  const first = readJson(path);
  assert.equal(first.deadline - first.createdAt, 50);
  await wait(600);
  assert.deepEqual(readJson(path), first);
  h.t3.bind("sandbox-" + id, "session-1", ["thread-a"]);
  writeJson(join(h.t3Root, "threads.json"), { "thread-a": "running" });
  await until("the relay extends the lease", () => readJson(path).deadline > first.deadline);
  assert.ok(readJson(path).deadline <= first.createdAt + 600);
});

// The status file of the page ------------------------------------------------------------------------------------------

const OLD = "2020-01-01T00:00:00Z";

/**
 * A sandbox whose relay looks for a new thread's binding every 100 ms for 2 s. Its status file, as `start` left it, is
 * marked with an old time, so that a later write shows; no reaper runs.
 */
async function watched(t) {
  const h = await harness(t);
  const id = await h.start({}, { LOCAL_SANDBOX_BINDING_LOOK_MS: "100", LOCAL_SANDBOX_BINDING_WAIT_MS: "2000" });
  const file = join(h.data, "page", "status.json");
  const age = () => writeJson(file, { ...readJson(file), written: OLD });
  await until("the start is in the file", () => existsSync(file) && readJson(file).sandboxes[0]?.state === "active");
  age();
  writeJson(join(h.t3Root, "threads.json"), { "thread-1": { status: "running", title: "Fix the parser" }, "thread-2": { status: "running", title: "Test it" } });
  return {
    h, id, file, age, bind: (thread, session = "session-1") => h.t3.bind("sandbox-" + id, session, [thread]),
    written: () => readJson(file).written, title: () => readJson(file).sandboxes[0].thread?.title,
  };
}

/** Whether the provider process and the relay of sandbox `id` still do their work. */
async function working(h, id, provider) {
  provider.child.stdin.write('{"still":"here"}\n');
  await until("the provider answers", () => provider.output().includes('echo:{"still":"here"}'));
  assert.equal((await fetch("http://127.0.0.1:" + h.record(id).port + "/mcp", { method: "POST" })).status, 403, "the relay answers");
  assert.equal(provider.child.exitCode, null);
}

test("a new worker's thread is in the page's status file once T3 has bound it, without the reaper, and is written once", async t => {
  const { h, id, age, bind, written, title } = await watched(t);
  bind("thread-1");
  const provider = await live(h, id, { thread: "thread-1" });
  await until("the title is in the file", () => title() === "Fix the parser");
  assert.notEqual(written(), OLD);
  // The provider process registers again every 200 ms here, and another process of the same thread is no new thread.
  age();
  await live(h, id, { thread: "thread-1" });
  await wait(1000);
  assert.equal(written(), OLD, "no second write for the same thread");
  bind("thread-2", "session-2");
  await live(h, id, { thread: "thread-2" });
  await until("the next thread begins a write", () => written() !== OLD);
  await working(h, id, provider);
});

test("a thread that T3 binds a second after its worker started still gets its title into the status file", async t => {
  const { h, id, bind, written, title } = await watched(t);
  await live(h, id, { thread: "thread-1" });
  await wait(1000);
  assert.equal(written(), OLD, "nothing is written before the binding");
  bind("thread-1");
  await until("the title is in the file", () => title() === "Fix the parser");
});

test("a provider process without a thread, and a thread T3 never binds, begin no write of the status file", async t => {
  const { h, id, bind, written } = await watched(t);
  bind("thread-2");
  await live(h, id);
  await wait(1000);
  assert.equal(written(), OLD, "no thread id");
  const provider = await live(h, id, { thread: "thread-1" });
  await wait(2500);
  assert.equal(written(), OLD, "not bound: another thread's binding does not count");
  bind("thread-1", "session-2");
  await wait(1000);
  assert.equal(written(), OLD, "the relay no longer looks");
  await working(h, id, provider);
});

test("a status file that cannot be written, or T3's records that cannot be read, stop neither the relay nor a provider process", async t => {
  const { h, id, file, bind } = await watched(t);
  rmSync(join(h.data, "page"), { recursive: true });
  writeFileSync(join(h.data, "page"), "not a folder");
  bind("thread-1");
  const provider = await live(h, id, { thread: "thread-1" });
  await wait(1000);
  await working(h, id, provider);
  rmSync(h.t3.dbPath);
  const other = await live(h, id, { thread: "thread-2" });
  await wait(500);
  await working(h, id, other);
  assert.equal(existsSync(file), false);
});
