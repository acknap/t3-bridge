// Doubles for the local-sandbox tests: a `docker` whose containers are local folders, the host tools the setup script
// calls, a `t3` CLI, a provider CLI for the sandboxes, and a T3 server (WebSocket RPC, MCP endpoint and its state
// database). Nothing here reaches Docker, systemd, sudo or a real T3.
//
// `t3-bridge` runs this plugin's own commands with the targets of FAKE_BRIDGE_TARGETS, a JSON file. In the containers,
// `gh` knows one account and accepts every token but "bad", stored or in GH_TOKEN; the tests' fake providers are described at FAKE_PROVIDER.
//
// A container is the folder FAKE_DOCKER_ROOT/containers/<name>. `docker exec` runs its command there: in arguments,
// /home/agent, /workspace and the socket mount stand for the container's `home`, `workspace` and the mount's source, and
// every folder of FAKE_DOCKER_COORD (this machine's home, separated by ":") for a folder under the container's `coord`,
// so a file written "at the same absolute path in the sandbox" lands in the container folder. A command that `docker
// exec` started keeps running when its client is killed, as with the real engine. Every call is logged to
// FAKE_DOCKER_ROOT/calls: its arguments, whether it came through `sg`, and, when FAKE_DOCKER_ROOT/probe holds a text,
// whether that text was in the arguments or the variables passed to the container. Input of `docker exec` is kept in
// FAKE_DOCKER_ROOT/exec-input/<n>. FAKE_DOCKER_ROOT/fail.json holds failure rules:
// [{"cmd": "exec", "contains": "text", "status": 1, "times": 1, "stderr": "text", "after": true}]; with "after" the
// call does its work and then fails.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const FAKE_DOCKER = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
const root = process.env.FAKE_DOCKER_ROOT;
const args = process.argv.slice(2);
const has = name => existsSync(join(root, name));
const text = name => readFileSync(join(root, name), "utf8").trim();
const list = name => has(name) ? JSON.parse(text(name)) : [];
const save = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));
const fail = (message, status = 1) => { process.stderr.write(message + "\n"); process.exit(status); };
const dir = name => join(root, "containers", name);
const containers = () => has("containers") ? readdirSync(join(root, "containers")).filter(name => existsSync(join(dir(name), "container.json"))) : [];
const load = name => JSON.parse(readFileSync(join(dir(name), "container.json"), "utf8"));
const alive = pid => { try { process.kill(pid, 0); return readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1][0] !== "Z"; } catch { return false; } };
const state = c => c.pid === undefined ? "created" : alive(c.pid) ? "running" : "exited";

const entry = { args, sg: process.env.FAKE_SG === "1" };
const passed = {};
if (args[0] === "exec") for (let i = 1; i < args.length && args[i].startsWith("-"); i++) {
  if (args[i] === "-e") { const at = args[++i].indexOf("="); if (at < 0) { if (process.env[args[i]] !== undefined) passed[args[i]] = process.env[args[i]]; } else passed[args[i].slice(0, at)] = args[i].slice(at + 1); }
  else if (args[i] === "-u" || args[i] === "-w") i++;
}
if (has("probe")) entry.probe = [...args, ...Object.values(passed), ...Object.values(process.env)].some(value => value.includes(text("probe")));
appendFileSync(join(root, "calls"), JSON.stringify(entry) + "\n");
if (has("denied") && process.env.FAKE_SG !== "1") fail("permission denied while trying to connect to the docker API at unix:///var/run/docker.sock");
if (has("down")) fail("failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running");
let late = 0;
if (has("fail.json")) {
  const rules = list("fail.json");
  const joined = args.join(" ");
  const rule = rules.find(rule => rule.cmd === args[0] && (!rule.contains || joined.includes(rule.contains)) && (rule.times ?? 1) > 0);
  if (rule) {
    rule.times = (rule.times ?? 1) - 1;
    save("fail.json", rules);
    if (rule.after) late = rule.status ?? 1;
    else fail(rule.stderr ?? "fake docker: injected failure", rule.status ?? 1);
  }
}
const done = (out = "") => { if (out) process.stdout.write(out + "\n"); process.exitCode = late; };
const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const options = name => args.flatMap((arg, at) => arg === name ? [args[at + 1]] : []);
const matches = (labels, filters) => filters.filter(f => f.startsWith("label=")).every(f => { const [key, value] = f.slice(6).split("="); return key in labels && (value === undefined || labels[key] === value); });

/** Container paths in an argument, as folders of this machine; one pass, so a replaced path is never replaced again. */
function mapped(name, value) {
  const c = load(name);
  const pairs = [["/home/agent", join(dir(name), "home")], ["/workspace", join(dir(name), "workspace")], ...c.mounts.map(m => [m.dst, m.src]),
    ...process.env.FAKE_DOCKER_COORD.split(":").map(folder => [folder, join(dir(name), "coord") + folder])];
  const escaped = pairs.map(([from]) => from.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join("|");
  return value.replace(new RegExp(escaped, "g"), found => pairs.find(([from]) => from === found)[1]);
}
const inside = (name, env = {}) => ({ HOME: join(dir(name), "home"), PATH: join(dir(name), "home", ".npm-global", "bin") + ":" + join(root, "sandboxtools") + ":" + process.env.PATH, LANG: "C",
  FAKE_PORT_SHIFT: process.env.FAKE_PORT_SHIFT ?? "0", ...env });

switch (args[0]) {
  case "version": done("99.0"); break;
  case "info": done(has("root-dir") ? text("root-dir") : root); break;
  case "image":
    if (args[1] === "inspect") list("images.json").includes(args.at(-1)) ? done("sha256:fake") : fail("Error response from daemon: No such image: " + args.at(-1));
    else { save("images.json", list("images.json").filter(name => name !== args.at(-1))); done(); }
    break;
  case "build": save("images.json", [...new Set([...list("images.json"), option("-t")])]); done("built"); break;
  case "network":
    if (args[1] === "inspect") list("networks.json").includes(args.at(-1)) ? done("[]") : fail("Error response from daemon: network " + args.at(-1) + " not found");
    else if (args[1] === "create") { if (list("networks.json").includes(args.at(-1))) fail("network with name " + args.at(-1) + " already exists"); save("networks.json", [...list("networks.json"), args.at(-1)]); done(); }
    else { save("networks.json", list("networks.json").filter(name => name !== args.at(-1))); done(); }
    break;
  case "volume": {
    const volumes = has("volumes.json") ? JSON.parse(text("volumes.json")) : {};
    if (args[1] === "ls") done(Object.entries(volumes).filter(([, labels]) => matches(labels, options("--filter"))).map(([name]) => name).join("\n"));
    else { for (const name of args.slice(2).filter(arg => !arg.startsWith("-"))) delete volumes[name]; save("volumes.json", volumes); done(); }
    break;
  }
  case "create": {
    const name = option("--name");
    if (containers().includes(name)) fail("Conflict. The container name is already in use");
    const at = args.indexOf("--entrypoint");
    const image = args[at + 2];
    if (!list("images.json").includes(image)) fail("Error response from daemon: No such image: " + image);
    const mounts = options("--mount").map(m => Object.fromEntries(m.split(",").map(part => part.split("="))));
    for (const folder of ["home", "workspace", "coord"]) mkdirSync(join(dir(name), folder), { recursive: true });
    writeFileSync(join(dir(name), "container.json"), JSON.stringify({ args, mounts, labels: Object.fromEntries(options("--label").map(l => l.split("="))), main: [args[at + 1], ...args.slice(at + 3)] }));
    done(randomBytes(32).toString("hex"));
    break;
  }
  case "start": {
    const name = args[1], c = load(name);
    const child = spawn(c.main[0], c.main.slice(1).map(arg => mapped(name, arg)), { detached: true, stdio: "ignore", env: inside(name), cwd: join(dir(name), "workspace") });
    child.unref();
    writeFileSync(join(dir(name), "container.json"), JSON.stringify({ ...c, pid: child.pid }));
    done(name);
    break;
  }
  case "ps": {
    const filters = options("--filter");
    const rows = containers().map(name => ({ name, ...load(name) })).filter(c => matches(c.labels, filters))
      .filter(c => filters.filter(f => f.startsWith("name=")).every(f => new RegExp(f.slice(5)).test("/" + c.name)))
      .filter(c => args.includes("-a") || state(c) === "running");
    done(rows.map(c => (option("--format") ?? "{{.Names}}").replaceAll("{{.Names}}", c.name).replaceAll("{{.State}}", state(c))
      .replaceAll(/\{\{\.Label "([^"]+)"\}\}/g, (_, key) => c.labels[key] ?? "")).join("\n"));
    break;
  }
  case "rm": {
    const name = args.at(-1);
    if (!containers().includes(name)) fail("Error response from daemon: No such container: " + name);
    const c = load(name);
    const pids = existsSync(join(dir(name), "pids")) ? readFileSync(join(dir(name), "pids"), "utf8").trim().split("\n").map(Number) : [];
    for (const pid of [c.pid, ...pids].filter(Boolean)) { try { process.kill(-pid, "SIGKILL"); } catch {} }
    rmSync(dir(name), { recursive: true, force: true, maxRetries: 5 });
    done(name);
    break;
  }
  case "exec": {
    let at = 1, workdir = "/workspace", interactive = false;
    for (; args[at].startsWith("-"); at++) {
      if (args[at] === "-i") interactive = true;
      else if (args[at] === "-w") workdir = args[++at];
      else if (args[at] === "-e" || args[at] === "-u") at++;
    }
    const name = args[at], command = args.slice(at + 1);
    if (!containers().includes(name)) fail("Error response from daemon: No such container: " + name);
    if (state(load(name)) !== "running") fail("Error response from daemon: container " + name + " is not running");
    // The pipe to a provider's server: the fake provider serves on a shifted port (see FAKE_CLI).
    if (command[0] === "node" && /^\d+$/.test(command.at(-1))) command.push(String(Number(command.pop()) + Number(process.env.FAKE_PORT_SHIFT ?? 0)));
    const child = spawn(mapped(name, command[0]), command.slice(1).map(arg => mapped(name, arg)), { env: inside(name, passed), cwd: mapped(name, workdir), detached: true, stdio: [interactive ? "pipe" : "ignore", "inherit", "inherit"] });
    child.on("error", () => fail("OCI runtime exec failed: exec: " + command[0] + ": executable file not found", 127));
    if (child.pid) appendFileSync(join(dir(name), "pids"), child.pid + "\n");
    if (interactive) {
      mkdirSync(join(root, "exec-input"), { recursive: true });
      const input = join(root, "exec-input", String(process.pid));
      process.stdin.on("data", data => { appendFileSync(input, data); child.stdin.write(data); });
      process.stdin.on("end", () => child.stdin.end());
      child.stdin.on("error", () => {});
    }
    child.on("exit", (code, signal) => process.exit(late || (code ?? 137)));
    break;
  }
  default: fail("fake docker: unknown command " + args[0], 125);
}
`;

// Host tools: `sg docker -c <command>` runs the command as a member of the group; `sudo` runs its command; `systemctl`
// keeps the state of units in FAKE_HOST_ROOT/units.json; `iptables` and `ip6tables` keep chains and rules in
// FAKE_HOST_ROOT/<tool>.json. Each logs its arguments to FAKE_HOST_ROOT/host-calls.
const LOG = String.raw`printf '%s\n' "$(basename "$0") $*" >> "$FAKE_HOST_ROOT/host-calls"`;
const FAKE_SG = "#!/bin/sh\n" + LOG + '\n[ "$1" = docker ] && [ "$2" = -c ] || exit 9\nFAKE_SG=1 exec sh -c "$3"\n';
const FAKE_SUDO = "#!/bin/sh\n" + LOG + '\nFAKE_SUDO=1 exec "$@"\n';
const FAKE_SYSTEMCTL = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.FAKE_HOST_ROOT, args = process.argv.slice(2), path = join(root, "units.json");
appendFileSync(join(root, "host-calls"), "systemctl " + args.join(" ") + "\n");
const units = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
const names = args.slice(1).filter(arg => !arg.startsWith("-"));
const reading = { "is-active": "active", "is-enabled": "enabled" }[args[0]];
if (reading) {
  const answers = names.map(name => units[name]?.[reading] ? reading : args[0] === "is-active" ? "inactive" : "disabled");
  console.log(answers.join("\n"));
  process.exit(answers.every(answer => answer === reading) ? 0 : 3);
}
if (process.env.FAKE_SUDO !== "1") { console.error("Interactive authentication required."); process.exit(1); }
for (const name of names) {
  if (args[0] === "enable") units[name] = { ...units[name], enabled: true, ...(args.includes("--now") ? { active: true } : {}) };
  if (args[0] === "restart" || args[0] === "start") units[name] = { ...units[name], active: true };
  if (args[0] === "disable") delete units[name];
}
writeFileSync(path, JSON.stringify(units));
`;
const FAKE_IPTABLES = String.raw`#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const path = join(process.env.FAKE_HOST_ROOT, basename(process.argv[1]) + ".json");
let args = process.argv.slice(2).filter(arg => arg !== "-w");
const chains = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { INPUT: [], FORWARD: ["-j DOCKER-USER"], "DOCKER-USER": [] };
const [verb, chain, ...rest] = args;
const fail = message => { console.error(message); process.exit(1); };
if (verb !== "-N" && !(chain in chains)) fail("No chain/target/match by that name.");
if (verb === "-N") { if (chain in chains) fail("Chain already exists."); chains[chain] = []; }
else if (verb === "-F") chains[chain] = [];
else if (verb === "-X") { if (chains[chain].length || Object.values(chains).flat().some(rule => rule.endsWith("-j " + chain))) fail("Too many links."); delete chains[chain]; }
else if (verb === "-A") chains[chain].push(rest.join(" "));
else if (verb === "-I") { const at = /^\d+$/.test(rest[0]) ? Number(rest.shift()) - 1 : 0; chains[chain].splice(at, 0, rest.join(" ")); }
else { const at = chains[chain].indexOf(rest.join(" ")); if (at < 0) fail("Bad rule (does a matching rule exist in that chain?)."); if (verb === "-D") chains[chain].splice(at, 1); }
writeFileSync(path, JSON.stringify(chains));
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
  const thread = typeof threads[args[2]] === "string" ? { status: threads[args[2]] } : threads[args[2]];
  await new Promise(resolve => setTimeout(resolve, thread.answerAfterMs ?? 0));
  console.log(JSON.stringify({ thread: { threadId: args[2], title: "Title of " + args[2], ...thread }, messages: [] }));
  process.exit(0);
}
process.exit(3);
`;

// The provider CLI in a fake sandbox. `--version` prints a version; otherwise it logs its arguments, folder and the
// environment it got to $HOME/cli.log, then each input line, echoes each input line on stdout, and exits at the end of
// its input (or at once with --exit N). It writes "cli-stderr" to stderr when given --stderr. `--run <command>` runs the
// command with sh in its own environment, as an agent's shell would, and exits with its status. `--stay` keeps it running
// after the end of its input. With --port it serves "served <port>" on that port, shifted by FAKE_PORT_SHIFT, since a fake
// sandbox shares this machine's loopback.
const FAKE_CLI = String.raw`#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("fakecli 9.9.9"); process.exit(0); }
const log = entry => appendFileSync(join(process.env.HOME, "cli.log"), JSON.stringify(entry) + "\n");
log({ args, pid: process.pid, cwd: process.cwd(), env: { ...process.env } });
if (args[0] === "--run") process.exit(spawnSync("/bin/sh", ["-c", args[1]], { stdio: "inherit" }).status ?? 1);
if (args.includes("--stderr")) process.stderr.write("cli-stderr\n");
if (args.includes("--exit")) process.exit(Number(args[args.indexOf("--exit") + 1]));
const port = Number(args.find(arg => arg.startsWith("--port="))?.slice(7) ?? (args.includes("--port") ? args[args.indexOf("--port") + 1] : 0));
if (port) createServer(client => { client.on("error", () => {}); client.once("data", data => client.end("served " + port + " " + data)); }).listen(port + Number(process.env.FAKE_PORT_SHIFT), "127.0.0.1", () => console.log("listening"));
if (args.includes("--stay")) setInterval(() => {}, 1000);
let rest = "";
process.stdin.on("data", data => {
  rest += data;
  let at;
  while ((at = rest.indexOf("\n")) >= 0) { const line = rest.slice(0, at); rest = rest.slice(at + 1); log({ line }); process.stdout.write("echo:" + line + "\n"); }
});
process.stdin.on("end", () => { if (!port && !args.includes("--stay")) process.exit(0); });
`;

// The bridge's CLI, for the plugin's own commands: `t3-bridge call local-sandbox.<name> [json]`.
const FAKE_BRIDGE = String.raw`#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const [verb, name, input = "{}"] = process.argv.slice(2);
if (verb !== "call") process.exit(9);
const dir = process.env.FAKE_PLUGIN_DIR;
const request = { apiVersion: 1, type: "command", name, plugin: { id: "local-sandbox", dir, config: {} }, targets: JSON.parse(readFileSync(process.env.FAKE_BRIDGE_TARGETS, "utf8")), input: JSON.parse(input) };
const { stdout } = spawnSync(process.execPath, [dir + "/bin/local-sandbox.mjs"], { input: JSON.stringify(request), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
const response = JSON.parse(stdout);
if (!response.ok) { console.error("t3-bridge: " + response.error.message); process.exit(1); }
console.log(JSON.stringify(response.output));
`;

// Fake commands of a template container. Each appends what it was called with to $HOME/steps.log, and what it read from
// its input only as a length, so a test can compare the order of the steps and find a secret where it does not belong.
const FAKE_GH = String.raw`#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2), home = process.env.HOME, hosts = join(home, ".config", "gh", "hosts.yml");
appendFileSync(join(home, "steps.log"), "gh " + args.join(" ") + "\n");
if (args[0] === "auth" && args[1] === "login" && args.includes("--with-token")) {
  const token = readFileSync(0, "utf8").trim();
  if (token.startsWith("bad")) { console.error("error validating token " + token + ": HTTP 401: Bad credentials"); process.exit(1); }
  mkdirSync(join(hosts, ".."), { recursive: true });
  writeFileSync(hosts, token);
} else if (args.join(" ") === "auth setup-git") {
  if (!existsSync(hosts) && !process.env.GH_TOKEN) { console.error("You are not logged into any GitHub hosts."); process.exit(1); }
  process.exit(spawnSync("git", ["config", "--global", "credential.https://github.com.helper", "!/usr/bin/gh auth git-credential"]).status);
} else if (args.join(" ") === "api user") {
  if (process.env.GH_TOKEN?.startsWith("bad")) { console.error("gh: token " + process.env.GH_TOKEN + ": HTTP 401: Bad credentials"); process.exit(1); }
  if (existsSync(join(home, "no-account"))) { console.error("gh: HTTP 502"); process.exit(1); }
  console.log(JSON.stringify({ login: "sam", id: 42, name: "Sam Example", email: null }));
} else process.exit(9);
`;

/**
 * The text of a fake provider command: `--version`, `--login` (keeps its input as the login), and `--check <name>`, which
 * succeeds when the variable <name>, or for <name> "stored" that login, starts with "good", and else refuses it as real ones do:
 * it repeats the key it was given. A check also logs every other ONE_* variable it sees.
 */
export const FAKE_PROVIDER = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const [action, name] = process.argv.slice(2), self = basename(process.argv[1]), stored = join(process.env.HOME, "." + self + "-login");
appendFileSync(join(process.env.HOME, "steps.log"), self + " " + process.argv.slice(2).join(" ") + (process.env.EXTRA ? " EXTRA=" + process.env.EXTRA : "") +
  Object.keys(process.env).filter(key => action === "--check" && key.startsWith("ONE_") && key !== name).map(key => " sees " + key).join("") + "\n");
if (action === "--version") console.log("\n" + self + " 1.2.3");
else if (action === "--login") {
  const key = readFileSync(0, "utf8").trim();
  if (key.startsWith("malformed")) { console.error("malformed key " + key); process.exit(1); }
  writeFileSync(stored, key);
} else {
  const key = name === "stored" ? readFileSync(stored, "utf8") : process.env[name] ?? "";
  if (key.startsWith("good")) console.log("OK");
  else { console.log(JSON.stringify({ is_error: true, result: "\u001b[31m401\u001b[0m: the provider refused " + key, cost: 0 })); process.exit(1); }
}
`;

/** A shell command that installs FAKE_PROVIDER as `name`, as `npm install -g` or an install script would. */
export const installProvider = (name, folder = ".npm-global/bin") =>
  "echo install " + name + ' >> "$HOME/steps.log"; mkdir -p "$HOME/' + folder + '" && printf %s ' + Buffer.from(FAKE_PROVIDER).toString("base64") +
  ' | base64 -d > "$HOME/' + folder + "/" + name + '" && chmod +x "$HOME/' + folder + "/" + name + '"';

function executable(path, text) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

export function installFakes({ tools, dockerRoot, hostRoot, t3Root, sessionToken, clis = ["fakecli"] }) {
  for (const dir of [tools, dockerRoot, hostRoot, join(dockerRoot, "sandboxtools"), t3Root]) mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries({ docker: FAKE_DOCKER, sg: FAKE_SG, sudo: FAKE_SUDO, systemctl: FAKE_SYSTEMCTL, iptables: FAKE_IPTABLES, ip6tables: FAKE_IPTABLES, t3: FAKE_T3_CLI, "t3-bridge": FAKE_BRIDGE })) executable(join(tools, name), text);
  symlinkSync(process.execPath, join(tools, "node"));
  executable(join(dockerRoot, "sandboxtools", "gh"), FAKE_GH);
  for (const name of clis) executable(join(dockerRoot, "sandboxtools", name), FAKE_CLI);
  writeFileSync(join(t3Root, "session-token"), sessionToken + "\n");
}

const lines = path => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
/**
 * How many engine calls were made, without the question where Docker keeps its data: the writer of the page's status
 * file, which runs in the background after a start or a stop, asks it at any moment.
 */
export const engineCallCount = dockerRoot => dockerCalls(dockerRoot).filter(call => call.args[0] !== "info").length;
export const dockerCalls = dockerRoot => lines(join(dockerRoot, "calls")).map(line => JSON.parse(line));
export const hostCalls = hostRoot => lines(join(hostRoot, "host-calls"));
export const containerDir = (dockerRoot, id) => join(dockerRoot, "containers", "t3-sandbox-" + id);
/** Writes `rules` (see the header) for the fake engine. */
export const failDocker = (dockerRoot, rules) => writeFileSync(join(dockerRoot, "fail.json"), JSON.stringify(rules));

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

  /** Listens again on the same port after close(). */
  restart() {
    return new Promise(resolve => this.server.listen(this.port, "127.0.0.1", resolve));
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
    // `rowOf` overrides fields of every sandbox's row.
    return [...this.builtins, ...Object.entries(instances).map(([instanceId, entry]) => ({
      instanceId, driver: entry.driver, enabled: entry.enabled !== false, installed: true, version: "9.9.9", status: "ready",
      auth: { status: "authenticated" }, checkedAt: new Date().toISOString(), models: this.models.map(slug => ({ slug, name: slug })),
      ...(instanceId.startsWith("sandbox-") ? this.rowOf : {}),
    }))];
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
    // `hold`: the answer begins and never ends, as while T3 waits for the user.
    if (this.hold) { response.writeHead(200, { "content-type": "text/event-stream" }); return response.write(": waiting\n\n"); }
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
