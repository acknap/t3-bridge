#!/usr/bin/env node
// The binary of a sandbox's T3 provider instance sandbox-<id>: T3 starts it exactly as it would start the provider CLI,
// for sessions and for its own probes (`--version` and the rest), with T3_SANDBOX_RUN naming the sandbox. It runs the
// provider's command with the same arguments in the sandbox's workspace through `docker exec`, with standard input,
// output and error passed through and the exit status relayed.
//
// What reaches the sandbox: T3CODE_THREAD_ID, the variables the config passEnv names, and the ones below. Values travel
// in the environment of the `docker` client, never on its command line. Arguments and frames that hand the provider T3's
// MCP endpoint are rewritten to the relay (lib/frames.mjs); so are T3_MCP_URL and T3_MCP_BEARER_TOKEN, for a provider
// that gets the endpoint as variables. T3's token never leaves this side: what would carry it is not sent, and the
// wrapper ends with an error. T3_BRIDGE_CALL_URL and T3_BRIDGE_CALL_TOKEN let `t3-bridge call` in the sandbox run plugin
// commands here (bin/sandbox-relay.mjs).
//
// A provider that T3 starts as a server, with a port in its arguments, is reachable on this machine's 127.0.0.1 at that
// port: the wrapper listens there and pipes each connection into the sandbox.
//
// The end of the input is passed on. When this process is terminated, the process it started in the sandbox ends too.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkId, RUN_ENV, setting } from "../lib/common.mjs";
import { containerName, program } from "../lib/container.mjs";
import { dockerSpawn, killDocker } from "../lib/engine.mjs";
import { newCallCredential, Rewriter } from "../lib/frames.mjs";
import { callRelay, ensureRelay } from "../lib/relay.mjs";
import { admit, ended, loadRun, runLock, untrack } from "../lib/runs.mjs";

process.umask(0o077);
const GRACE = setting("PROVIDER_GRACE", 8000);
/** How often the credentials are registered again, so they work again after the relay restarts. */
const REFRESH = setting("CALL_REFRESH", 5000);
/** Variables only this wrapper sets: neither passEnv nor the template's file replaces them. */
const OWN = ["T3_BRIDGE_CALL_URL", "T3_BRIDGE_CALL_TOKEN", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN"];

/** The bridge home of the plugin copy this runs from ($T3_BRIDGE_HOME/plugins/local-sandbox/bin), else $T3_BRIDGE_HOME. */
function home() {
  const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
  if (basename(dirname(pluginDir)) === "plugins") return dirname(dirname(pluginDir));
  return process.env.T3_BRIDGE_HOME || join(process.env.HOME ?? "", ".t3-bridge");
}

function fail(message, status = 127) {
  process.stderr.write("local-sandbox: " + message + "\n", () => process.exit(status));
}

const { T3_MCP_URL: mcpUrl, T3_MCP_BEARER_TOKEN: mcpToken } = process.env;
// No process this one starts, the relay and the docker client among them, inherits T3's token.
for (const name of OWN) delete process.env[name];

const bridge = home();
const id = process.env[RUN_ENV] ?? "";
/** Names this provider process in the sandbox, for the signals sent to it there. */
const tag = randomBytes(8).toString("hex");
const callToken = newCallCredential();
let stopping = null;
let child = null;
let failed = false;
let callRegistered = false;
let refreshTimer = null;
const endInput = () => { try { child?.stdin.end(); } catch {} };
const running = () => child !== null && child.exitCode === null && child.signalCode === null;

/** Ends the provider process in the sandbox: the end of its input and SIGTERM now, SIGKILL after the grace period. */
function stopChild() {
  if (!running()) return;
  endInput();
  const send = signal => dockerSpawn(["exec", containerName(id), "sh", "-c", program("signal.sh"), "sh", tag, signal], { stdio: "ignore" }).on("error", () => {});
  send("TERM");
  setTimeout(() => {
    if (!running()) return;
    send("KILL");
    setTimeout(() => killDocker(child, "SIGKILL"), 3000);
  }, GRACE);
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = signal;
    stopChild();
  });
}

/** The variables of the provider process in the sandbox. */
function variables(record, rewriter) {
  const values = {};
  for (const name of ["T3CODE_THREAD_ID", ...record.passEnv]) {
    if (process.env[name] !== undefined && !OWN.includes(name)) values[name] = process.env[name];
  }
  if (mcpUrl && mcpToken) {
    values.T3_MCP_URL = rewriter.relay;
    values.T3_MCP_BEARER_TOKEN = rewriter.opaque(mcpToken);
  }
  values.T3_BRIDGE_CALL_URL = "http://127.0.0.1:" + record.port + "/call";
  values.T3_BRIDGE_CALL_TOKEN = callToken;
  return values;
}

/** The port the arguments tell the provider to serve on, or null. */
function serverPort(args) {
  const at = args.findIndex(arg => arg === "--port" || arg.startsWith("--port="));
  if (at < 0) return null;
  const port = Number(args[at] === "--port" ? args[at + 1] : args[at].slice("--port=".length));
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** Makes `port` of the sandbox's loopback reachable at the same port of this machine's. */
function forward(port) {
  const server = createServer({ allowHalfOpen: true }, client => {
    const pipe = dockerSpawn(["exec", "-i", containerName(id), "node", "-e", program("pipe.cjs"), String(port)], { stdio: ["pipe", "pipe", "ignore"] });
    const end = () => { client.destroy(); killDocker(pipe, "SIGTERM"); };
    client.on("error", end);
    client.on("close", () => pipe.stdin.end());
    pipe.on("error", end);
    pipe.stdin.on("error", () => {});
    client.pipe(pipe.stdin);
    pipe.stdout.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.on("error", error => reject(new Error("port " + port + " of this machine cannot be used for the provider's server: " + error.code)));
    server.listen(port, "127.0.0.1", resolve);
  });
}

/**
 * Registers this process's credentials with the relay: `mapping` for T3's tools, and the call credential with its folder
 * and thread. When no relay answers, it is started again first.
 */
async function register(mapping) {
  const requests = [{ op: "register-call", owner: process.pid, credential: callToken, cwd: process.cwd(), thread: process.env.T3CODE_THREAD_ID ?? null }];
  if (Object.keys(mapping).length) requests.push({ op: "register", owner: process.pid, credentials: mapping });
  const replies = [];
  for (const request of requests) {
    let reply = await callRelay(id, request, 10_000, bridge);
    if (reply === null && !stopping) {
      try {
        await ensureRelay(id, { home: bridge, cancelled: () => stopping !== null });
        reply = await callRelay(id, request, 10_000, bridge);
      } catch {}
    }
    replies.push(reply?.ok === true);
  }
  // Without a call credential only calls from the sandbox are refused; the provider session itself goes on.
  callRegistered ||= replies[0];
  return replies.length < 2 || replies[1];
}

async function withdraw(rewriter) {
  clearInterval(refreshTimer);
  if (rewriter.registered.size || callRegistered) await callRelay(id, { op: "release", owner: process.pid }, 2000, bridge);
  untrack(id, process.pid, bridge);
}

async function main() {
  let record;
  try {
    checkId(id);
    record = admit(id, process.pid, bridge);
  } catch (error) {
    return fail(error.message);
  }
  const rewriter = new Rewriter(record, process.cwd());
  /** Registers the credentials that the last arguments or frame brought. */
  const registerFresh = async () => {
    const fresh = rewriter.fresh();
    if (!Object.keys(fresh).length) return;
    if (!await register(fresh)) throw new Error("the relay of sandbox " + id + " refused this provider's MCP session");
    for (const opaque of Object.keys(fresh)) rewriter.registered.add(opaque);
  };
  try {
    const given = process.argv.slice(2);
    const values = variables(record, rewriter);
    const args = given.map(arg => rewriter.arg(arg));
    for (const [name, value] of Object.entries(values)) rewriter.check(Buffer.from(value), "the variable " + name);
    for (const arg of args) rewriter.check(Buffer.from(arg), "an argument");
    const port = serverPort(given);
    if (port !== null) await forward(port);
    await ensureRelay(id, { home: bridge, cancelled: () => stopping !== null });
    await register({});
    await registerFresh();
    let refreshing = false;
    refreshTimer = setInterval(() => {
      if (refreshing || stopping) return;
      refreshing = true;
      const known = Object.fromEntries([...rewriter.credentials].filter(([, opaque]) => rewriter.registered.has(opaque)).map(([token, opaque]) => [opaque, token]));
      register(known).finally(() => { refreshing = false; });
    }, REFRESH);
    refreshTimer.unref();
    const names = Object.keys(values);
    const command = ["exec", "-i", ...names.flatMap(name => ["-e", name]), containerName(id),
      "sh", "-c", program("run.sh"), "sh", tag, [...names, ...OWN].join(" "), record.cli, ...args];
    runLock(id, "launch of provider process " + process.pid + " of sandbox " + id, () => {
      if (loadRun(id, bridge).state !== "active") throw new Error(ended(id));
      if (stopping) throw new Error("this provider of sandbox " + id + " was stopped before its process started");
      child = dockerSpawn(command, { stdio: ["pipe", "inherit", "inherit"], env: { ...process.env, ...values } });
    }, bridge);
  } catch (error) {
    await withdraw(rewriter);
    return fail(error.message);
  }
  child.stdin.on("error", () => {});
  child.on("error", () => {});
  const exited = new Promise(resolve => child.on("close", code => resolve(code ?? 128 + 15)));

  (async () => {
    let rest = Buffer.alloc(0);
    try {
      for await (const chunk of process.stdin) {
        rest = Buffer.concat([rest, chunk]);
        let at;
        while ((at = rest.indexOf(10)) >= 0) {
          const out = rewriter.line(rest.subarray(0, at + 1));
          rest = rest.subarray(at + 1);
          await registerFresh();
          if (!child.stdin.write(out)) await new Promise(resolve => child.stdin.once("drain", resolve));
        }
      }
      if (rest.length) {
        const out = rewriter.line(rest);
        await registerFresh();
        child.stdin.write(out);
      }
      endInput();
    } catch (error) {
      failed = true;
      process.stderr.write("local-sandbox: " + error.message + "\n");
      endInput();
      setTimeout(stopChild, GRACE).unref();
    }
  })();

  const status = await exited;
  await withdraw(rewriter);
  // T3 can leave standard input open after the provider exits (its --version probes do), so exit explicitly.
  process.exit(failed ? 1 : status);
}

await main();
