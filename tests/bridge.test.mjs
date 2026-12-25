import assert from "node:assert/strict";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { nextSchedule, Schedules } from "../dist/schedule.js";

const cli = resolve("dist/cli.js");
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
  // The other variables the default targets expand, as this machine sets them: unset, so every default path lies under
  // the test's home folder.
  for (const [, name] of readFileSync(resolve("config/targets.default.json"), "utf8").matchAll(/\$\{([A-Z_][A-Z0-9_]*):-/g)) {
    if (env[name] === process.env[name]) delete env[name];
  }
  const call = (args, options = {}) => {
    const result = spawnSync(process.execPath, [options.cli ?? cli, ...args], {
      encoding: "utf8", env: { ...env, ...options.env }, cwd: options.cwd, input: options.input, timeout: 15_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, options.code ?? 0, result.stderr);
    return result;
  };
  return { root, home, state, env, call };
}

/** The targets a request carries without a targets.json: the default file's, with ${VAR:-default} and a leading ~ expanded. */
function defaultTargets({ home, env }) {
  const defaults = readJson(resolve("config/targets.default.json"));
  const expand = path => path.replace(/\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/g, (_match, name, fallback) => env[name] || fallback)
    .replace(/^~(?=\/|$)/, home);
  // A conditional entry {path, ifExists} is listed by its path.
  const paths = entries => [...new Set(entries.map(entry => expand(typeof entry === "string" ? entry : entry.path)))];
  return {
    skillFolders: paths(defaults.skillFolders), instructionFiles: paths(defaults.instructionFiles),
    providerCommands: defaults.providerCommands, providerSetup: defaults.providerSetup, githubToken: defaults.githubToken,
  };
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

/** Appends each run.finished event as an occurredAt, threadId and outcome row; the runs.show command prints the rows. */
const runLog = '#!/usr/bin/env node\n' +
  'import { appendFileSync, mkdirSync, readFileSync } from "node:fs";\n' +
  'const req = JSON.parse(readFileSync(0, "utf8"));\n' +
  'const dir = process.env.T3_BRIDGE_HOME + "/data/runs";\n' +
  'let output = "";\n' +
  'if (req.type === "hook") {\n' +
  '  mkdirSync(dir, { recursive: true });\n' +
  '  appendFileSync(dir + "/runs.tsv", [req.event.occurredAt, req.event.threadId, req.event.outcome].join("\\t") + "\\n");\n' +
  '} else {\n' +
  '  try { output = readFileSync(dir + "/runs.tsv", "utf8"); } catch {}\n' +
  '}\n' +
  'console.log(JSON.stringify({ok:true,output}));\n';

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
  const deadline = Date.now() + 12_000;
  do {
    if (predicate()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

/** A stand-in machine for a printed service check: stand-in commands come first on PATH, and the login shell takes its PATH from $HOME/login-path. */
function serviceFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "bridge-service-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const fake = join(root, "fake");
  const bin = join(root, "bin dir's");
  for (const dir of [home, fake, bin]) mkdirSync(dir);
  writeFileSync(join(bin, "t3-bridge"), "#!/bin/sh\n", { mode: 0o755 });
  const shell = join(fake, "login-shell");
  // T3 reads the login shell's PATH with `$SHELL -ilc`; this shell accepts only that form.
  writeFileSync(shell, '#!/bin/sh\n[ "$1" = -ilc ] || exit 64\nread -r PATH < "$HOME/login-path"\nexport PATH\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
  const run = (check, { loginPath = "/usr/bin:/bin", env = {} } = {}) => {
    writeFileSync(join(home, "login-path"), loginPath + "\n");
    const result = spawnSync("/bin/sh", ["-c", check], {
      encoding: "utf8", env: { PATH: fake + ":/usr/bin:/bin", HOME: home, SHELL: shell, ...env }, timeout: 15_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // Sets when the command and a login startup file last changed, in seconds relative to now; the startup file gets only a comment.
  const changed = (command, startup, file = ".bashrc") => {
    const now = Date.now() / 1000;
    utimesSync(join(bin, "t3-bridge"), now + command, now + command);
    writeFileSync(join(home, file), "# a comment\n");
    utimesSync(join(home, file), now + startup, now + startup);
  };
  // Without a start time from ps, the check cannot compare it with those changes.
  const unknownStart = action => {
    writeFileSync(join(fake, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    try { return action(); }
    finally { rmSync(join(fake, "ps")); }
  };
  return { home, fake, bin, run, changed, unknownStart };
}

/** Starts a process with the given PATH, standing in for the service's main process. */
async function serviceProcess(t, path) {
  const child = spawn("/bin/sleep", ["30"], { env: { PATH: path } });
  t.after(() => child.kill());
  await once(child, "spawn");
  return String(child.pid);
}

test("install prints the installed command and a line that checks the T3 service finds it", async t => {
  const { serviceCheck } = await import("../dist/service.js");
  const { root, env } = setup(t);
  const bin = join(root, "bin dir's");
  mkdirSync(bin);
  chmodSync(cli, 0o755); // npm marks the bin executable when it installs the package
  symlinkSync(cli, join(bin, "t3-bridge"));
  const nodeDir = dirname(process.execPath);
  const result = spawnSync(join(bin, "t3-bridge"), ["install"], {
    encoding: "utf8", env: { ...env, PATH: bin + ":" + nodeDir + ":/usr/bin:/bin" }, timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines[1], "The t3-bridge command is " + join(bin, "t3-bridge"));
  assert.equal(lines[2], "If T3 runs as a background service, check that its agents find this command:");
  assert.equal(lines[3], "  " + serviceCheck(bin, process.platform));

  const bare = spawnSync(process.execPath, [cli, "install"], { encoding: "utf8", env: { ...env, PATH: "/usr/bin:/bin" } });
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /The t3-bridge command is not on PATH\./);
  assert.doesNotMatch(bare.stdout, /t3code\.service/);
});

test("the Linux service check reads the PATH of t3code.service and of the login shell", async t => {
  const { serviceCheck } = await import("../dist/service.js");
  const { fake, bin, run, changed, unknownStart } = serviceFixture(t);
  const check = serviceCheck(bin, "linux");
  assert.doesNotMatch(check, /launchctl|PlistBuddy/);
  // A stand-in systemctl names the service's main process, or 0 when the service is not running.
  writeFileSync(join(fake, "systemctl"), '#!/bin/sh\n[ "$*" = "--user show --property MainPID --value t3code.service" ] && echo "${SERVICE_PID:-0}"\n', { mode: 0o755 });
  const withBin = await serviceProcess(t, "/usr/bin:" + bin + ":/bin");
  const without = await serviceProcess(t, "/usr/bin:/bin");
  const login = bin + ":/usr/bin:/bin";

  assert.equal(run(check, { env: { SERVICE_PID: withBin } }), "t3-bridge: found on the PATH of t3code.service");
  assert.equal(run(check, { env: { SERVICE_PID: withBin }, loginPath: login }), "t3-bridge: found on the PATH of t3code.service");

  // Agents get the login shell's PATH as it was when the service started. Only the command's own time is compared with the
  // service's start: a startup file that changed after the start, even by a comment only, says nothing about that PATH.
  const viaLogin = () => run(check, { env: { SERVICE_PID: without }, loginPath: login });
  const toBeSure = "To be sure, ask a new chat to run command -v t3-bridge; if it prints nothing, restart the service from a terminal " +
    "outside T3 when no chat is working: systemctl --user restart t3code.service";
  const existed = "t3-bridge: found through your login shell. t3-bridge existed before t3code.service started, and T3 adds the PATH of " +
    "your login shell for its agents when the service starts, so they find t3-bridge unless that PATH got its directory later. " + toBeSure;
  for (const startup of [-3600, 3600]) {
    for (const file of [".profile", ".bashrc"]) {
      changed(-3600, startup, file);
      assert.equal(viaLogin(), existed);
    }
  }
  for (const startup of [-3600, 3600]) {
    changed(3600, startup);
    assert.equal(viaLogin(), "t3-bridge: restart may be needed. t3-bridge appeared after t3code.service started, and T3 reads the PATH " +
      "of your login shell only when the service starts, so its agents find t3-bridge only if that PATH already had its directory. " + toBeSure);
  }
  assert.equal(unknownStart(viaLogin), "t3-bridge: not on the PATH of t3code.service, but your login shell finds it. T3 adds the PATH of " +
    "your login shell for its agents when the service starts, so they find t3-bridge if that PATH had its directory then. " + toBeSure);

  const neither = run(check, { env: { SERVICE_PID: without } });
  assert.equal(neither, "t3-bridge: not found on the PATH of t3code.service or of your login shell. Add " + bin +
    " to the PATH in your login startup file, then restart the service: see docs/background-service.md");

  assert.equal(run(check, { loginPath: login }), "t3-bridge: t3code.service is not running, so its PATH was not checked. " +
    "Your login shell finds t3-bridge, and T3 adds the PATH of your login shell for its agents when the service starts.");
  assert.equal(run(check), "t3-bridge: t3code.service is not running, and your login shell does not find t3-bridge. Add " + bin +
    " to the PATH in your login startup file before the service starts: see docs/background-service.md");
});

test("the macOS service check reads the PATH of the T3 launch agent and of the login shell", async t => {
  const { serviceCheck } = await import("../dist/service.js");
  const { fake, bin, run, changed, unknownStart } = serviceFixture(t);
  const check = serviceCheck(bin, "darwin");
  assert.doesNotMatch(check, /systemctl|\/proc/);
  // Stand-ins for launchctl (the agent is loaded when AGENT_LOADED is set, and runs as AGENT_PID) and PlistBuddy (the agent's PATH is AGENT_PATH).
  writeFileSync(join(fake, "launchctl"), '#!/bin/sh\n[ "$*" = "print gui/$(id -u)/com.t3tools.t3code.service" ] && [ -n "$AGENT_LOADED" ] || exit 113\n' +
    'printf "gui/%s/com.t3tools.t3code.service = {\\n\\tactive count = 1\\n\\tstate = running\\n\\tpid = %s\\n}\\n" "$(id -u)" "$AGENT_PID"\n', { mode: 0o755 });
  writeFileSync(join(fake, "PlistBuddy"), '#!/bin/sh\n[ "$1" = -c ] && [ "$2" = "Print :EnvironmentVariables:PATH" ] &&' +
    ' [ "$3" = "$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist" ] && printf "%s\\n" "$AGENT_PATH"\n', { mode: 0o755 });
  const agent = "the T3 launch agent com.t3tools.t3code.service";
  const login = bin + ":/usr/bin:/bin";
  const loaded = { AGENT_LOADED: "1", AGENT_PATH: "/usr/bin:/bin", AGENT_PID: await serviceProcess(t, "/usr/bin:/bin") };

  assert.equal(run(check, { env: { ...loaded, AGENT_PATH: "/opt/homebrew/bin:" + bin + ":/usr/bin" } }), "t3-bridge: found on the PATH of " + agent);

  const viaLogin = () => run(check, { env: loaded, loginPath: login });
  const toBeSure = "To be sure, ask a new chat to run command -v t3-bridge; if it prints nothing, restart the service from a terminal " +
    "outside T3 when no chat is working: t3 service restart";
  for (const startup of [-3600, 3600]) {
    changed(-3600, startup, ".zprofile");
    assert.equal(viaLogin(), "t3-bridge: found through your login shell. t3-bridge existed before " + agent + " started, and T3 adds the " +
      "PATH of your login shell for its agents when the service starts, so they find t3-bridge unless that PATH got its directory later. " + toBeSure);
  }
  changed(3600, -3600, ".zprofile");
  assert.equal(viaLogin(), "t3-bridge: restart may be needed. t3-bridge appeared after " + agent + " started, and T3 reads the PATH " +
    "of your login shell only when the service starts, so its agents find t3-bridge only if that PATH already had its directory. " + toBeSure);
  assert.equal(unknownStart(viaLogin), "t3-bridge: not on the PATH of " + agent + ", but your login shell finds it. T3 adds the PATH of " +
    "your login shell for its agents when the service starts, so they find t3-bridge if that PATH had its directory then. " + toBeSure);

  assert.equal(run(check, { env: loaded }), "t3-bridge: not found on the PATH of " + agent + " or of your login shell. Add " + bin +
    " to the PATH in your login startup file, then restart the service: see docs/background-service.md");
  assert.equal(run(check, { loginPath: login }), "t3-bridge: " + agent + " is not loaded, so its PATH was not checked. " +
    "Your login shell finds t3-bridge, and T3 adds the PATH of your login shell for its agents when the service starts.");
  assert.equal(run(check), "t3-bridge: " + agent + " is not loaded, and your login shell does not find t3-bridge. Add " + bin +
    " to the PATH in your login startup file before the service starts: see docs/background-service.md");
});

test("the service check is printed only for Linux and macOS", async () => {
  const { serviceCheck } = await import("../dist/service.js");
  assert.equal(serviceCheck("/usr/local/bin", "win32"), undefined);
  assert.equal(serviceCheck("/usr/local/bin", "freebsd"), undefined);
});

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
    for (const file of [instructions, join(home, "alt", "AGENTS.md")]) {
      const blocks = readFileSync(file, "utf8").matchAll(new RegExp(
        "^<!-- BEGIN t3-bridge:" + id + " -->\\n[^\\n]+\\n<!-- END t3-bridge:" + id + " -->$", "gm"));
      assert.equal([...blocks].length, 1, file);
    }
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

test("always activation writes one line that addresses every agent", t => {
  const { root, home, call } = setup(t);
  const dir = fixture(root, "alpha", { skills: "skills", activation: "always", entrySkill: "alpha-entry" });
  mkdirSync(join(dir, "skills", "alpha-entry"), { recursive: true });
  writeFileSync(join(dir, "skills", "alpha-entry", "SKILL.md"),
    "---\nname: alpha-entry\ndescription: Use for the alpha test.\n---\n\nAlpha.\n");
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".gemini"));
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "My own first line.\nMy own second line.\n");
  const files = [join(home, ".claude", "CLAUDE.md"), join(home, "alt", "AGENTS.md"), join(home, ".gemini", "AGENTS.md")];
  const read = file => existsSync(file) ? readFileSync(file) : null;
  const before = files.map(read);
  call(["install"]);
  call(["enable", dir]);
  const expected = "At the start of every conversation, and again whenever the conversation has been compacted or continues " +
    "from a summary, load and follow the alpha-entry skill. Every agent does this, " +
    "including one that another agent started with a task of its own: load the skill before you begin that task.";
  for (const file of files) {
    const blocks = [...readFileSync(file, "utf8").matchAll(
      /^<!-- BEGIN t3-bridge:alpha -->\n([\s\S]*?)\n<!-- END t3-bridge:alpha -->$/gm)];
    assert.equal(blocks.length, 1, file);
    assert.equal(blocks[0][1], expected, file);
  }
  call(["disable", "alpha"]);
  assert.deepEqual(files.map(read), before);
});

/** An always plugin whose entry skill is <id>-entry, with the manifest fields given. */
function alwaysFixture(root, id, fields = {}) {
  const dir = fixture(root, id, { skills: "skills", activation: "always", entrySkill: id + "-entry", ...fields });
  mkdirSync(join(dir, "skills", id + "-entry"), { recursive: true });
  writeFileSync(join(dir, "skills", id + "-entry", "SKILL.md"),
    "---\nname: " + id + "-entry\ndescription: Use for the " + id + " test.\n---\n\n" + id + ".\n");
  return dir;
}

/** The line the bridge writes for an always plugin with this entry skill. */
const activationLine = entrySkill => "At the start of every conversation, and again whenever the conversation has been " +
  "compacted or continues from a summary, load and follow the " + entrySkill + " skill. Every agent does this, " +
  "including one that another agent started with a task of its own: load the skill before you begin that task.";

/** The contents of each block of plugin id in the text. */
const blocksOf = (text, id) => [...text.matchAll(
  new RegExp("^<!-- BEGIN t3-bridge:" + id + " -->\\n([\\s\\S]*?)\\n<!-- END t3-bridge:" + id + " -->$", "gm"))].map(match => match[1]);

test("always activation writes the plugin's instruction after the line", t => {
  const { root, home, call } = setup(t);
  const dir = alwaysFixture(root, "alpha", { instruction: "  Alpha's own standing rule.  " });
  mkdirSync(join(home, ".claude"));
  mkdirSync(join(home, ".gemini"));
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "My own first line.\nMy own second line.\n");
  const files = [join(home, ".claude", "CLAUDE.md"), join(home, "alt", "AGENTS.md"), join(home, ".gemini", "AGENTS.md")];
  const read = file => existsSync(file) ? readFileSync(file) : null;
  const before = files.map(read);
  call(["install"]);
  call(["enable", dir]);
  for (const file of files) {
    assert.deepEqual(blocksOf(readFileSync(file, "utf8"), "alpha"), [activationLine("alpha-entry") + "\n" + "Alpha's own standing rule."], file);
  }
  call(["disable", "alpha"]);
  assert.deepEqual(files.map(read), before);
});

/** The three default instruction files, with the user's own text written to each first when it is given. */
function instructionFiles(home, own) {
  const files = [join(home, ".claude", "CLAUDE.md"), join(home, "alt", "AGENTS.md"), join(home, ".gemini", "AGENTS.md")];
  for (const file of files) {
    mkdirSync(dirname(file), { recursive: true });
    if (own !== undefined) writeFileSync(file, own);
  }
  const read = () => files.map(file => existsSync(file) ? readFileSync(file) : null);
  return { files, read };
}

/** Disables the plugin and asserts that the bridge removed its blocks without preserving any as modified. */
function disableCleanly(call, id) {
  const result = call(["disable", id]);
  assert.doesNotMatch(result.stdout + result.stderr, /Preserved modified path/);
}

test("disable removes a block whose instruction repeats words of the line", t => {
  const { root, home, call } = setup(t);
  const { files, read } = instructionFiles(home, "My own first line.\n");
  const before = read();
  call(["install"]);
  call(["enable", alwaysFixture(root, "alpha", { instruction: "load the skill" })]);
  for (const file of files) assert.equal(blocksOf(readFileSync(file, "utf8"), "alpha").length, 1, file);
  disableCleanly(call, "alpha");
  assert.deepEqual(read(), before);
});

test("disable removes one plugin's block when another plugin has the same instruction", t => {
  const { root, home, call } = setup(t);
  const { files, read } = instructionFiles(home, "My own first line.\n");
  const before = read();
  call(["install"]);
  call(["enable", alwaysFixture(root, "alpha", { instruction: "Shared standing rule." })]);
  call(["enable", alwaysFixture(root, "beta", { instruction: "Shared standing rule." })]);
  disableCleanly(call, "alpha");
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    assert.deepEqual(blocksOf(text, "alpha"), [], file);
    assert.deepEqual(blocksOf(text, "beta"), [activationLine("beta-entry") + "\nShared standing rule."], file);
  }
  disableCleanly(call, "beta");
  assert.deepEqual(read(), before);
});

test("disable removes a block whose instruction also appears in the user's own text", t => {
  const { root, home, call } = setup(t);
  const { read } = instructionFiles(home, "My own first line.\nAlpha's own standing rule.\nMy own last line.\n");
  const before = read();
  call(["install"]);
  call(["enable", alwaysFixture(root, "alpha", { instruction: "Alpha's own standing rule." })]);
  disableCleanly(call, "alpha");
  assert.deepEqual(read(), before);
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

test("uninstall disables enabled plugins once and preserves operator and plugin data", t => {
  const { root, home, state, call } = setup(t);
  const files = ["logs/hooks.log", "data/runs/runs.tsv", "data/notes.txt", "targets.json"];
  for (const file of files) {
    const path = join(state, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file === "targets.json" ? "{}" : "original " + file);
  }
  const before = snapshot(state);
  const scaffold = call(["plugin", "new", "clean", "--dir", root]).stdout.trim();
  const hooks = { "plugin.disabled": "handler" };
  call(["install"]);
  call(["enable", scaffold, "--activation", "always"]);
  for (const id of ["first", "second", "already-disabled"]) call(["enable", fixture(root, id, { hooks }, echo)]);
  call(["disable", "already-disabled"]);
  call(["uninstall"]);
  assert.deepEqual(records(state).map(({ name, event, plugin }) => {
    assert.equal(name, "plugin.disabled");
    assert.equal(event.pluginId, plugin.id);
    assert.ok(Number.isFinite(Date.parse(event.occurredAt)));
    return plugin.id;
  }).sort(), ["already-disabled", "first", "second"]);
  assert.deepEqual(snapshot(state).filter(([file]) => file !== "/test-events"), before);
  assert.deepEqual(readdirSync(home), ["bridge"]);
  call(["uninstall"]);
  assert.equal(records(state).length, 3);
});

test("concurrent enables keep all skill records for uninstall", async t => {
  const { root, home, env, call } = setup(t);
  const before = snapshot(home);
  call(["install"]);
  const plugins = Array.from({ length: 10 }, (_, index) =>
    call(["plugin", "new", "parallel-" + index, "--dir", root]).stdout.trim());
  const exec = promisify(execFile);
  await Promise.all(plugins.map(plugin =>
    exec(process.execPath, [cli, "enable", plugin], { env, timeout: 15_000 })));
  assert.equal(call(["list"]).stdout.trim().split("\n").length, 10);
  call(["uninstall"]);
  assert.deepEqual(snapshot(home), before);
});

test("disable preserves edited and added skill files and keeps adjacent instructions on separate lines", t => {
  const { root, home, call } = setup(t);
  const plugin = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const file = join(home, "alt", "AGENTS.md");
  mkdirSync(join(home, "alt"));
  writeFileSync(file, "User instruction");
  call(["install"]);
  call(["enable", plugin, "--activation", "always"]);
  const skill = join(home, ".agents", "skills", "alpha");
  writeFileSync(join(skill, "SKILL.md"), "edited");
  writeFileSync(join(skill, "notes.txt"), "added");
  writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from("Another instruction\n")]));
  assert.match(call(["disable", "alpha"]).stderr, /Preserved modified path .*SKILL.md/);
  assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "edited");
  assert.equal(readFileSync(join(skill, "notes.txt"), "utf8"), "added");
  assert.equal(existsSync(join(home, ".claude", "skills", "alpha")), false);
  assert.equal(readFileSync(file, "utf8"), "User instruction\nAnother instruction\n");
});

/** SHA-256 of each file, or null when it does not exist. */
function checksums(files) {
  return files.map(file => existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null);
}

/**
 * A copy of the installed package in `root/package`: the built CLI, its config and package.json, with the installed
 * dependencies linked, and an `examples` folder that holds one built-in plugin, `sample`: always active, with an entry
 * skill and the command `sample.hello`. Returns the copy's CLI and the plugin's folder.
 */
function packageWithBuiltin(root) {
  const pkg = join(root, "package");
  for (const name of ["dist", "config", "package.json"]) cpSync(resolve(name), join(pkg, name), { recursive: true });
  symlinkSync(resolve("node_modules"), join(pkg, "node_modules"));
  mkdirSync(join(pkg, "examples"));
  const plugin = alwaysFixture(join(pkg, "examples"), "sample", { commands: { "sample.hello": { run: "handler", description: "hello" } } });
  writeFileSync(join(plugin, "handler"), echo, { mode: 0o755 });
  return { cli: join(pkg, "dist", "cli.js"), plugin };
}

test("enable by built-in name copies the plugin into the bridge home, and disable removes everything enable added", t => {
  const { root, home, state, call: bridge } = setup(t);
  const { cli: packageCli, plugin } = packageWithBuiltin(root);
  // The copy of the package is the installed one: it finds its built-in plugins in its own examples folder.
  const call = (args, options = {}) => bridge(args, { cli: packageCli, ...options });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const instructions = [join(home, ".claude", "CLAUDE.md"), join(home, "alt", "AGENTS.md")];
  mkdirSync(join(home, ".claude"));
  writeFileSync(instructions[0], "my instructions\n");
  call(["install"]);
  const before = { files: checksums(instructions), home: snapshot(home).filter(([file]) => !file.startsWith("/bridge")) };
  // From a folder with no t3-bridge clone: the name alone finds the plugin inside the installed package.
  assert.equal(call(["enable", "sample"], { cwd: elsewhere }).stdout, "Enabled sample\n");
  const copy = join(state, "plugins", "sample");
  assert.deepEqual(snapshot(copy), snapshot(plugin));
  assert.equal(readJson(join(state, "ledger.json")).plugins.sample.source, "builtin");
  assert.equal(call(["list"]).stdout, "sample\talways\tenabled\t" + copy + "\n");
  assert.ok(existsSync(join(home, ".claude", "skills", "sample-entry", "SKILL.md")));
  for (const file of instructions) assert.match(readFileSync(file, "utf8"), /<!-- BEGIN t3-bridge:sample -->/);
  const hello = JSON.parse(call(["call", "sample.hello", '{"word":"hi"}'], { cwd: elsewhere }).stdout);
  assert.deepEqual([hello.name, hello.plugin.dir, hello.input], ["sample.hello", copy, { word: "hi" }]);
  assert.equal(call(["enable", "sample"]).stdout, "Plugin already enabled\n");
  assert.match(call(["enable", plugin], { code: 1 }).stderr, /disable it before changing its path/);

  call(["disable", "sample"], { cwd: elsewhere });
  assert.deepEqual(checksums(instructions), before.files);
  assert.deepEqual(snapshot(home).filter(([file]) => !file.startsWith("/bridge")), before.home);
  assert.equal(existsSync(copy), false);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
  // Enabled again by its name, it is copied again from the installed package.
  call(["enable", "sample", "--activation", "auto"], { cwd: elsewhere });
  assert.deepEqual(snapshot(copy), snapshot(plugin));
  call(["uninstall"]);
  assert.equal(existsSync(state), false);
});

test("enable by built-in name installs the skill and block in every folder and file of targets.json, which disable removes", t => {
  const { root, home, state, call: bridge } = setup(t);
  const { cli: packageCli, plugin } = packageWithBuiltin(root);
  const call = (args, options = {}) => bridge(args, { cli: packageCli, ...options });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const instructions = [join(home, ".agentrc", "INSTRUCTIONS.md"), join(home, ".other", "RULES.md")];
  call(["plugin", "check", plugin]);
  call(["install"]);
  writeJson(join(state, "targets.json"), { skillFolders: ["~/.agentrc/skills", "~/.other/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md", "~/.other/RULES.md"] });
  const before = snapshot(home).filter(([file]) => !file.startsWith("/bridge"));
  assert.equal(call(["enable", "sample"], { cwd: elsewhere }).stdout, "Enabled sample\n");
  const copy = join(state, "plugins", "sample");
  assert.deepEqual(snapshot(copy), snapshot(plugin));
  assert.equal(call(["list"]).stdout, "sample\talways\tenabled\t" + copy + "\n");
  for (const folder of [join(home, ".agentrc", "skills"), join(home, ".other", "skills")]) {
    assert.ok(existsSync(join(folder, "sample-entry", "SKILL.md")), folder);
  }
  for (const file of instructions) {
    assert.match(readFileSync(file, "utf8"), /<!-- BEGIN t3-bridge:sample -->\n[\s\S]*sample-entry[\s\S]*\n<!-- END t3-bridge:sample -->/);
  }
  call(["disable", "sample"], { cwd: elsewhere });
  assert.deepEqual(snapshot(home).filter(([file]) => !file.startsWith("/bridge")), before);
  assert.equal(existsSync(copy), false);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
});

test("enable by path copies the plugin, so it keeps working when the folder it came from is gone", t => {
  const { root, state, call } = setup(t);
  const source = fixture(root, "runs", { commands: { "runs.hello": { run: "handler", description: "hello" } } }, echo);
  call(["install"]);
  call(["enable", source]);
  const copy = join(state, "plugins", "runs");
  assert.deepEqual(snapshot(copy), snapshot(source));
  rmSync(source, { recursive: true });
  assert.equal(JSON.parse(call(["call", "runs.hello"]).stdout).plugin.dir, copy);
  assert.match(call(["list"]).stdout, new RegExp("^runs\tauto\tenabled\t" + copy + "$", "m"));
  call(["disable", "runs"]);
  assert.equal(existsSync(copy), false);
  assert.deepEqual(readdirSync(state).filter(name => name === "plugins"), []);
  // Enabled again by its id, it is copied again from the folder it was first enabled from.
  assert.match(call(["enable", "runs"], { code: 1 }).stderr, /runs/);
  fixture(root, "runs", { commands: { "runs.hello": { run: "handler", description: "hello" } } }, echo);
  call(["enable", "runs"]);
  assert.equal(JSON.parse(call(["call", "runs.hello"]).stdout).plugin.dir, copy);
  assert.equal(call(["enable", source]).stdout, "Plugin already enabled\n");
});

test("a plugin enabled by path before plugins were copied keeps working, and disable leaves its folder alone", t => {
  const { root, home, state, call } = setup(t);
  const source = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const instructions = [join(home, ".claude", "CLAUDE.md"), join(home, "alt", "AGENTS.md")];
  call(["install"]);
  const before = checksums(instructions);
  call(["enable", source, "--activation", "always"]);
  // Rewrite the ledger as earlier versions left it: the plugin runs from the folder it was enabled from, with no copy.
  const ledgerFile = join(state, "ledger.json");
  const ledger = readJson(ledgerFile);
  assert.equal(ledger.plugins.alpha.dir, join(state, "plugins", "alpha"));
  ledger.plugins.alpha = { dir: source, mode: ledger.plugins.alpha.mode, status: "enabled", artifacts: ledger.plugins.alpha.artifacts };
  writeJson(ledgerFile, ledger);
  rmSync(join(state, "plugins"), { recursive: true });
  const sourceBefore = snapshot(source);

  assert.equal(call(["list"]).stdout, "alpha\talways\tenabled\t" + source + "\n");
  assert.equal(call(["call", "alpha.hello"]).stdout, "Hello from alpha\n");
  assert.equal(call(["enable", source]).stdout, "Plugin already enabled\n");
  assert.equal(existsSync(join(state, "plugins")), false);
  call(["disable", "alpha"]);
  assert.deepEqual(checksums(instructions), before);
  assert.equal(existsSync(join(home, ".claude", "skills", "alpha")), false);
  assert.deepEqual(snapshot(source), sourceBefore);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
});

/**
 * A plugin that earlier versions enabled by path from its own folder `$T3_BRIDGE_HOME/plugins/alpha`, as
 * `t3-bridge plugin new alpha --dir ~/.t3-bridge/plugins` lays it out: its ledger entry has that folder as `dir` and no `source`.
 */
function ownFolderInPluginsFolder(t) {
  const context = setup(t);
  const { root, state, call } = context;
  const source = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  call(["install"]);
  call(["enable", source, "--activation", "always"]);
  const folder = join(state, "plugins", "alpha");
  const ledgerFile = join(state, "ledger.json");
  const ledger = readJson(ledgerFile);
  assert.equal(ledger.plugins.alpha.dir, folder);
  delete ledger.plugins.alpha.source;
  writeJson(ledgerFile, ledger);
  rmSync(source, { recursive: true });
  writeFileSync(join(folder, "notes.md"), "the author's own file\n");
  return { ...context, folder, ledgerFile, before: snapshot(folder) };
}

test("disable leaves alone a plugin folder that earlier versions enabled by path inside the plugins folder", t => {
  const { home, folder, before, call } = ownFolderInPluginsFolder(t);
  assert.equal(call(["call", "alpha.hello"]).stdout, "Hello from alpha\n");
  call(["disable", "alpha"]);
  assert.equal(existsSync(join(home, ".claude", "skills", "alpha")), false);
  assert.deepEqual(snapshot(folder), before);
  assert.match(call(["list"]).stdout, /No plugins enabled/);
});

test("uninstall leaves alone a plugin folder that earlier versions enabled by path inside the plugins folder", t => {
  const { home, folder, before, call } = ownFolderInPluginsFolder(t);
  call(["uninstall"]);
  assert.equal(existsSync(join(home, ".claude", "skills", "alpha")), false);
  assert.deepEqual(snapshot(folder), before);
});

test("enable by id of a plugin that earlier versions enabled by path inside the plugins folder enables it in place", t => {
  const { root, home, folder, ledgerFile, before, call } = ownFolderInPluginsFolder(t);
  // Disabled the old way: the entry stays, without source, and its folder stays.
  const ledger = readJson(ledgerFile);
  const backup = join(root, "backup");
  cpSync(folder, backup, { recursive: true });
  call(["disable", "alpha"]);
  rmSync(folder, { recursive: true, force: true });
  cpSync(backup, folder, { recursive: true });
  writeJson(ledgerFile, { ...readJson(ledgerFile), plugins: { alpha: { ...ledger.plugins.alpha, status: "disabled", artifacts: [] } } });

  assert.equal(call(["enable", "alpha", "--activation", "always"]).stdout, "Enabled alpha\n");
  assert.deepEqual(snapshot(folder), before);
  assert.equal(call(["list"]).stdout, "alpha\talways\tenabled\t" + folder + "\n");
  assert.equal(call(["call", "alpha.hello"]).stdout, "Hello from alpha\n");
  assert.equal(readJson(ledgerFile).plugins.alpha.source, undefined);
  call(["disable", "alpha"]);
  assert.equal(existsSync(join(home, ".claude", "skills", "alpha")), false);
  assert.deepEqual(snapshot(folder), before);
});

test("enable by path of an own folder inside the plugins folder enables it in place; a copy made by enable is refused", t => {
  const { root, home, state, folder, ledgerFile, before, call } = ownFolderInPluginsFolder(t);
  assert.equal(call(["enable", folder]).stdout, "Plugin already enabled\n");
  assert.deepEqual(snapshot(folder), before);

  const beta = call(["plugin", "new", "beta", "--dir", join(state, "plugins")]).stdout.trim();
  const betaBefore = snapshot(beta);
  assert.equal(call(["enable", beta]).stdout, "Enabled beta\n");
  assert.equal(readJson(ledgerFile).plugins.beta.dir, beta);
  assert.equal(readJson(ledgerFile).plugins.beta.source, undefined);
  assert.equal(call(["call", "beta.hello"]).stdout, "Hello from beta\n");
  call(["disable", "beta"]);
  assert.equal(existsSync(join(home, ".claude", "skills", "beta")), false);
  assert.deepEqual(snapshot(beta), betaBefore);

  const gamma = call(["plugin", "new", "gamma", "--dir", root]).stdout.trim();
  call(["enable", gamma]);
  assert.match(call(["enable", join(state, "plugins", "gamma")], { code: 1 }).stderr, /a copy made by t3-bridge/);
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
  // An example with an entry skill, always activation and a command.
  const example = alwaysFixture(root, "example", { commands: { "example.hello": { run: "handler", description: "hello" } } });
  writeFileSync(join(example, "handler"), echo, { mode: 0o755 });
  call(["plugin", "check", example]);
  const checkFailure = (path, pattern) => assert.match(call(["plugin", "check", path], { code: 1 }).stderr, pattern);
  const missing = fixture(root, "missing");
  writeJson(join(missing, "plugin.json"), { apiVersion: 1, version: "1.0.0", description: "no id" });
  checkFailure(missing, /\bid\b/);
  checkFailure(fixture(root, "unsupported", { apiVersion: 2 }), /apiVersion/);
  checkFailure(fixture(root, "notfound", { hooks: { "run.finished": "absent" } }), /hooks\.run\.finished.*absent/);
  checkFailure(fixture(root, "missing-command", { commands: { test: { run: "absent", description: "test" } } }),
    /commands\.test\.run.*absent/);
  checkFailure(fixture(root, "badjson", { commands: { test: { run: "handler", description: "test" } } },
    "#!/bin/sh\nprintf 'invalid\\n'\n"), /badjson test .*stdout is not valid JSON/);
  checkFailure(fixture(root, "badcron", { hooks: { schedule: [{ cron: "not cron", run: "handler" }] } }, echo), /schedule\.0\.cron/);
});

test("command, lifecycle, custom event and hook failures have isolated JSON contracts", t => {
  const { root, home, state, env, call } = setup(t);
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
    apiVersion: 1, type: "command", name: "hello", plugin: { id: "good", dir: join(state, "plugins", "good"), config: { color: "blue" } },
    targets: defaultTargets({ home, env }), input: { first: true },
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

test("commands and hooks receive the targets, expanded, with providerCommands; targets.json overrides a whole key", t => {
  const { root, home, state, env, call } = setup(t);
  const defaults = defaultTargets({ home, env });
  const plugin = fixture(root, "probe", {
    hooks: { "probe.event": "handler" }, commands: { "probe.request": { run: "handler", description: "probe" } },
  }, echo);
  call(["install"]);
  call(["enable", plugin]);
  const received = () => {
    const command = JSON.parse(call(["call", "probe.request"]).stdout);
    call(["emit", "probe.event", "{}"]);
    const hook = records(state).filter(event => event.name === "probe.event").at(-1);
    assert.equal(hook.type, "hook");
    return [command.targets, hook.targets];
  };
  for (const targets of received()) {
    assert.deepEqual(targets, defaults);
    for (const path of [...targets.skillFolders, ...targets.instructionFiles]) assert.ok(path.startsWith(home + "/"), path);
    assert.ok(Object.keys(targets.providerCommands).length > 0);
  }

  const override = join(state, "targets.json");
  writeJson(override, {
    skillFolders: ["~/.agentrc/skills"], instructionFiles: ["${AGENT_HOME:-~/.agentrc}/INSTRUCTIONS.md"],
    providerCommands: { fakedriver: "fakecli" },
  });
  for (const targets of received()) {
    assert.deepEqual(targets, {
      skillFolders: [join(home, ".agentrc", "skills")], instructionFiles: [join(home, ".agentrc", "INSTRUCTIONS.md")],
      providerCommands: { fakedriver: "fakecli" }, providerSetup: defaults.providerSetup, githubToken: defaults.githubToken,
    });
  }
  // An override replaces only the keys it sets.
  writeJson(override, { providerCommands: { fakedriver: "fakecli" } });
  for (const targets of received()) {
    assert.deepEqual(targets.skillFolders, defaults.skillFolders);
    assert.deepEqual(targets.providerCommands, { fakedriver: "fakecli" });
  }
  for (const invalid of [["fakecli"], { fakedriver: "" }, { fakedriver: 3 }, "fakecli", null]) {
    writeJson(override, { providerCommands: invalid });
    assert.match(call(["call", "probe.request"], { code: 1 }).stderr, /Invalid target configuration: providerCommands/, JSON.stringify(invalid));
    assert.match(call(["emit", "probe.event", "{}"]).stderr, /Invalid target configuration: providerCommands/, JSON.stringify(invalid));
  }
});

test("commands and hooks receive providerSetup; an entry in targets.json replaces or adds that driver's entry alone", t => {
  const { root, state, call } = setup(t);
  const plugin = fixture(root, "probe", {
    hooks: { "probe.event": "handler" }, commands: { "probe.request": { run: "handler", description: "probe" } },
  }, echo);
  call(["install"]);
  call(["enable", plugin]);
  const received = () => {
    const command = JSON.parse(call(["call", "probe.request"]).stdout);
    call(["emit", "probe.event", "{}"]);
    return [command.targets.providerSetup, records(state).filter(event => event.name === "probe.event").at(-1).targets.providerSetup];
  };
  const drivers = ["claudeAgent", "codex", "opencode", "pi", "fx", "kiro", "muse", "antigravity"];
  const defaults = readJson(resolve("config/targets.default.json")).providerSetup;
  for (const found of received()) {
    assert.deepEqual(found, defaults);
    assert.deepEqual(Object.keys(found), drivers);
  }
  const own = { install: "install-own", logins: [{ id: "key", label: "Key", secret: { env: "OWN_KEY" }, hint: "Ask Sam.", check: "own --check" }] };
  writeJson(join(state, "targets.json"), { providerSetup: { codex: own, newdriver: own } });
  for (const found of received()) assert.deepEqual(found, { ...defaults, codex: own, newdriver: own });
  for (const invalid of [[own], { codex: "install" }, { codex: null }, "install", null]) {
    writeJson(join(state, "targets.json"), { providerSetup: invalid });
    assert.match(call(["call", "probe.request"], { code: 1 }).stderr, /Invalid target configuration: providerSetup/, JSON.stringify(invalid));
    assert.match(call(["emit", "probe.event", "{}"]).stderr, /Invalid target configuration: providerSetup/, JSON.stringify(invalid));
  }
});

test("every driver with a command has setup data: an install command, and logins that each store a secret, say where it comes from and have a check", () => {
  const { providerCommands, providerSetup } = readJson(resolve("config/targets.default.json"));
  const text = value => typeof value === "string" && value.trim() !== "";
  assert.deepEqual(Object.keys(providerSetup), Object.keys(providerCommands));
  for (const [driver, { install, logins }] of Object.entries(providerSetup)) {
    assert.ok(text(install), driver);
    assert.ok(Array.isArray(logins) && logins.length > 0, driver);
    assert.equal(new Set(logins.map(login => login.id)).size, logins.length, driver);
    for (const { id, label, secret, env = {}, files = {}, hint, url, check, ...rest } of logins) {
      const name = driver + " " + id;
      assert.ok(/^[a-z][a-z0-9-]*$/.test(id) && text(label), name);
      assert.deepEqual(Object.keys(secret).length, 1, name);
      assert.ok(/^[A-Z][A-Z0-9_]*$/.test(secret.env ?? "") || text(secret.stdin), name);
      assert.ok(Object.values(env).every(text), name);
      assert.ok(Object.keys(files).every(path => path.startsWith("~/")), name);
      assert.ok(check.startsWith(providerCommands[driver] + " "), name);
      assert.ok(text(hint), name + " has no hint");
      if (url !== undefined) assert.equal(new URL(url).protocol, "https:", name);
      assert.deepEqual(rest, {}, name);
    }
  }
});

test("commands and hooks receive githubToken; a githubToken in targets.json replaces it", t => {
  const { root, state, call } = setup(t);
  const plugin = fixture(root, "probe", {
    hooks: { "probe.event": "handler" }, commands: { "probe.request": { run: "handler", description: "probe" } },
  }, echo);
  call(["install"]);
  call(["enable", plugin]);
  const received = () => {
    const command = JSON.parse(call(["call", "probe.request"]).stdout);
    call(["emit", "probe.event", "{}"]);
    return [command.targets.githubToken, records(state).filter(event => event.name === "probe.event").at(-1).targets.githubToken];
  };
  const { githubToken } = readJson(resolve("config/targets.default.json"));
  assert.deepEqual(received(), [githubToken, githubToken]);
  const own = { hint: "Ask Sam for a token.", url: "https://git.example/tokens" };
  writeJson(join(state, "targets.json"), { githubToken: own });
  assert.deepEqual(received(), [own, own]);
  for (const invalid of [[own], "hint", null, {}, { hint: "", url: own.url }, { hint: own.hint }, { hint: own.hint, url: 3 }]) {
    writeJson(join(state, "targets.json"), { githubToken: invalid });
    assert.match(call(["call", "probe.request"], { code: 1 }).stderr, /Invalid target configuration: githubToken/, JSON.stringify(invalid));
  }
});

test("the default targets say how to create the GitHub token", () => {
  const { hint, url } = readJson(resolve("config/targets.default.json")).githubToken;
  assert.equal(url, "https://github.com/settings/personal-access-tokens/new");
  for (const name of ["Contents", "Pull requests", "Metadata", "Workflows"]) assert.ok(hint.includes(name), name);
});

test("commands and hooks receive T3_BRIDGE_CLI, the absolute path of the bridge's CLI, which runs the bridge with Node", t => {
  const { root, state, env, call } = setup(t);
  const recorder = '#!/usr/bin/env node\n' +
    'import { readFileSync, appendFileSync } from "node:fs";\n' +
    'const req = JSON.parse(readFileSync(0, "utf8"));\n' +
    'const seen = { type: req.type, cli: process.env.T3_BRIDGE_CLI ?? null };\n' +
    'if (req.type === "hook") appendFileSync(process.env.T3_BRIDGE_HOME + "/test-cli", JSON.stringify(seen) + "\\n");\n' +
    'console.log(JSON.stringify({ ok: true, output: seen }));\n';
  const plugin = fixture(root, "cli-probe", {
    hooks: { "cli-probe.event": "handler" }, commands: { "cli-probe.where": { run: "handler", description: "probe" } },
  }, recorder);
  call(["install"]);
  call(["enable", plugin]);
  // Without the variable in the caller's environment, and with another value there, the bridge sets its own.
  for (const extra of [{}, { T3_BRIDGE_CLI: "/elsewhere/cli.js" }]) {
    const command = JSON.parse(call(["call", "cli-probe.where"], { env: extra }).stdout);
    call(["emit", "cli-probe.event", "{}"], { env: extra });
    const hook = readFileSync(join(state, "test-cli"), "utf8").trim().split("\n").map(line => JSON.parse(line)).at(-1);
    for (const seen of [command, hook]) {
      assert.equal(typeof seen.cli, "string", seen.type);
      assert.ok(seen.cli.startsWith("/"), seen.type + ": " + seen.cli);
      assert.ok(existsSync(seen.cli), seen.type + ": " + seen.cli);
      assert.equal(seen.cli, cli, seen.type);
      const listed = spawnSync(process.execPath, [seen.cli, "list"], { encoding: "utf8", env });
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stdout, /^cli-probe\t/m);
    }
  }
});

test("a conditional target is written only when its ifExists path exists at enable; disable removes what enable wrote", t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const probe = fixture(root, "probe", { commands: { "probe.request": { run: "handler", description: "probe" } } }, echo);
  // Present: a folder named by ifExists, and an instruction file that is its own ifExists. Absent: a folder, and a
  // file whose folder exists.
  mkdirSync(join(home, ".present"));
  mkdirSync(join(home, ".cfg", "tool"), { recursive: true });
  mkdirSync(join(home, ".cfg", "other"));
  writeFileSync(join(home, ".cfg", "tool", "RULES.md"), "tool rules\n");
  call(["install"]);
  writeJson(join(state, "targets.json"), {
    skillFolders: ["~/.always/skills", { path: "~/.present/skills", ifExists: "~/.present" }, { path: "~/.absent/skills", ifExists: "~/.absent" }],
    instructionFiles: [
      "~/.always/RULES.md",
      { path: "${PRESENT_DIR:-~/.present}/RULES.md", ifExists: "${PRESENT_DIR:-~/.present}" },
      { path: "~/.absent/RULES.md", ifExists: "~/.absent" },
      { path: "~/.cfg/tool/RULES.md", ifExists: "~/.cfg/tool/RULES.md" },
      { path: "~/.cfg/other/RULES.md", ifExists: "~/.cfg/other/RULES.md" },
    ],
  });
  // The home folder outside the bridge's own state.
  const agents = () => snapshot(home).filter(([path]) => path !== "/bridge" && !path.startsWith("/bridge/"));
  const before = agents();
  call(["enable", alpha, "--activation", "always"]);
  for (const folder of [".always", ".present"]) assert.ok(existsSync(join(home, folder, "skills", "alpha", "SKILL.md")), folder);
  for (const file of [[".always", "RULES.md"], [".present", "RULES.md"], [".cfg", "tool", "RULES.md"]]) {
    assert.match(readFileSync(join(home, ...file), "utf8"), /<!-- BEGIN t3-bridge:alpha -->/, file.join("/"));
  }
  assert.equal(existsSync(join(home, ".absent")), false, "nothing is created for an absent condition");
  assert.equal(existsSync(join(home, ".cfg", "other", "RULES.md")), false);
  assert.deepEqual(readdirSync(join(home, ".cfg", "other")), []);

  // The request lists every path as a string, whether its condition holds or not.
  call(["enable", probe]);
  const request = JSON.parse(call(["call", "probe.request"]).stdout);
  assert.deepEqual(request.targets.skillFolders, [".always", ".present", ".absent"].map(folder => join(home, folder, "skills")));
  assert.deepEqual(request.targets.instructionFiles, [
    join(home, ".always", "RULES.md"), join(home, ".present", "RULES.md"), join(home, ".absent", "RULES.md"),
    join(home, ".cfg", "tool", "RULES.md"), join(home, ".cfg", "other", "RULES.md"),
  ]);
  call(["disable", "probe"]);

  // An agent installed after enable does not change what disable removes.
  mkdirSync(join(home, ".absent"));
  call(["disable", "alpha"]);
  assert.deepEqual(readdirSync(join(home, ".absent")), []);
  rmSync(join(home, ".absent"), { recursive: true });
  assert.deepEqual(agents(), before);
  // Enabled again, the plugin reaches the agent installed meanwhile.
  mkdirSync(join(home, ".absent"));
  call(["enable", "alpha", "--activation", "always"]);
  assert.ok(existsSync(join(home, ".absent", "skills", "alpha", "SKILL.md")));
  assert.match(readFileSync(join(home, ".absent", "RULES.md"), "utf8"), /t3-bridge:alpha/);
  call(["disable", "alpha"]);
  assert.deepEqual(readdirSync(join(home, ".absent")), []);
});

test("a conditional target under a symlinked parent is skipped with a warning; an unconditional one still fails enable", t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  // (a) The ifExists folder of a conditional skill folder is a link to a real folder.
  const linkedDir = join(root, "linked-dir");
  mkdirSync(linkedDir);
  symlinkSync(linkedDir, join(home, ".linked"));
  // (b) The folder of a conditional instruction file is a link to a folder that holds the file.
  const linkedCfg = join(root, "linked-cfg");
  mkdirSync(linkedCfg);
  writeFileSync(join(linkedCfg, "RULES.md"), "tool rules\n");
  mkdirSync(join(home, ".cfg"));
  symlinkSync(linkedCfg, join(home, ".cfg", "tool"));
  call(["install"]);
  writeJson(join(state, "targets.json"), {
    skillFolders: ["~/.always/skills", { path: "~/.linked/skills", ifExists: "~/.linked" }],
    instructionFiles: ["~/.always/RULES.md", { path: "~/.cfg/tool/RULES.md", ifExists: "~/.cfg/tool/RULES.md" }],
  });
  // The home folder outside the bridge's own state, with each link recorded as where it points.
  const agents = () => readdirSync(home, { withFileTypes: true, recursive: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(home.length), entry.isSymbolicLink() ? "-> " + readlinkSync(path)
      : entry.isDirectory() ? null : readFileSync(path).toString("base64")];
  }).filter(([path]) => path !== "/bridge" && !path.startsWith("/bridge/")).sort();
  const linked = () => [snapshot(linkedDir), snapshot(linkedCfg)];
  const before = agents();
  const linkedBefore = linked();

  const enabled = call(["enable", alpha, "--activation", "always"]);
  const warnings = enabled.stderr.split("\n").filter(Boolean);
  assert.equal(warnings.length, 2, enabled.stderr);
  for (const path of [join(home, ".linked", "skills"), join(home, ".cfg", "tool", "RULES.md")]) {
    assert.ok(warnings.some(line => line.includes(path) && /symlink or non-directory parent/.test(line)), path + "\n" + enabled.stderr);
  }
  assert.ok(existsSync(join(home, ".always", "skills", "alpha", "SKILL.md")));
  assert.match(readFileSync(join(home, ".always", "RULES.md"), "utf8"), /<!-- BEGIN t3-bridge:alpha -->/);
  assert.deepEqual(linked(), linkedBefore, "nothing is written through a link");
  assert.match(call(["list"]).stdout, /^alpha\talways\tenabled\t/m);
  assert.doesNotMatch(readFileSync(join(state, "ledger.json"), "utf8"), /\.linked|\.cfg/, "the ledger records nothing for a skipped target");

  call(["disable", "alpha"]);
  assert.deepEqual(agents(), before);
  assert.deepEqual(linked(), linkedBefore);

  // (c) An unconditional target under a link still fails enable, and nothing is written.
  writeJson(join(state, "targets.json"), { skillFolders: ["~/.always/skills", "~/.linked/skills"], instructionFiles: ["~/.always/RULES.md"] });
  const failed = call(["enable", alpha, "--activation", "always"], { code: 1 });
  assert.match(failed.stderr, new RegExp(join(home, ".linked").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ": symlink or non-directory parent"));
  assert.match(call(["list"]).stdout, /No plugins enabled/);
  assert.deepEqual(agents(), before);
  assert.deepEqual(linked(), linkedBefore);
});

/** Every entry under `root` except the subtree `exclude`, with its mode; a link is recorded as where it points. */
function tree(root, exclude) {
  return readdirSync(root, { withFileTypes: true, recursive: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    const mode = (lstatSync(path).mode & 0o777).toString(8);
    return [path.slice(root.length), entry.isSymbolicLink() ? "-> " + readlinkSync(path)
      : entry.isDirectory() ? "dir " + mode : mode + " " + readFileSync(path).toString("base64")];
  }).filter(([path]) => exclude === undefined || (path !== exclude && !path.startsWith(exclude + "/"))).sort();
}

test("a conditional target that fails a check or a write at enable is skipped with one warning; disable restores the home folder", async t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  call(["install"]);
  const shared = join(root, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "RULES.md"), "shared rules\n");
  const always = { skillFolders: ["~/.always/skills"], instructionFiles: ["~/.always/RULES.md"] };
  const locked = () => { mkdirSync(join(home, ".locked")); chmodSync(join(home, ".locked"), 0o555); };
  // Each case: a layout under `top` in the home folder, and the one conditional entry that it stops enable from writing.
  const cases = [
    { name: "instruction file that is its own ifExists and a link to a regular file", top: ".cfg", key: "instructionFiles",
      path: "~/.cfg/tool/RULES.md", ifExists: "~/.cfg/tool/RULES.md",
      make: () => { mkdirSync(join(home, ".cfg", "tool"), { recursive: true }); symlinkSync(join(shared, "RULES.md"), join(home, ".cfg", "tool", "RULES.md")); } },
    { name: "instruction file that is a link to a regular file", top: ".link", key: "instructionFiles",
      path: "~/.link/RULES.md", ifExists: "~/.link",
      make: () => { mkdirSync(join(home, ".link")); symlinkSync("../../shared/RULES.md", join(home, ".link", "RULES.md")); } },
    { name: "instruction file that is a folder", top: ".dir", key: "instructionFiles", path: "~/.dir/RULES.md", ifExists: "~/.dir",
      make: () => mkdirSync(join(home, ".dir", "RULES.md"), { recursive: true }) },
    { name: "instruction file with mode 0444", top: ".ro", key: "instructionFiles", path: "~/.ro/RULES.md", ifExists: "~/.ro", permission: true,
      make: () => { mkdirSync(join(home, ".ro")); writeFileSync(join(home, ".ro", "RULES.md"), "own rules\n", { mode: 0o444 }); } },
    { name: "folder with mode 0555 where the skill folder's parent must be created", top: ".locked", key: "skillFolders",
      path: "~/.locked/config/skills", ifExists: "~/.locked", permission: true, make: locked },
    { name: "folder with mode 0555 that would hold a new instruction file", top: ".locked", key: "instructionFiles",
      path: "~/.locked/RULES.md", ifExists: "~/.locked", permission: true, make: locked },
    { name: "skill folder that already holds a folder with the plugin's skill name", top: ".taken", key: "skillFolders",
      path: "~/.taken/skills", ifExists: "~/.taken",
      make: () => { mkdirSync(join(home, ".taken", "skills", "alpha"), { recursive: true }); writeFileSync(join(home, ".taken", "skills", "alpha", "NOTES.md"), "own\n"); } },
  ];
  for (const item of cases) await t.test(item.name, { skip: item.permission && process.getuid() === 0 && "not run as root, where mode bits do not restrict access" }, () => {
    item.make();
    try {
      writeJson(join(state, "targets.json"), { ...always, [item.key]: [...always[item.key], { path: item.path, ifExists: item.ifExists }] });
      const before = tree(home, "/bridge");
      const sharedBefore = tree(shared);
      const enabled = call(["enable", alpha, "--activation", "always"]);
      const warnings = enabled.stderr.split("\n").filter(Boolean);
      assert.equal(warnings.length, 1, item.name + "\n" + enabled.stderr);
      assert.ok(warnings[0].includes(item.path.replace(/^~/, home)), item.name + ": " + warnings[0]);
      assert.ok(existsSync(join(home, ".always", "skills", "alpha", "SKILL.md")), item.name);
      assert.match(readFileSync(join(home, ".always", "RULES.md"), "utf8"), /<!-- BEGIN t3-bridge:alpha -->/, item.name);
      // Nothing is written through a link, and nothing partly created or written remains for the skipped target.
      assert.deepEqual(tree(shared), sharedBefore, item.name);
      const outsideAlways = list => list.filter(([path]) => path !== "/.always" && !path.startsWith("/.always/"));
      assert.deepEqual(outsideAlways(tree(home, "/bridge")), outsideAlways(before), item.name);
      assert.ok(!readFileSync(join(state, "ledger.json"), "utf8").includes(join(home, item.top)), item.name + ": the ledger records nothing for it");
      assert.match(call(["list"]).stdout, /^alpha\talways\tenabled\t/m, item.name);
      call(["disable", "alpha"]);
      assert.deepEqual(tree(home, "/bridge"), before, item.name);
      assert.deepEqual(tree(shared), sharedBefore, item.name);
    } finally {
      if (existsSync(join(home, ".locked"))) chmodSync(join(home, ".locked"), 0o755);
      rmSync(join(home, item.top), { recursive: true });
    }
  });
});

test("a conditional entry that does not expand to an absolute path is left out of requests, and skipped with a warning at enable", t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const probe = fixture(root, "probe", {
    hooks: { "probe.event": "handler" }, commands: { "probe.request": { run: "handler", description: "probe" } },
  }, echo);
  // The relative value names a folder that exists where the bridge runs, so it would be found there if it were used.
  const cwd = join(root, "cwd");
  mkdirSync(join(cwd, "rel", "dir"), { recursive: true });
  mkdirSync(join(home, ".cond"));
  const env = { REL_DIR: "rel/dir", REL_COND: "rel/dir" };
  const unset = "T3_BRIDGE_TEST_UNSET_DIR";
  assert.equal(process.env[unset], undefined);
  call(["install"]);
  writeJson(join(state, "targets.json"), {
    skillFolders: ["~/.always/skills", { path: "${REL_DIR:-~/.rel}/skills", ifExists: "${REL_DIR:-~/.rel}" }],
    instructionFiles: [
      "~/.always/RULES.md",
      { path: "${REL_DIR:-~/.rel}/RULES.md", ifExists: "${REL_DIR:-~/.rel}" },
      // An absolute path whose condition is relative, and a variable that is not set and has no default.
      { path: "~/.cond/RULES.md", ifExists: "${REL_COND:-~/.cond}" },
      { path: "${" + unset + "}/RULES.md", ifExists: "${" + unset + "}" },
    ],
  });
  call(["enable", probe], { env, cwd });
  const expected = { skillFolders: [join(home, ".always", "skills")], instructionFiles: [join(home, ".always", "RULES.md")] };
  const command = call(["call", "probe.request"], { env, cwd });
  assert.equal(command.stderr, "");
  const request = JSON.parse(command.stdout);
  assert.deepEqual({ skillFolders: request.targets.skillFolders, instructionFiles: request.targets.instructionFiles }, expected);
  const emitted = call(["emit", "probe.event", "{}"], { env, cwd });
  assert.equal(emitted.stderr, "");
  const hook = records(state).filter(event => event.name === "probe.event").at(-1);
  assert.deepEqual({ skillFolders: hook.targets.skillFolders, instructionFiles: hook.targets.instructionFiles }, expected);

  const before = tree(home, "/bridge");
  const enabled = call(["enable", alpha, "--activation", "always"], { env, cwd });
  const warnings = enabled.stderr.split("\n").filter(Boolean);
  assert.equal(warnings.length, 4, enabled.stderr);
  for (const path of ["${REL_DIR:-~/.rel}/skills", "${REL_DIR:-~/.rel}/RULES.md", "~/.cond/RULES.md", "${" + unset + "}/RULES.md"]) {
    assert.ok(warnings.some(line => line.includes(path)), path + "\n" + enabled.stderr);
  }
  assert.ok(existsSync(join(home, ".always", "skills", "alpha", "SKILL.md")));
  assert.match(readFileSync(join(home, ".always", "RULES.md"), "utf8"), /<!-- BEGIN t3-bridge:alpha -->/);
  assert.deepEqual(readdirSync(join(cwd, "rel", "dir")), []);
  assert.deepEqual(readdirSync(join(home, ".cond")), []);
  assert.equal(existsSync(join(home, ".rel")), false);
  assert.match(call(["list"], { env, cwd }).stdout, /^alpha\talways\tenabled\t/m);
  call(["disable", "alpha"], { env, cwd });
  assert.deepEqual(tree(home, "/bridge"), before);
});

test("an unconditional entry that does not expand to an absolute path is left out of requests; enable still fails on it", t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const beta = call(["plugin", "new", "beta", "--dir", root]).stdout.trim();
  const probe = fixture(root, "probe", {
    hooks: { "probe.event": "handler" }, commands: { "probe.request": { run: "handler", description: "probe" } },
  }, echo);
  // The relative value names a folder that exists where the bridge runs, so it would be found there if it were used.
  const cwd = join(root, "cwd");
  mkdirSync(join(cwd, "rel", "dir"), { recursive: true });
  const env = { REL_DIR: "rel/dir" };
  const unset = "T3_BRIDGE_TEST_UNSET_DIR";
  assert.equal(process.env[unset], undefined);
  const { providerSetup, githubToken } = readJson(resolve("config/targets.default.json"));
  call(["install"]);
  call(["enable", alpha]);
  call(["enable", probe]);
  writeJson(join(state, "targets.json"), {
    skillFolders: ["~/.always/skills", "${REL_DIR:-~/.rel}/skills"],
    // A variable that is not set and has no default does not expand either.
    instructionFiles: ["${REL_DIR:-~/.rel}/RULES.md", "~/.always/RULES.md", "${" + unset + "}/RULES.md"],
    providerCommands: { fakedriver: "fakecli" },
  });

  const hello = call(["call", "alpha.hello", "{}"], { env, cwd });
  assert.equal(hello.stderr, "");
  assert.match(hello.stdout, /Hello from alpha/);
  const expected = {
    skillFolders: [join(home, ".always", "skills")], instructionFiles: [join(home, ".always", "RULES.md")],
    providerCommands: { fakedriver: "fakecli" }, providerSetup, githubToken,
  };
  const command = call(["call", "probe.request"], { env, cwd });
  assert.equal(command.stderr, "");
  assert.deepEqual(JSON.parse(command.stdout).targets, expected);
  const emitted = call(["emit", "probe.event", "{}"], { env, cwd });
  assert.equal(emitted.stderr, "");
  const hook = records(state).filter(event => event.name === "probe.event").at(-1);
  assert.equal(hook.type, "hook");
  assert.deepEqual(hook.targets, expected);

  // enable keeps the base commit's behaviour: an unconditional target that does not expand aborts it, and nothing is written.
  const before = tree(home, "/bridge");
  assert.match(call(["enable", beta, "--activation", "always"], { env, cwd, code: 1 }).stderr,
    /Target must be absolute: \$\{REL_DIR:-~\/\.rel\}\/skills/);
  assert.doesNotMatch(call(["list"]).stdout, /^beta\t/m);
  assert.deepEqual(tree(home, "/bridge"), before);
  assert.deepEqual(readdirSync(join(cwd, "rel", "dir")), []);
});

test("the same failures on an unconditional target still abort enable, and write nothing", t => {
  const { root, home, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  const shared = join(root, "shared");
  mkdirSync(shared);
  writeFileSync(join(shared, "RULES.md"), "shared rules\n");
  mkdirSync(join(home, ".link"));
  symlinkSync(join(shared, "RULES.md"), join(home, ".link", "RULES.md"));
  mkdirSync(join(home, ".taken", "skills", "alpha"), { recursive: true });
  const env = { REL_DIR: "rel/dir" };
  call(["install"]);
  const before = tree(home, "/bridge");
  const sharedBefore = tree(shared);
  const cases = [
    [{ skillFolders: ["~/.always/skills"], instructionFiles: ["~/.always/RULES.md", "~/.link/RULES.md"] },
      new RegExp(join(home, ".link", "RULES.md").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ": expected a regular instruction file")],
    [{ skillFolders: ["~/.always/skills", "~/.taken/skills"], instructionFiles: ["~/.always/RULES.md"] }, /: skill already exists/],
    [{ skillFolders: ["~/.always/skills"], instructionFiles: ["~/.always/RULES.md", "${REL_DIR:-~/.rel}/RULES.md"] },
      /Target must be absolute: \$\{REL_DIR:-~\/\.rel\}\/RULES\.md/],
  ];
  for (const [targets, error] of cases) {
    writeJson(join(state, "targets.json"), targets);
    assert.match(call(["enable", alpha, "--activation", "always"], { env, code: 1 }).stderr, error);
    assert.match(call(["list"]).stdout, /No plugins enabled/);
    assert.deepEqual(tree(home, "/bridge"), before, String(error));
    assert.deepEqual(tree(shared), sharedBefore, String(error));
  }
});

test("a target entry that is neither a path string nor {path, ifExists} is rejected", t => {
  const { root, state, call } = setup(t);
  const alpha = call(["plugin", "new", "alpha", "--dir", root]).stdout.trim();
  call(["install"]);
  call(["enable", fixture(root, "probe", { commands: { "probe.request": { run: "handler", description: "probe" } } }, echo)]);
  const invalid = [3, null, ["~/x"], {}, { path: "~/x" }, { ifExists: "~/x" }, { path: 3, ifExists: "~/x" }, { path: "~/x", ifExists: null },
    { path: "", ifExists: "~/x" }, { path: "~/x", ifExists: "~/x", other: true }];
  for (const key of ["skillFolders", "instructionFiles"]) {
    for (const entry of invalid) {
      writeJson(join(state, "targets.json"), { [key]: ["~/ok", entry] });
      const pattern = new RegExp("Invalid target configuration: " + key + " entry 1 must be a path or an object \\{\"path\", \"ifExists\"\\}");
      assert.match(call(["enable", alpha, "--activation", "always"], { code: 1 }).stderr, pattern, key + " " + JSON.stringify(entry));
      assert.match(call(["call", "probe.request"], { code: 1 }).stderr, pattern, key + " " + JSON.stringify(entry));
    }
  }
});

test("targets.default.json keeps its four unconditional entries and adds the seven conditional ones of the spec", () => {
  const defaults = readJson(resolve("config/targets.default.json"));
  const entries = [...defaults.skillFolders, ...defaults.instructionFiles];
  const plain = entries.filter(entry => typeof entry === "string");
  const conditional = entries.filter(entry => typeof entry !== "string");
  assert.equal(plain.length, 4);
  assert.equal(conditional.length, 7);
  assert.equal(defaults.skillFolders.filter(entry => typeof entry !== "string").length, 1);
  for (const entry of conditional) {
    assert.deepEqual(Object.keys(entry).sort(), ["ifExists", "path"]);
    assert.ok(entry.path === entry.ifExists || entry.path.startsWith(entry.ifExists + "/"), JSON.stringify(entry));
  }
  // The exact lists are the spec's (version 4, decision 27); their digest keeps agent names out of this file.
  const digest = list => createHash("sha256").update(JSON.stringify(list)).digest("hex");
  assert.equal(digest(plain), "39934bbd03cdebabe0d4fdd6884ef1dd0ad4caa65c4a8205b0f4149bc8513893");
  assert.equal(digest(conditional), "95aa3d16f8bc62348871861179fdb8b8b02f9f9289264be441b2eaebabdbbfda");
});

test("call rejects invalid stdout and commands that exceed the timeout", t => {
  const { root, call } = setup(t);
  call(["install"]);
  call(["enable", fixture(root, "bad", { commands: { invalid: { run: "handler", description: "test" } } },
    "#!/bin/sh\nprintf 'not JSON'\n")]);
  call(["enable", fixture(root, "slow", { commands: { slow: { run: "handler", description: "test" } } },
    `#!/bin/sh\nsleep 1\nprintf '{"ok":true}'\n`)]);
  assert.match(call(["call", "invalid"], { code: 1 }).stderr, /stdout is not valid JSON/);
  assert.match(call(["call", "slow"], { code: 1, env: { T3_BRIDGE_TIMEOUT_MS: "100" } }).stderr, /timed out after 100 ms/);
});

test("the manifest accepts a command timeoutMs from 1 to 3600000 and rejects other values", t => {
  const { root, call } = setup(t);
  const plugin = (id, timeoutMs) => fixture(root, id, { commands: { test: { run: "handler", description: "test", timeoutMs } } }, echo);
  call(["plugin", "check", plugin("timeout-1000", 1000)]);
  call(["plugin", "check", plugin("timeout-max", 3_600_000)]);
  for (const [id, value] of [["zero", 0], ["fraction", 1.5], ["too-long", 3_600_001], ["text", "1000"]]) {
    assert.match(call(["plugin", "check", plugin(id, value)], { code: 1 }).stderr,
      /commands\.test\.timeoutMs must be an integer from 1 to 3600000/, id);
  }
});

test("the manifest accepts an instruction of 1 to 400 characters on one line and rejects other values", t => {
  const { root, call } = setup(t);
  const plugin = (id, instruction) => fixture(root, id, { instruction });
  call(["plugin", "check", plugin("one-character", "a")]);
  call(["plugin", "check", plugin("exactly-400", "a".repeat(400))]);
  call(["plugin", "check", plugin("padded", "  " + "a".repeat(400) + "  ")]);
  for (const [id, value, rule] of [
    ["empty", "", /instruction must be a non-empty string/],
    ["blank", "   ", /instruction must be a non-empty string/],
    ["too-long", "a".repeat(401), /instruction must be at most 400 characters/],
    ["line-feed", "a\nb", /instruction must be a single line/],
    ["carriage-return", "a\rb", /instruction must be a single line/],
    ["trailing-line-feed", "a\n", /instruction must be a single line/],
    ["leading-carriage-return", "\ra", /instruction must be a single line/],
    ["comment-open", "a <!-- b", /instruction must not contain <!-- or -->/],
    ["comment-close", "a --> b", /instruction must not contain <!-- or -->/],
    ["number", 5, /instruction must be a non-empty string/],
  ]) {
    assert.match(call(["plugin", "check", plugin(id, value)], { code: 1 }).stderr, rule, id);
  }
});

test("a command timeoutMs replaces T3_BRIDGE_TIMEOUT_MS and the default; commands without it keep the default", t => {
  const { root, call } = setup(t);
  const sleeper = `#!/bin/sh\nsleep 3\nprintf '{"ok":true}'\n`;
  const own = fixture(root, "own-timeout", { commands: { "own.slow": { run: "handler", description: "test", timeoutMs: 1000 } } }, sleeper);
  call(["install"]);
  call(["enable", fixture(root, "default-timeout", { commands: { "default.slow": { run: "handler", description: "test" } } }, sleeper)]);
  call(["enable", own]);
  assert.match(call(["call", "own.slow"], { code: 1, env: { T3_BRIDGE_TIMEOUT_MS: "10000" } }).stderr, /timed out after 1000 ms/);
  assert.match(call(["call", "default.slow"], { code: 1, env: { T3_BRIDGE_TIMEOUT_MS: "1500" } }).stderr, /timed out after 1500 ms/);
  assert.match(call(["plugin", "check", own], { code: 1, env: { T3_BRIDGE_TIMEOUT_MS: "10000" } }).stderr, /timed out after 1000 ms/);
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

test("serve executes a scheduled hook at its due time and releases its lock after SIGKILL", async t => {
  const ctx = setup(t);
  const clock = join(ctx.root, "clock.mjs");
  const due = Date.UTC(2026, 11, 5, 10, 1);
  const advance = join(ctx.root, "advance-clock");
  writeFileSync(clock, `import { existsSync } from "node:fs";
Date.now = () => existsSync(${JSON.stringify(advance)}) ? ${due} : ${due - 1000};
`);
  ctx.call(["install"]);
  const cron = "* * * * *";
  ctx.call(["enable", fixture(ctx.root, "tick", { hooks: { schedule: [{ cron, run: "handler" }] } }, echo)]);
  const runner = await start(t, ctx, ["serve", "--local"], { NODE_OPTIONS: "--import=" + clock });
  writeFileSync(advance, "");
  await eventually(() => records(ctx.state).length === 1, "serve did not call the scheduled executable");
  assert.deepEqual(records(ctx.state), [{
    apiVersion: 1, type: "hook", name: "schedule", plugin: { id: "tick", dir: join(ctx.state, "plugins", "tick"), config: {} },
    targets: defaultTargets(ctx), event: { cron, occurredAt: new Date(due).toISOString() },
  }]);
  assert.match(ctx.call(["uninstall"], { code: 1 }).stderr, /Cannot lock/);
  runner.child.kill("SIGKILL");
  assert.equal((await runner.done)[1], "SIGKILL");
  ctx.call(["uninstall"]);
});

test("serve polls T3 events, recovers from unauthorized and restarted sessions, and stores the cursor", async t => {
  const ctx = setup(t);
  const { state, root, call } = ctx;
  call(["install"]);
  call(["enable", fixture(root, "runs", {
    hooks: { "run.finished": "handler" }, commands: { "runs.show": { run: "handler", description: "show runs" } },
  }, runLog)]);
  call(["enable", fixture(root, "input", { hooks: { "input.needed": "handler" } }, echo)]);
  const occurred = { first: "2026-12-05T00:00:00.000Z", second: "2026-12-05T00:02:00.000Z" };
  const runs = () => call(["call", "runs.show"]).stdout.split("\n").filter(Boolean);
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
      // Each event happened at its own time, and T3 published it later: the hook gets occurredAt, not the envelope's timestamp.
      const event = {
        eventId: id,
        timestamp: "2026-12-05T09:00:00.000Z",
        data: {
          type: name, threadId: id, projectId: "project", runId: "run", occurredAt: occurred[id],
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
  await eventually(() => records(state).length > 0 && runs().length > 0, "first T3 events not delivered");
  assert.deepEqual(runs(), [occurred.first + "\tfirst\tcompleted"]);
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
  await eventually(() => runs().length > 1, "T3 poll did not recover");
  assert.deepEqual(runs(), [occurred.first + "\tfirst\tcompleted", occurred.second + "\tsecond\tfailed"]);
  assert.ok(sawRestartCursor);
  assert.ok(issued.some(([name]) => name === "thread.needs_input"));
  call(["disable", "runs"]);
  assert.match(call(["call", "runs.show"], { code: 1 }).stderr, /Command not found/);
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
