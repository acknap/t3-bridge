#!/usr/bin/env node
// The relay of one boat-vm run, started detached by `start` or by the run's first provider process:
//   boat-relay.mjs <vm>      (with T3_BRIDGE_HOME set)
// It holds the run's only reverse forward (`boat forward --reverse`): the VM's port remotePort reaches a loopback proxy
// here that accepts only /mcp. It stops by itself once the run is no longer starting or active, or on SIGTERM.
//
// Credentials. T3's MCP token stays here. Each provider process registers, over the run's control socket (0600, in the
// run's 0700 folder), the opaque credentials it handed the VM; a request needs exactly one `Authorization: Bearer
// <opaque>` naming a credential of a live provider process of this run, and the relay sends T3 that process's own
// token. MCP session IDs are opaque per credential too.
//
// Authority. The relay passes `initialize`, `ping`, the protocol notifications and `tools/list` (whose result lists only
// the tools below), and `tools/call` only for `request_secret` and `send_to_user` with their allowed arguments. Every
// other method or tool is refused here, before T3 sees it. A `request_secret` result that names a delivery file is held
// until exactly that file has been copied to the same path on the VM.
import { randomBytes } from "node:crypto";
import { appendFileSync, createReadStream, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { boatSpawn } from "../lib/boat.mjs";
import { quote } from "../lib/bootstrap.mjs";
import { bridgeHome, identity, sameProcess, setting } from "../lib/common.mjs";
import { OPAQUE } from "../lib/frames.mjs";
import { recordRelay, socketPath } from "../lib/relay.mjs";
import { checkRenewal } from "../lib/renewal.mjs";
import { ACTIVE, loadRun, runDir } from "../lib/runs.mjs";

process.umask(0o077);
const vm = process.argv[2];
const home = bridgeHome();
const folder = runDir(vm, home);
/** The relay log: events only, never a token, header, secret or body. */
const log = message => {
  try { appendFileSync(join(folder, "relay.log"), new Date().toISOString() + " " + message + "\n"); } catch {}
};

const SECRET_TOOL = "request_secret";
// The tools a worker may call, with the arguments it may pass (t3-boat v1.0.2's list). Both act on its own thread.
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

let record = loadRun(vm, home);
let stopping = false;
let forward = null;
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

function releaseOwner(pid) {
  const owner = identity(pid);
  for (const [opaque, entry] of credentials) {
    if (entry.owner.pid === pid && (!owner || ownerKey(entry.owner) === ownerKey(owner))) credentials.delete(opaque);
  }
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
  if (!ALLOWED_METHODS.has(method)) return { allowed: false, reply: rpcError(id, -32601, "boat-vm: " + method + " is not available to a Boat worker") };
  if (method === "tools/list") return { allowed: true, kind: "tools" };
  if (method !== "tools/call") return { allowed: true };
  const params = message.params;
  const name = params?.name;
  const args = params?.arguments ?? {};
  if (!Object.hasOwn(ALLOWED_TOOLS, name)) {
    return { allowed: false, reply: toolError(id, "boat-vm: this tool is not available to a Boat worker; it may only use request_secret and send_to_user for its own thread") };
  }
  if (args === null || typeof args !== "object" || Array.isArray(args) || !Object.keys(args).every(key => ALLOWED_TOOLS[name].has(key))) {
    return { allowed: false, reply: toolError(id, "boat-vm: " + name + " was called with arguments a Boat worker may not pass") };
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
      ? rpcError(item.id, -32600, "boat-vm: refused with another request of this batch") : null);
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

/** The VM command that writes standard input to `path` atomically, readable only by the VM user. */
function deliverCommand(path) {
  const dir = quote(dirname(path));
  const staging = quote(join(dirname(path), "." + basename(path) + ".XXXXXXXXXX"));
  return "umask 077; mkdir -p " + dir + " && chmod 700 " + dir + " || exit 1; staged=$(mktemp " + staging + ") || exit 1; " +
    "trap 'rm -f \"$staged\"; exit 1' HUP INT TERM; if cat > \"$staged\" && mv -f \"$staged\" " + quote(path) + "; then exit 0; fi; rm -f \"$staged\"; exit 1";
}

function copyToVm(path) {
  return new Promise((resolve, reject) => {
    const child = boatSpawn(["ssh", vm, deliverCommand(path)], { stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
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
    return toolError(message.id, "boat-vm did not deliver this secret file to the worker VM.");
  }
  try {
    await copyToVm(path);
  } catch {
    log("secret file delivery failed");
    return toolError(message.id, "boat-vm could not deliver the secret file to the worker VM. Ask again with a new clientRequestId.");
  }
  log("delivered secret file " + basename(path) + " to " + vm);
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

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error("too large")); request.destroy(); }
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

async function handle(request, response) {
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
      log("refused an MCP request a Boat worker may not make: " + names(body));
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
      for await (const chunk of reply) chunks.push(chunk);
      const data = await settleBody(Buffer.concat(chunks), reply.headers["content-type"] ?? "", kinds);
      response.writeHead(reply.statusCode, { ...kept, "content-length": data.length });
      return response.end(data);
    }
    if (reply.headers["content-length"] !== undefined) kept["content-length"] = reply.headers["content-length"];
    response.writeHead(reply.statusCode, kept);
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
        if (message?.op === "ping") reply = { ok: true, port: proxy.address().port };
        else if (message?.op === "register" && Number.isSafeInteger(message.owner) && register(message.owner, message.credentials)) reply = { ok: true };
        else if (message?.op === "release" && Number.isSafeInteger(message.owner)) { releaseOwner(message.owner); reply = { ok: true }; }
      } catch {}
      socket.write(JSON.stringify(reply) + "\n");
    }
  });
});

// Forward, renewal and life cycle -------------------------------------------------------------------------------------

function startForward() {
  const port = proxy.address().port;
  forward = boatSpawn(["forward", vm, "--reverse", "--json", "--bind", "127.0.0.1", "--local", String(record.remotePort), "--remote", String(port)], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  forward.on("error", () => {});
  let rest = "";
  forward.stdout.on("data", chunk => {
    rest += chunk;
    let at;
    while ((at = rest.indexOf("\n")) >= 0) {
      let event = null;
      try { event = JSON.parse(rest.slice(0, at)); } catch {}
      rest = rest.slice(at + 1);
      if (event?.event !== "forward") continue;
      // With --reverse, Boat reports the VM's port as sandboxPort and this machine's as localPort.
      if ((event.id ?? vm) === vm && event.sandboxPort === record.remotePort && event.localPort === port) {
        log("reverse forward ready: VM 127.0.0.1:" + record.remotePort + " -> relay");
      } else {
        log("reverse forward refused: Boat reported other ports than the run's; relay stops");
        stop();
      }
    }
  });
  log("reverse forward started: VM 127.0.0.1:" + record.remotePort + " -> relay");
}

let extendChild = null;
async function renew() {
  if (renewing || stopping) return;
  renewing = checkRenewal(vm, { home, onChild: child => { extendChild = child; } })
    .then(result => {
      if (result.renewed) log("renewed " + vm + ": " + result.reason);
      else if (result.reason !== "not due") log("not renewed: " + result.reason);
    })
    .catch(error => log("renewal check failed: " + error.constructor.name))
    .finally(() => { renewing = null; extendChild = null; });
}

function tick() {
  try { record = loadRun(vm, home); } catch { record = { ...record, state: "unknown" }; }
  if (!ACTIVE.has(record.state)) return stop();
  prune();
  if (!forward || forward.exitCode !== null || forward.signalCode !== null) {
    if (forward) log("reverse forward exited with status " + (forward.exitCode ?? forward.signalCode) + "; restarting");
    startForward();
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  clearInterval(renewTimer);
  try { extendChild?.kill("SIGKILL"); } catch {}
  const finish = () => {
    proxy.closeAllConnections?.();
    proxy.close();
    control.close();
    try { unlinkSync(socketPath(vm, home)); } catch {}
    log("relay stopped");
    process.exit(0);
  };
  if (forward && forward.exitCode === null && forward.signalCode === null) {
    const kill = setTimeout(() => forward.kill("SIGKILL"), 5000);
    forward.once("exit", () => { clearTimeout(kill); finish(); });
    forward.kill("SIGTERM");
  } else finish();
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", () => {});

recordRelay(vm, process.pid, home);
try { unlinkSync(socketPath(vm, home)); } catch (error) {
  if (error.code !== "ENOENT") { log("relay cannot use its control socket: " + error.code); process.exit(1); }
}
control.on("error", error => { log("relay control socket failed: " + error.code); process.exit(1); });
proxy.listen(0, "127.0.0.1", () => {
  control.listen(socketPath(vm, home), () => {
    log("relay ready");
    tick();
    timer = setInterval(tick, 2000);
    renewTimer = setInterval(renew, setting("RENEW_INTERVAL", 60_000));
  });
});
