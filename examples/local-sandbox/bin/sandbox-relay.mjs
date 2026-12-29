#!/usr/bin/env node
// The relay of one sandbox, started detached by `start` or by the sandbox's first provider process:
//   sandbox-relay.mjs <id>      (with T3_BRIDGE_HOME set)
// It listens on the Unix socket runs/<id>/sock/relay.sock, whose folder is the sandbox's only mount, and accepts only
// /mcp and /call there. It extends the sandbox's lease while a thread of it is running (lib/lease.mjs), and begins to
// write the page's status file (lib/page.mjs) when T3 has bound a new worker's thread. It stops by itself once the run
// is no longer starting or active, or on SIGTERM.
//
// Credentials. T3's MCP token stays here. Each provider process registers, over the control socket (0600, in the run's
// 0700 folder, which the sandbox does not see), the opaque credentials it handed the sandbox; a request needs exactly one
// `Authorization: Bearer <opaque>` naming a credential of a live provider process of this sandbox, and the relay sends
// T3 that process's own token. MCP session IDs are opaque per credential too.
//
// Authority. The relay passes `initialize`, `ping`, the protocol notifications and `tools/list` (whose result lists only
// the tools below), and `tools/call` only for `request_secret` and `send_to_user` with their allowed arguments. Every
// other method or tool is refused here, before T3 sees it. A `request_secret` result that names a delivery file is held
// until exactly that file has been copied to the same path in the sandbox.
//
// Calls. `t3-bridge call` in the sandbox (sandbox/t3-bridge) posts to /call, with `Authorization: Bearer <call
// credential>`; each provider process registers its own call credential with its folder on this machine and its T3
// thread. The body is three parts: the command name in base64, a newline, the caller's folder in the sandbox in base64, a
// newline, then the JSON input. Only the name and the input are used, and the folder is passed on as information. The
// relay runs this machine's `t3-bridge call <name> <input>` in the provider's folder, with its thread, without a
// terminal, under the bridge's own time limit for that command; this plugin's own commands are refused. The answer is
// one line "t3-bridge-call/1 <exit code> <stdout length>", then the command's stdout bytes, then its stderr; a refusal
// is the same, with exit code 1 and a `t3-bridge: <reason>` line on stderr. The log gets one line per call: name,
// thread, exit code and duration.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { constants } from "node:os";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, delay, identity, sameProcess, setting } from "../lib/common.mjs";
import { containerName, USER } from "../lib/container.mjs";
import { docker, dockerSpawn, killDocker } from "../lib/engine.mjs";
import { CALL_CREDENTIAL, OPAQUE } from "../lib/frames.mjs";
import { renewLease } from "../lib/lease.mjs";
import { beginStatusFile } from "../lib/page.mjs";
import { recordRelay, sandboxSocket, socketPath } from "../lib/relay.mjs";
import { ACTIVE, loadRun, runDir } from "../lib/runs.mjs";
import { bindings, databasePath } from "../lib/sessions.mjs";

process.umask(0o077);
const id = process.argv[2];
const home = bridgeHome();
const folder = runDir(id, home);
/** The relay log: events only, never a token, header, secret or body. */
const log = message => {
  try { appendFileSync(join(folder, "relay.log"), new Date().toISOString() + " " + message + "\n"); } catch {}
};

const SECRET_TOOL = "request_secret";
// The tools a worker may call, with the arguments it may pass. Both act on its own thread.
const ALLOWED_TOOLS = {
  [SECRET_TOOL]: new Set(["label", "reason", "url", "placeholder", "delivery", "value", "timeoutMs", "clientRequestId"]),
  send_to_user: new Set(["message"]),
};
const ALLOWED_METHODS = new Set(["initialize", "ping", "tools/list", "tools/call"]);
const ALLOWED_NOTIFICATIONS = new Set(["notifications/initialized", "notifications/cancelled", "notifications/progress"]);
const FORWARDED = new Set(["content-type", "accept", "mcp-protocol-version", "last-event-id"]);
const DROPPED = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "content-length", "set-cookie", "mcp-session-id", "www-authenticate"]);
const MAX_BODY = 16 << 20;
const SECRET_FILE = /^[0-9a-f]{32}$/;

let record = loadRun(id, home);
let stopping = false;
let timer = null;
let renewTimer = null;
let renewing = null;

// Credentials -------------------------------------------------------------------------------------------------------

const credentials = new Map(); // opaque -> {token, owner, sessions: Map(opaque session -> T3 session)}
const ownerKey = owner => owner.pid + ":" + owner.start + ":" + owner.boot;

function register(pid, mapping) {
  const owner = identity(pid);
  if (!owner || typeof mapping !== "object" || mapping === null || Array.isArray(mapping) || !Object.keys(mapping).length) return false;
  for (const [opaque, token] of Object.entries(mapping)) {
    if (!OPAQUE.test(opaque) || typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token) || OPAQUE.test(token)) return false;
    const current = credentials.get(opaque);
    if (current && ownerKey(current.owner) !== ownerKey(owner)) return false;
  }
  for (const [opaque, token] of Object.entries(mapping)) {
    credentials.set(opaque, { token, owner, sessions: credentials.get(opaque)?.sessions ?? new Map() });
  }
  return true;
}

const callCredentials = new Map(); // call credential -> {owner, cwd, thread}
const THREAD = /^[\x21-\x7e]{1,512}$/;

/** Registers a provider process's call credential with its folder on this machine and its T3 thread (or null). */
function registerCall(pid, credential, cwd, thread) {
  const owner = identity(pid);
  if (!owner || typeof credential !== "string" || !CALL_CREDENTIAL.test(credential)) return false;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.length > 4096 || cwd.includes("\0")) return false;
  if (thread !== null && (typeof thread !== "string" || !THREAD.test(thread))) return false;
  const current = callCredentials.get(credential);
  if (current && ownerKey(current.owner) !== ownerKey(owner)) return false;
  callCredentials.set(credential, { owner, cwd, thread });
  if (thread !== null) writeWhenBound(thread);
  return true;
}

const BINDING_LOOK = setting("BINDING_LOOK", 2000);
const BINDING_WAIT = setting("BINDING_WAIT", 60_000);
const seenThreads = new Set();

/**
 * Begins to write the page's status file once T3's records bind `thread` to this sandbox's provider instance, so that
 * the page tells its title before the reaper's next run. Does so once for each thread, gives up after BINDING_WAIT, and
 * never rejects: neither this relay nor a provider process waits for it.
 */
async function writeWhenBound(thread) {
  if (seenThreads.has(thread)) return;
  seenThreads.add(thread);
  const deadline = Date.now() + BINDING_WAIT;
  for (;;) {
    try {
      const bound = await bindings(record.instance, databasePath(record.settingsPath));
      if (bound.some(row => row.thread === thread)) return beginStatusFile(home);
    } catch {} // T3's records may be readable at the next look.
    if (Date.now() + BINDING_LOOK > deadline) return;
    await delay(BINDING_LOOK);
  }
}

function releaseOwner(pid) {
  const owner = identity(pid);
  for (const store of [credentials, callCredentials]) {
    for (const [key, entry] of store) {
      if (entry.owner.pid === pid && (!owner || ownerKey(entry.owner) === ownerKey(owner))) store.delete(key);
    }
  }
}

/** The registration of a call credential whose provider process still runs; an exited owner's is revoked at once. */
function liveCall(credential) {
  const entry = callCredentials.get(credential);
  if (!entry) return null;
  if (sameProcess(entry.owner)) return entry;
  callCredentials.delete(credential);
  return null;
}

/** The entry of a credential whose owner still runs; an exited owner's credentials are revoked at once. */
function live(opaque) {
  const entry = credentials.get(opaque);
  if (!entry) return null;
  if (sameProcess(entry.owner)) return entry;
  for (const [key, other] of credentials) if (ownerKey(other.owner) === ownerKey(entry.owner)) credentials.delete(key);
  return null;
}

function prune() {
  for (const opaque of [...credentials.keys()]) live(opaque);
  for (const credential of [...callCredentials.keys()]) liveCall(credential);
}

function sessionOut(entry, upstream) {
  for (const [mine, theirs] of entry.sessions) if (theirs === upstream) return mine;
  const mine = "t3s_" + randomBytes(24).toString("base64url");
  entry.sessions.set(mine, upstream);
  return mine;
}

// Review --------------------------------------------------------------------------------------------------------------

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolError = (id, text) => ({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } });
const isId = id => typeof id === "string" || Number.isInteger(id);

/** {allowed, reply, kind} for one client JSON-RPC message; kind "secret" or "tools" marks a response to settle. */
function review(message) {
  if (message === null || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") return { allowed: false };
  const { id, method } = message;
  if (method === undefined) return { allowed: isId(id) && ("result" in message || "error" in message) };
  if (typeof method !== "string") return { allowed: false };
  if (!isId(id)) return { allowed: ALLOWED_NOTIFICATIONS.has(method) };
  if (!ALLOWED_METHODS.has(method)) return { allowed: false, reply: rpcError(id, -32601, "local-sandbox: " + method + " is not available in a sandbox") };
  if (method === "tools/list") return { allowed: true, kind: "tools" };
  if (method !== "tools/call") return { allowed: true };
  const params = message.params;
  const name = params?.name;
  const args = params?.arguments ?? {};
  if (!Object.hasOwn(ALLOWED_TOOLS, name)) {
    return { allowed: false, reply: toolError(id, "local-sandbox: this tool is not available in a sandbox; a worker here may only use request_secret and send_to_user for its own thread") };
  }
  if (args === null || typeof args !== "object" || Array.isArray(args) || !Object.keys(args).every(key => ALLOWED_TOOLS[name].has(key))) {
    return { allowed: false, reply: toolError(id, "local-sandbox: " + name + " was called with arguments that are not available in a sandbox") };
  }
  return { allowed: true, kind: name === SECRET_TOOL ? "secret" : undefined };
}

/** {forward, refusal, kinds} for a POST body. */
function reviewBody(body) {
  let message;
  try { message = JSON.parse(body.toString("utf8")); } catch { return { forward: false }; }
  const batch = Array.isArray(message);
  const items = batch ? message : [message];
  if (!items.length) return { forward: false };
  const reviewed = items.map(review);
  if (reviewed.every(item => item.allowed)) {
    return { forward: true, kinds: new Map(items.flatMap((item, index) => reviewed[index].kind ? [[JSON.stringify(item.id), reviewed[index].kind]] : [])) };
  }
  const replies = items.flatMap((item, index) => {
    const reply = reviewed[index].reply ?? (item && typeof item === "object" && isId(item.id) && "method" in item
      ? rpcError(item.id, -32600, "local-sandbox: refused with another request of this batch") : null);
    return reply ? [reply] : [];
  });
  return { forward: false, refusal: replies.length ? (batch ? replies : replies[0]) : null };
}

/** What a request body asks for, for the log: method and tool names only. */
function names(body) {
  try {
    const message = JSON.parse(body.toString("utf8"));
    return [message].flat().slice(0, 8).map(item => [item?.method, item?.method === "tools/call" ? item?.params?.name : undefined]
      .filter(value => value !== undefined).map(value => typeof value === "string" && /^[A-Za-z0-9_./-]{1,64}$/.test(value) ? value : "?").join(" ") || "?").join(", ");
  } catch { return "not JSON"; }
}

// Secret delivery -----------------------------------------------------------------------------------------------------

function resultFile(result) {
  if (result === null || typeof result !== "object") return null;
  if (typeof result.structuredContent?.file === "string") return result.structuredContent.file;
  for (const part of Array.isArray(result.content) ? result.content : []) {
    if (part?.type !== "text") continue;
    try {
      const value = JSON.parse(part.text);
      if (typeof value?.file === "string") return value.file;
    } catch {}
  }
  return null;
}

/** `path` when it names a delivery file T3 wrote in its secrets folder; null otherwise. Nothing else is sent. */
function secretFile(path) {
  try {
    const secrets = realpathSync(record.secretsDir);
    if (!isAbsolute(path) || normalize(path) !== path || dirname(path) !== secrets || !SECRET_FILE.test(basename(path))) return null;
    const stat = lstatSync(path);
    return stat.isFile() && realpathSync(path) === path ? path : null;
  } catch { return null; }
}

const DELIVER = 'umask 077; mkdir -p "$1" 2>/dev/null; staged=$(mktemp "$1/.$2.XXXXXXXXXX") || exit 1; ' +
  'if cat > "$staged" && mv -f "$staged" "$1/$2"; then exit 0; fi; rm -f "$staged"; exit 1';
const MAKE_FOLDER = '[ -d "$1" ] || { mkdir -p "$1" && chmod 1777 "$1"; }';

/**
 * Copies the delivery file `path` to the same path in the sandbox, readable only by its user. The folder is made when it
 * is missing, by the container's root where the user may not.
 */
function copyToSandbox(path) {
  const container = containerName(id), dir = dirname(path);
  if (docker(["exec", "-u", USER, container, "sh", "-c", 'mkdir -p "$1" 2>/dev/null && [ -w "$1" ]', "sh", dir]).status !== 0) {
    docker(["exec", "-u", "0", container, "sh", "-c", MAKE_FOLDER, "sh", dir]);
  }
  return new Promise((resolve, reject) => {
    const child = dockerSpawn(["exec", "-i", "-u", USER, container, "sh", "-c", DELIVER, "sh", dir, basename(path)], { stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => killDocker(child, "SIGKILL"), 120_000);
    child.on("error", error => { clearTimeout(timer); reject(error); });
    child.on("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error("exit " + code)); });
    child.stdin.on("error", () => {});
    createReadStream(path).on("error", reject).pipe(child.stdin);
  });
}

async function settle(message) {
  if (message === null || typeof message !== "object" || !("result" in message)) return message;
  const named = resultFile(message.result);
  if (named === null) return message; // Declined, cancelled, timed out, or a secretRef: nothing to deliver.
  const path = secretFile(named);
  if (!path) {
    log("refused to deliver a file outside T3's secret delivery folder");
    return toolError(message.id, "local-sandbox did not deliver this secret file to the sandbox.");
  }
  try {
    await copyToSandbox(path);
  } catch {
    log("secret file delivery failed");
    return toolError(message.id, "local-sandbox could not deliver the secret file to the sandbox. Ask again with a new clientRequestId.");
  }
  log("delivered secret file " + basename(path) + " to " + id);
  return message;
}

function filterTools(message) {
  if (Array.isArray(message?.result?.tools)) message.result.tools = message.result.tools.filter(tool => Object.hasOwn(ALLOWED_TOOLS, tool?.name));
  return message;
}

async function settleBody(body, contentType, kinds) {
  const handle = async message => {
    if (Array.isArray(message)) return Promise.all(message.map(handle));
    const kind = message && typeof message === "object" ? kinds.get(JSON.stringify(message.id)) : undefined;
    if (kind === "secret") return settle(message);
    if (kind === "tools") return filterTools(message);
    return message;
  };
  const text = body.toString("utf8");
  if (contentType.startsWith("text/event-stream")) {
    const events = [];
    for (const event of text.split("\n\n")) {
      const lines = event.split("\n");
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, ""));
      if (!data.length) { events.push(event); continue; }
      let message;
      try { message = JSON.parse(data.join("\n")); } catch { events.push(event); continue; }
      events.push([...lines.filter(line => !line.startsWith("data:")), "data: " + JSON.stringify(await handle(message))].join("\n"));
    }
    return Buffer.from(events.join("\n\n"));
  }
  try { return Buffer.from(JSON.stringify(await handle(JSON.parse(text)))); }
  catch { return body; }
}

// Proxy ---------------------------------------------------------------------------------------------------------------

function deny(response, status) {
  response.writeHead(status, { "content-length": 0 });
  response.end();
}

function answer(response, value) {
  const data = Buffer.from(JSON.stringify(value));
  response.writeHead(200, { "content-type": "application/json", "content-length": data.length });
  response.end(data);
}

function readBody(request, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error("too large")); request.destroy(); }
      else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** The values of header `name` as the client sent them, duplicates included. */
function rawValues(request, name) {
  const values = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === name) values.push(request.rawHeaders[index + 1]);
  }
  return values;
}

// Calls -----------------------------------------------------------------------------------------------------------------

const MAX_INPUT = 128 * 1024;
const MAX_OUTPUT = 16 << 20;
const COMMAND_NAME = /^[a-z0-9][a-z0-9_.-]{0,199}$/;
const OWN_MANIFEST = join(dirname(fileURLToPath(import.meta.url)), "..", "plugin.json");

/** The answer to one call: its exit code, its stdout bytes and its stderr bytes, framed. */
function callAnswer(response, status, code, stdout, stderr) {
  const data = Buffer.concat([Buffer.from("t3-bridge-call/1 " + code + " " + stdout.length + "\n"), stdout, stderr]);
  response.writeHead(status, { "content-type": "application/octet-stream", "content-length": data.length });
  response.end(data);
}

function refuseCall(response, status, message, event = message) {
  log("refused a call: " + event);
  callAnswer(response, status, 1, Buffer.alloc(0), Buffer.from("t3-bridge: " + message + "\n"));
}

/** The commands this plugin's own manifest declares; they are never run from a sandbox. Unreadable: every name counts as own. */
function ownCommand(name) {
  try { return Object.hasOwn(JSON.parse(readFileSync(OWN_MANIFEST, "utf8")).commands ?? {}, name); }
  catch { return true; }
}

/** {name, callerDir, input} from a call body, or {error} with the reason it is refused. */
function parseCall(body) {
  const first = body.indexOf(10);
  const second = first < 0 ? -1 : body.indexOf(10, first + 1);
  if (second < 0) return { error: "the request is not a t3-bridge call" };
  const decode = part => {
    const text = part.toString("latin1");
    return /^[A-Za-z0-9+/]*={0,2}$/.test(text) ? Buffer.from(text, "base64").toString("utf8") : null;
  };
  const name = decode(body.subarray(0, first));
  const callerDir = decode(body.subarray(first + 1, second));
  if (name === null || callerDir === null || callerDir.length > 4096 || callerDir.includes("\0")) return { error: "the request is not a t3-bridge call" };
  const raw = body.subarray(second + 1);
  if (raw.length > MAX_INPUT) return { error: "its input is larger than 128 KiB", status: 413 };
  if (!COMMAND_NAME.test(name)) return { error: "it names no valid command" };
  let input;
  try { input = JSON.stringify(JSON.parse(raw.toString("utf8"))); } catch { return { error: "Invalid JSON argument", plain: true }; }
  return { name, callerDir, input };
}

/** The environment of the host's `t3-bridge call`: the relay's own, with the provider's folder and thread and the caller's folder in the sandbox and the sandbox's id. */
function callEnvironment(entry, callerDir) {
  const env = { ...process.env, PWD: entry.cwd, LOCAL_SANDBOX_CALLER_DIR: callerDir, LOCAL_SANDBOX_CALLER: id, T3_BRIDGE_HOME: home };
  if (entry.thread === null) delete env.T3CODE_THREAD_ID;
  else env.T3CODE_THREAD_ID = entry.thread;
  delete env.T3_BRIDGE_CALL_URL;
  delete env.T3_BRIDGE_CALL_TOKEN;
  return env;
}

/** Runs `t3-bridge call` for one call; resolves with {code, stdout, stderr}. Its own time limit is the only one. */
function runCall(cli, entry, name, input, callerDir) {
  return new Promise(resolvePromise => {
    let child;
    const failed = error => resolvePromise({ code: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("t3-bridge: the host could not run t3-bridge call: " + error.message + "\n") });
    try {
      child = spawn(process.execPath, [cli, "call", name, input], {
        cwd: entry.cwd, env: callEnvironment(entry, callerDir), detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) { return failed(error); }
    const out = [], err = [];
    let outSize = 0, errSize = 0;
    child.stdout.on("data", chunk => { if ((outSize += chunk.length) <= MAX_OUTPUT) out.push(chunk); });
    child.stderr.on("data", chunk => { if ((errSize += chunk.length) <= MAX_OUTPUT) err.push(chunk); });
    child.once("error", failed);
    child.once("close", (code, signal) => resolvePromise({
      code: code ?? 128 + (constants.signals[signal] ?? 0), stdout: Buffer.concat(out), stderr: Buffer.concat(err),
    }));
  });
}

async function handleCall(request, response) {
  if (request.method !== "POST") { request.resume(); return refuseCall(response, 405, "the call was refused: it must be a POST"); }
  const authorization = rawValues(request, "authorization");
  const match = authorization.length === 1 ? /^Bearer (t3c_[A-Za-z0-9_-]{43})$/.exec(authorization[0]) : null;
  const entry = match ? liveCall(match[1]) : null;
  if (!entry) {
    request.resume();
    return refuseCall(response, 403, "the call was refused: its credential is not one of a running worker process of this sandbox");
  }
  let body;
  try { body = await readBody(request, MAX_INPUT + 16 * 1024); }
  catch { return refuseCall(response, 413, "the call was refused: its input is larger than 128 KiB"); }
  const call = parseCall(body);
  if (call.error) return refuseCall(response, call.status ?? 400, (call.plain ? "" : "the call was refused: ") + call.error);
  if (ownCommand(call.name)) return refuseCall(response, 403, call.name + " cannot be called from a sandbox", "own command " + call.name);
  let current;
  try { current = loadRun(id, home); } catch { current = { state: "unknown" }; }
  if (current.state !== "active") return refuseCall(response, 403, "the call was refused: the sandbox " + id + " has ended");
  if (typeof current.bridgeCli !== "string" || !isAbsolute(current.bridgeCli)) {
    return refuseCall(response, 500, "the call was refused: the sandbox " + id + " does not know the bridge's CLI; start it with a t3-bridge that sets T3_BRIDGE_CLI");
  }
  if (!liveCall(match[1])) return refuseCall(response, 403, "the call was refused: its credential is not one of a running worker process of this sandbox");
  const began = Date.now();
  const result = await runCall(current.bridgeCli, entry, call.name, call.input, call.callerDir);
  log("call " + call.name + " thread " + (entry.thread ?? "-") + " exit " + result.code + " " + (Date.now() - began) + " ms");
  if (!response.destroyed) callAnswer(response, 200, result.code, result.stdout, result.stderr);
}

async function handle(request, response) {
  if (request.url === "/call") return handleCall(request, response);
  if (request.url !== "/mcp") { request.resume(); return deny(response, 404); }
  if (!["POST", "GET", "DELETE"].includes(request.method)) { request.resume(); return deny(response, 405); }
  const authorization = rawValues(request, "authorization");
  const match = authorization.length === 1 ? /^Bearer (t3b_[A-Za-z0-9_-]{43})$/.exec(authorization[0]) : null;
  const opaque = match?.[1];
  if (!opaque || !live(opaque)) { request.resume(); return deny(response, 403); }
  const sessions = rawValues(request, "mcp-session-id");
  if (sessions.length > 1) { request.resume(); return deny(response, 400); }
  let upstreamSession;
  if (sessions.length) {
    upstreamSession = live(opaque)?.sessions.get(sessions[0]);
    if (upstreamSession === undefined) { request.resume(); return deny(response, 404); }
  }
  let body;
  try { body = await readBody(request); } catch { return deny(response, 413); }
  let kinds = new Map();
  if (request.method === "POST") {
    const reviewed = reviewBody(body);
    if (!reviewed.forward) {
      log("refused an MCP request a sandbox may not make: " + names(body));
      return reviewed.refusal ? answer(response, reviewed.refusal) : deny(response, 403);
    }
    kinds = reviewed.kinds;
  }
  const entry = live(opaque);
  if (!entry) return deny(response, 403);
  const headers = Object.fromEntries(Object.entries(request.headers).filter(([key]) => FORWARDED.has(key)));
  headers.host = "127.0.0.1:" + record.t3Port;
  headers.authorization = "Bearer " + entry.token;
  if (upstreamSession !== undefined) headers["mcp-session-id"] = upstreamSession;
  if (request.method === "POST") headers["content-length"] = body.length;
  const upstream = httpRequest({ host: "127.0.0.1", port: record.t3Port, path: "/mcp", method: request.method, headers });
  upstream.on("error", () => { if (!response.headersSent) deny(response, 502); else response.destroy(); });
  upstream.on("response", async reply => {
    const kept = {};
    for (const [key, value] of Object.entries(reply.headers)) if (!DROPPED.has(key)) kept[key] = value;
    const issued = reply.headers["mcp-session-id"];
    if (typeof issued === "string" && /^[\x21-\x7e]{1,1024}$/.test(issued)) kept["mcp-session-id"] = sessionOut(entry, issued);
    if (request.method === "DELETE" && sessions.length && reply.statusCode < 300) entry.sessions.delete(sessions[0]);
    if (kinds.size) {
      const chunks = [];
      // The worker may drop its request, or T3 end, before the answer is complete.
      try { for await (const chunk of reply) chunks.push(chunk); } catch { return response.destroy(); }
      const data = await settleBody(Buffer.concat(chunks), reply.headers["content-type"] ?? "", kinds);
      response.writeHead(reply.statusCode, { ...kept, "content-length": data.length });
      return response.end(data);
    }
    if (reply.headers["content-length"] !== undefined) kept["content-length"] = reply.headers["content-length"];
    response.writeHead(reply.statusCode, kept);
    reply.on("error", () => response.destroy());
    reply.pipe(response);
  });
  response.on("close", () => upstream.destroy());
  upstream.end(request.method === "POST" ? body : undefined);
}

const proxy = createServer((request, response) => {
  handle(request, response).catch(() => { if (!response.headersSent) deny(response, 500); else response.destroy(); });
});

// Control socket ------------------------------------------------------------------------------------------------------

const control = createSocketServer(socket => {
  let data = "";
  socket.on("error", () => {});
  socket.on("data", chunk => {
    data += chunk;
    let at;
    while ((at = data.indexOf("\n")) >= 0) {
      const line = data.slice(0, at);
      data = data.slice(at + 1);
      let reply = { ok: false };
      try {
        const message = JSON.parse(line);
        if (message?.op === "ping") reply = { ok: true };
        else if (message?.op === "register" && Number.isSafeInteger(message.owner) && register(message.owner, message.credentials)) reply = { ok: true };
        else if (message?.op === "register-call" && Number.isSafeInteger(message.owner) &&
          registerCall(message.owner, message.credential, message.cwd, message.thread ?? null)) reply = { ok: true };
        else if (message?.op === "release" && Number.isSafeInteger(message.owner)) { releaseOwner(message.owner); reply = { ok: true }; }
      } catch {}
      socket.write(JSON.stringify(reply) + "\n");
    }
  });
});

// Renewal and life cycle ----------------------------------------------------------------------------------------------

async function renew() {
  if (renewing || stopping) return;
  renewing = renewLease(id, { home })
    .then(result => {
      if (result.renewed) log("lease extended to " + new Date(result.deadline * 1000).toISOString());
      else if (result.reason !== "not due") log("lease not extended: " + result.reason);
    })
    .catch(error => log("lease check failed: " + error.message))
    .finally(() => { renewing = null; });
}

function tick() {
  try { record = loadRun(id, home); } catch { record = { ...record, state: "unknown" }; }
  if (!ACTIVE.has(record.state)) return stop();
  prune();
}

function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  clearInterval(renewTimer);
  proxy.closeAllConnections?.();
  proxy.close();
  control.close();
  for (const path of [socketPath(id, home), sandboxSocket(id, home)]) { try { unlinkSync(path); } catch {} }
  log("relay stopped");
  process.exit(0);
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", () => {});

recordRelay(id, process.pid, home);
for (const path of [socketPath(id, home), sandboxSocket(id, home)]) {
  try { unlinkSync(path); } catch (error) {
    if (error.code !== "ENOENT") { log("relay cannot use its socket: " + error.code); process.exit(1); }
  }
}
for (const server of [control, proxy]) server.on("error", error => { log("relay socket failed: " + error.code); process.exit(1); });
proxy.listen(sandboxSocket(id, home), () => {
  // The sandbox's user has another uid than this one on some machines; the folders above keep others here out.
  chmodSync(sandboxSocket(id, home), 0o666);
  control.listen(socketPath(id, home), () => {
    log("relay ready");
    tick();
    timer = setInterval(tick, 2000);
    renewTimer = setInterval(renew, setting("RENEW_INTERVAL", 60_000));
  });
});
