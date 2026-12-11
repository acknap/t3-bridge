// Doubles for the boat-vm tests: a Boat CLI whose VMs are local folders, a `t3` CLI, a provider CLI for the VMs, and
// a T3 server (WebSocket RPC, MCP endpoint and its state database). Nothing here reaches Boat or a real T3.
//
// A "VM" is the folder FAKE_BOAT_ROOT/<vm>. `boat ssh` runs the command with `sh` in its `home` folder, with HOME set
// to it and FAKE_BOAT_ROOT/vmtools first on PATH; every occurrence of FAKE_BOAT_COORD (this machine's home, or several
// folders separated by ":") in the command is moved under the VM's `coord` folder, so a file written "at the same
// absolute path on the VM" lands in the VM folder. Every call is logged to FAKE_BOAT_ROOT/calls (arguments, whether BOAT_NO_UPDATE=1, and for ssh the names
// of its environment variables, never their values); ssh input is kept in FAKE_BOAT_ROOT/ssh-input/<n>.
// FAKE_BOAT_ROOT/fail.json holds failure rules: [{"cmd": "ssh", "contains": "text", "status": 1, "times": 1}].
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const FAKE_BOAT = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { spawn } from "node:child_process";
import { join } from "node:path";
const root = process.env.FAKE_BOAT_ROOT, coord = process.env.FAKE_BOAT_COORD;
const args = process.argv.slice(2);
const has = name => existsSync(join(root, name));
const text = name => readFileSync(join(root, name), "utf8").trim();
const entry = { args, noUpdate: process.env.BOAT_NO_UPDATE === "1" };
if (args[0] === "ssh") {
  entry.env = Object.keys(process.env).sort();
  if (has("probe")) entry.probeInEnv = Object.values(process.env).some(value => value.includes(text("probe")));
}
appendFileSync(join(root, "calls"), JSON.stringify(entry) + "\n");
const vms = () => has("vms.json") ? JSON.parse(text("vms.json")) : {};
const gone = vm => !(vm in vms()) || has(vm + "/gone");
const refuse = (status, code) => { console.log(JSON.stringify({ code, error: code + " (" + status + ")", event: "error", status })); process.exit(1); };
if (has("fail.json")) {
  const rules = JSON.parse(text("fail.json"));
  const joined = args.join(" ");
  const rule = rules.find(rule => rule.cmd === args[0] && (!rule.contains || joined.includes(rule.contains)) && (rule.times ?? 1) > 0);
  if (rule) {
    rule.times = (rule.times ?? 1) - 1;
    writeFileSync(join(root, "fail.json"), JSON.stringify(rules));
    process.stderr.write("fake boat: injected failure\n");
    process.exit(rule.status ?? 1);
  }
}
const operation = (id, vm, status) => console.log(JSON.stringify({ operation: { id, targetId: vm, kind: "sandbox", status } }));
switch (args[0]) {
  case "ssh": {
    const [vm, command] = args.slice(1);
    if (gone(vm)) { process.stderr.write("fake boat: no such VM\n"); process.exit(255); }
    const home = join(root, vm, "home");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, "ssh-input"), { recursive: true });
    const input = join(root, "ssh-input", String(readdirSync(join(root, "ssh-input")).length + 1));
    writeFileSync(input, "");
    // A real boat ssh passes none of this machine's environment to the VM.
    const env = { HOME: home, PATH: join(root, "vmtools") + ":" + process.env.PATH, LANG: "C" };
    const mapped = coord.split(":").reduce((text, folder) => text.replaceAll(folder, join(root, vm, "coord") + folder), command);
    const child = spawn("/bin/sh", ["-c", mapped], { env, cwd: home, stdio: ["pipe", "inherit", "inherit"] });
    process.stdin.on("data", data => { appendFileSync(input, data); child.stdin.write(data); });
    process.stdin.on("end", () => child.stdin.end());
    child.stdin.on("error", () => {});
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { child.kill(signal); });
    child.on("exit", (code, signal) => process.exit(code ?? 128));
    break;
  }
  case "new": {
    const name = args[args.indexOf("--name") + 1];
    let vm = has("next-id") ? text("next-id") : "bx_fake" + (Object.keys(vms()).length + 1);
    if (has("next-id")) unlinkSync(join(root, "next-id"));
    writeFileSync(join(root, "vms.json"), JSON.stringify({ ...vms(), [vm]: { name, environment: args[args.indexOf("--environment") + 1] } }));
    mkdirSync(join(root, vm, "home"), { recursive: true });
    if (!has("new-noid")) for (const event of ["created", "ready"]) console.log(JSON.stringify({ event, id: vm, name }));
    process.exit(has("new-status") ? Number(text("new-status")) : 0);
  }
  case "list":
    console.log(JSON.stringify({ sandboxes: Object.entries(vms()).filter(([vm]) => !gone(vm)).map(([id, { name }]) => ({ id, name })) }));
    process.exit(0);
  case "delete": {
    const vm = args[2];
    if (gone(vm)) refuse(404, "not_found");
    const ops = join(root, "ops");
    mkdirSync(ops, { recursive: true });
    const op = "bdop_" + (readdirSync(ops).filter(name => !name.includes(".")).length + 1);
    const status = has("delete-status") ? text("delete-status") : "completed";
    writeFileSync(join(ops, op), JSON.stringify({ vm, status }));
    if (status === "completed") writeFileSync(join(root, vm, "gone"), "");
    if (has("delete-lost")) process.exit(1);
    operation(op, vm, status);
    process.exit(0);
  }
  case "deletion": {
    const path = join(root, "ops", args[2]);
    if (!existsSync(path)) refuse(404, "not_found");
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (existsSync(path + ".next")) { data.status = readFileSync(path + ".next", "utf8").trim(); unlinkSync(path + ".next"); writeFileSync(path, JSON.stringify(data)); }
    if (data.status === "completed") writeFileSync(join(root, data.vm, "gone"), "");
    operation(args[2], data.vm, data.status);
    process.exit(0);
  }
  case "info":
    if (gone(args[1])) refuse(404, "not_found");
    console.log(JSON.stringify({ sandbox: { id: args[1], state: "idle" } }));
    process.exit(0);
  case "extend": {
    appendFileSync(join(root, "extends"), JSON.stringify(args) + "\n");
    if (has("extend-status")) refuse(500, "internal");
    const ttl = Number(args[args.indexOf("--ttl") + 1]);
    console.log(JSON.stringify({ sandbox: { id: args[1], archiveAfter: new Date(Date.now() + ttl * 1000).toISOString(), ttlSeconds: ttl } }));
    process.exit(0);
  }
  case "forward": {
    // As Boat CLI 1.0.111: with --reverse, --local is the port that listens inside the VM and --remote the port on
    // this machine it reaches; the forward event names them sandboxPort and localPort.
    const vm = args[1];
    if (!args.includes("--reverse") || has("forward-fail")) process.exit(2);
    const vmPort = Number(args[args.indexOf("--local") + 1]), hostPort = Number(args[args.indexOf("--remote") + 1]);
    appendFileSync(join(root, "forwards"), vm + " " + vmPort + " " + hostPort + " " + process.pid + "\n");
    const server = createServer(client => {
      const upstream = createConnection(hostPort, "127.0.0.1");
      client.pipe(upstream).pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    server.listen(vmPort, "127.0.0.1", () => console.log(JSON.stringify({ direction: "reverse", event: "forward", id: vm, localAddress: "127.0.0.1", localPort: hostPort, sandboxAddress: "127.0.0.1", sandboxPort: vmPort })));
    process.on("SIGTERM", () => process.exit(0));
    break;
  }
  default:
    process.exit(3);
}
`;

const FAKE_T3_CLI = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.FAKE_T3_ROOT;
const args = process.argv.slice(2);
appendFileSync(join(root, "calls"), JSON.stringify(args) + "\n");
if (args[0] === "auth" && args[1] === "session" && args[2] === "issue" && args.includes("--token-only")) {
  if (existsSync(join(root, "auth-fail"))) process.exit(1);
  console.log(readFileSync(join(root, "session-token"), "utf8").trim());
  process.exit(0);
}
if (args[0] === "thread" && args[1] === "show" && args[3] === "--json") {
  const threads = existsSync(join(root, "threads.json")) ? JSON.parse(readFileSync(join(root, "threads.json"), "utf8")) : {};
  if (!(args[2] in threads)) { console.error("Thread not found"); process.exit(1); }
  console.log(JSON.stringify({ thread: { id: args[2], status: threads[args[2]] }, messages: [] }));
  process.exit(0);
}
process.exit(3);
`;

// The provider CLI on a fake VM. `--version` prints a version; otherwise it logs its arguments, folder, the names of
// its environment variables, the call endpoint and credential it got, and each input line to $HOME/cli.log, echoes
// each input line on stdout, and exits at the end of its input (or at once with --exit N). It writes "cli-stderr" to
// stderr when given --stderr. `--run <command>` runs the command with sh in its own environment, as an agent's shell
// would, and exits with its status.
const FAKE_CLI = String.raw`#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("fakecli 9.9.9"); process.exit(0); }
const log = entry => appendFileSync(join(process.env.HOME, "cli.log"), JSON.stringify(entry) + "\n");
log({ args, cwd: process.cwd(), env: Object.keys(process.env).sort(), passed: Object.fromEntries(["T3CODE_THREAD_ID", "PASS_ME", "OTHER"].map(name => [name, process.env[name] ?? null])),
  call: { url: process.env.T3_BRIDGE_CALL_URL ?? null, token: process.env.T3_BRIDGE_CALL_TOKEN ?? null } });
if (args[0] === "--run") process.exit(spawnSync("/bin/sh", ["-c", args[1]], { stdio: "inherit" }).status ?? 1);
if (args.includes("--stderr")) process.stderr.write("cli-stderr\n");
if (args.includes("--exit")) process.exit(Number(args[args.indexOf("--exit") + 1]));
let rest = "";
process.stdin.on("data", data => {
  rest += data;
  let at;
  while ((at = rest.indexOf("\n")) >= 0) { const line = rest.slice(0, at); rest = rest.slice(at + 1); log({ line }); process.stdout.write("echo:" + line + "\n"); }
});
process.stdin.on("end", () => process.exit(0));
`;

function executable(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

export function installFakes({ tools, boatRoot, t3Root, sessionToken }) {
  for (const dir of [tools, boatRoot, join(boatRoot, "vmtools"), t3Root]) mkdirSync(dir, { recursive: true });
  executable(join(tools, "boat"), FAKE_BOAT);
  executable(join(tools, "t3"), FAKE_T3_CLI);
  executable(join(boatRoot, "vmtools", "fakecli"), FAKE_CLI);
  writeFileSync(join(t3Root, "session-token"), sessionToken + "\n");
}

export const boatCalls = boatRoot => existsSync(join(boatRoot, "calls"))
  ? readFileSync(join(boatRoot, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
export const t3Calls = t3Root => existsSync(join(t3Root, "calls"))
  ? readFileSync(join(t3Root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
/** Where an absolute path of this machine lands on a fake VM. */
export const vmPath = (boatRoot, vm, path) => join(boatRoot, vm, "coord", path);

// T3 server ------------------------------------------------------------------------------------------------------

const SESSIONS = "orchestration_v2_projection_provider_sessions";
const BINDINGS = "orchestration_v2_projection_provider_session_bindings";
const OUTBOX = "orchestration_v2_effect_outbox";
/** Some of the tools T3 lists on its MCP endpoint. */
export const TOOLS = ["request_secret", "send_to_user", "t3_thread_list", "t3_thread_send", "delegate_task", "t3_project_list"];

function frame(text) {
  const data = Buffer.from(text);
  const head = data.length < 126 ? Buffer.from([0x81, data.length])
    : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
    : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
  return Buffer.concat([head, data]);
}

/** Reads client frames (always masked) from `buffer`; returns [messages, rest]. */
function frames(buffer) {
  const messages = [];
  for (;;) {
    if (buffer.length < 2) break;
    const opcode = buffer[0] & 15;
    let length = buffer[1] & 127, offset = 2;
    if (length === 126) { if (buffer.length < 4) break; length = buffer.readUInt16BE(2); offset = 4; }
    else if (length === 127) { if (buffer.length < 10) break; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
    const masked = (buffer[1] & 128) !== 0;
    const total = offset + (masked ? 4 : 0) + length;
    if (buffer.length < total) break;
    const mask = masked ? buffer.subarray(offset, offset + 4) : null;
    const payload = Buffer.from(buffer.subarray(total - length, total));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    messages.push({ opcode, payload });
    buffer = buffer.subarray(total);
  }
  return [messages, buffer];
}

export class FakeT3 {
  /**
   * @param settingsPath T3's settings.json; server.getConfig lists its provider instances.
   * @param secretsDir where request_secret writes its delivery files.
   */
  constructor({ settingsPath, secretsDir, sessionToken, models = ["model-a", "model-b"], builtins = [] }) {
    Object.assign(this, { settingsPath, secretsDir, sessionToken, models, builtins });
    this.dbPath = join(settingsPath, "..", "statev2.sqlite");
    this.hidden = new Set();
    // Scripted rows: instance ID -> a list of field overrides; each server.getConfig takes the next, the last one stays.
    this.scripts = new Map();
    this.polls = new Map();
    this.tickets = new Set();
    this.rpcs = [];
    this.tokens = new Map();
    this.received = [];
    this.detachStatus = "succeeded";
    this.sequence = 0;
    mkdirSync(join(settingsPath, ".."), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`CREATE TABLE ${SESSIONS} (provider_session_id TEXT PRIMARY KEY, provider_instance_id TEXT, status TEXT);
      CREATE TABLE ${BINDINGS} (thread_id TEXT, provider_session_id TEXT);
      CREATE TABLE ${OUTBOX} (effect_id TEXT PRIMARY KEY, effect_type TEXT, status TEXT, thread_id TEXT, payload_json TEXT, created_at TEXT)`);
    db.close();
    this.server = createServer((request, response) => this.http(request, response));
    this.server.on("upgrade", (request, socket) => this.upgrade(request, socket));
  }

  async start() {
    await new Promise(resolve => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    return this;
  }

  close() {
    this.server.closeAllConnections?.();
    return new Promise(resolve => this.server.close(resolve));
  }

  db(fn) {
    const db = new DatabaseSync(this.dbPath);
    try { return fn(db); } finally { db.close(); }
  }

  /** A live session of `instance` bound to `threads`. */
  bind(instance, session, threads, status = "running") {
    this.db(db => {
      db.prepare(`INSERT INTO ${SESSIONS} VALUES (?, ?, ?)`).run(session, instance, status);
      for (const thread of threads) db.prepare(`INSERT INTO ${BINDINGS} VALUES (?, ?)`).run(thread, session);
    });
  }

  bindings(instance) {
    return this.db(db => db.prepare(`SELECT b.thread_id AS thread, b.provider_session_id AS session FROM ${BINDINGS} b JOIN ${SESSIONS} s ON s.provider_session_id = b.provider_session_id WHERE s.provider_instance_id = ?`).all(instance))
      .map(row => ({ ...row }));
  }

  /** An MCP bearer token T3 issued for `thread`. */
  issue(thread) {
    const token = createHash("sha256").update("token-" + thread).digest("hex");
    this.tokens.set(token, thread);
    return token;
  }

  providers() {
    let instances = {};
    try { instances = JSON.parse(readFileSync(this.settingsPath, "utf8")).providerInstances ?? {}; } catch {}
    return [...this.builtins, ...Object.entries(instances).map(([instanceId, entry]) => {
      const hidden = this.hidden.has(instanceId);
      const polls = (this.polls.get(instanceId) ?? 0) + 1;
      this.polls.set(instanceId, polls);
      const script = this.scripts.get(instanceId) ?? [];
      const { models = this.models, ...fields } = script.length ? script[Math.min(polls, script.length) - 1] : {};
      return {
        instanceId, driver: entry.driver, enabled: entry.enabled !== false, installed: !hidden, version: hidden ? null : "9.9.9",
        status: hidden ? "error" : "ready", auth: { status: hidden ? "unknown" : "authenticated" }, checkedAt: new Date().toISOString(),
        ...(hidden ? { message: "Not found" } : {}), ...fields, models: models.map(slug => ({ slug, name: slug })),
      };
    })];
  }

  rpc(tag, payload) {
    this.rpcs.push({ tag, payload });
    if (tag === "server.getConfig") return { providers: this.providers() };
    if (tag === "orchestration.dispatchCommand" && payload?.type === "provider-session.detach") {
      const effect = "effect:" + payload.commandId + ":provider-session.detach:" + payload.providerSessionId;
      this.db(db => {
        db.prepare(`INSERT INTO ${OUTBOX} VALUES (?, ?, ?, ?, ?, ?)`).run(effect, "provider-session.detach", this.detachStatus,
          payload.threadId, JSON.stringify({ providerSessionId: payload.providerSessionId }), new Date().toISOString());
        if (this.detachStatus === "succeeded") {
          db.prepare(`DELETE FROM ${BINDINGS} WHERE thread_id = ? AND provider_session_id = ?`).run(payload.threadId, payload.providerSessionId);
        }
      });
      return { sequence: ++this.sequence };
    }
    throw Object.assign(new Error("unknown"), { tag: "RpcUnknown" });
  }

  http(request, response) {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      if (request.method === "POST" && request.url === "/api/auth/websocket-ticket/rpc") {
        if (bearer !== this.sessionToken) return response.writeHead(401).end();
        const ticket = randomBytes(8).toString("hex");
        this.tickets.add(ticket);
        return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket }));
      }
      if (request.url === "/mcp") return this.mcp(request, response, body, bearer);
      response.writeHead(404).end();
    });
  }

  mcp(request, response, body, bearer) {
    let message = null;
    try { message = JSON.parse(body); } catch {}
    this.received.push({ method: request.method, headers: request.headers, message, bearer });
    const thread = this.tokens.get(bearer);
    if (!thread) return response.writeHead(401, { "content-length": 0 }).end();
    if (!message || message.id === undefined) return response.writeHead(202, { "content-length": 0 }).end();
    let result;
    const params = message.params ?? {};
    if (message.method === "tools/list") result = { tools: TOOLS.map(name => ({ name, inputSchema: { type: "object" } })) };
    else if (params.name === "request_secret") {
      const name = createHash("sha256").update(thread + "\0" + params.arguments?.clientRequestId).digest("hex").slice(0, 32);
      mkdirSync(this.secretsDir, { recursive: true });
      const file = join(this.secretsDir, name);
      writeFileSync(file, "value-for-" + thread, { mode: 0o600 });
      const value = { status: "saved", file };
      result = { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
    } else result = { content: [{ type: "text", text: "pong" }] };
    const data = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-" + thread, "set-cookie": "t3=internal", "content-length": Buffer.byteLength(data) });
    response.end(data);
  }

  upgrade(request, socket) {
    const url = new URL(request.url, "http://127.0.0.1");
    const ticket = url.searchParams.get("wsTicket");
    if (url.pathname !== "/ws" || !this.tickets.has(ticket) || url.searchParams.get("orchestrationProtocol") !== "2") {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    this.tickets.delete(ticket);
    const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", data => {
      let messages;
      [messages, pending] = frames(Buffer.concat([pending, data]));
      for (const { opcode, payload } of messages) {
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        if (opcode !== 1) continue;
        let request;
        try { request = JSON.parse(payload); } catch { continue; }
        if (request?._tag !== "Request") continue;
        let exit;
        try { exit = { _tag: "Success", value: this.rpc(request.tag, request.payload) }; }
        catch (error) { exit = { _tag: "Failure", cause: { _tag: "Fail", error: { _tag: error.tag ?? "Failure" } } }; }
        socket.write(frame(JSON.stringify({ _tag: "Exit", requestId: request.id, exit })));
      }
    });
  }
}

/** Writes `rules` (see the header) for the fake Boat CLI. */
export function failBoat(boatRoot, rules) {
  writeFileSync(join(boatRoot, "fail.json"), JSON.stringify(rules));
}

export function appendLine(path, line) {
  appendFileSync(path, line + "\n");
}
