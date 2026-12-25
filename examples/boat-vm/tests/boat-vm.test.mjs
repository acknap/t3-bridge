import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { boatCalls, FakeT3, failBoat, installFakes, t3Calls, vmPath } from "./boat-vm-fakes.mjs";
import { withoutOwnBlock } from "../lib/bootstrap.mjs";

const plugin = resolve("examples/boat-vm");
const writeJson = (file, value) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const SOURCE = { providerInstanceId: "src", model: "model-a", options: { effort: "high" } };

/**
 * A machine with a fake Boat, a fake T3 and boat-vm's data folder, all in one temporary folder. No provider file is
 * written. `h.targets` is the `targets` field of every request, as the bridge sends it (paths expanded).
 */
async function harness(t, { settings } = {}) {
  const root = mkdtempSync(join(tmpdir(), "boat-vm-test-"));
  const home = join(root, "home");
  const bridge = join(home, ".t3-bridge");
  const t3home = join(home, ".t3");
  const settingsPath = join(t3home, "userdata", "settings.json");
  const tools = join(root, "tools"), boatRoot = join(root, "boat"), t3Root = join(root, "t3");
  const sessionToken = "t3-session-token-" + process.pid;
  mkdirSync(home);
  installFakes({ tools, boatRoot, t3Root, sessionToken });
  const builtins = [{ instanceId: "builtin-src", driver: "fakedriver", enabled: true, installed: true, status: "ready", models: [{ slug: "model-a" }] }];
  const t3 = await new FakeT3({ settingsPath, secretsDir: join(t3home, "userdata", "secrets", "files"), sessionToken, builtins }).start();
  writeJson(settingsPath, settings ?? { theme: "dark", nested: { keep: [1, 2, { x: "y" }] }, providerInstances: { src: { driver: "fakedriver", enabled: true, displayName: "Source" } } });
  // The file earlier versions of the plugin read; nothing writes it unless a test does.
  const providersFile = join(bridge, "data", "boat-vm", "providers.json");
  const targets = {
    skillFolders: [join(home, ".agentrc", "skills")], instructionFiles: [join(home, ".agentrc", "INSTRUCTIONS.md")],
    providerCommands: { fakedriver: "fakecli" },
  };
  const env = {
    PATH: tools + ":" + process.env.PATH, HOME: home, T3_BRIDGE_HOME: bridge, T3CODE_HOME: t3home,
    FAKE_BOAT_ROOT: boatRoot, FAKE_BOAT_COORD: home, FAKE_T3_ROOT: t3Root, LANG: "C",
    BOAT_VM_READY_WAIT_MS: "5000", BOAT_VM_TUNNEL_WAIT_MS: "10000", BOAT_VM_DELETE_WAIT_MS: "3000", BOAT_VM_POLL_MS: "100",
    BOAT_VM_GRACE_MS: "300", BOAT_VM_DETACH_WAIT_MS: "3000", BOAT_VM_CALL_REFRESH_MS: "200",
    // As the bridge sets it for every command: the path of its CLI, which `start` records for the relay.
    T3_BRIDGE_CLI: resolve("dist/cli.js"),
  };
  const config = { environment: "test-env", t3Port: t3.port, passEnv: "PASS_ME" };

  /** Runs one boat-vm command as the bridge does; resolves with its parsed response. */
  const command = (name, input = {}, overrides = {}, extraEnv = {}) => new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(plugin, "bin", "boat-vm.mjs")], { cwd: plugin, env: { ...env, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject);
    child.on("close", code => {
      try { resolvePromise({ code, stderr, ...JSON.parse(stdout) }); }
      catch { reject(new Error("exit " + code + "; stdout " + stdout + "; stderr " + stderr)); }
    });
    child.stdin.end(JSON.stringify({ apiVersion: 1, type: "command", name, plugin: { id: "boat-vm", dir: plugin, config: { ...config, ...overrides } }, targets: h.targets, input }) + "\n");
  });

  // Provider processes a test started end first: they may still write into the folder removed below.
  const closers = [];
  t.after(async () => {
    for (const close of closers) await close();
    for (const vm of existsSync(join(bridge, "data", "boat-vm", "runs")) ? readdirSync(join(bridge, "data", "boat-vm", "runs")) : []) {
      try { process.kill(readJson(join(bridge, "data", "boat-vm", "runs", vm, "relay.pid")).pid, "SIGKILL"); } catch {}
    }
    if (existsSync(join(boatRoot, "forwards"))) {
      for (const line of readFileSync(join(boatRoot, "forwards"), "utf8").trim().split("\n")) {
        try { process.kill(Number(line.split(" ")[3]), "SIGKILL"); } catch {}
      }
    }
    await t3.close();
    rmSync(root, { recursive: true, force: true });
  });
  const h = { root, home, bridge, t3home, settingsPath, tools, boatRoot, t3Root, t3, env, config, command, providersFile, sessionToken, targets, closers };
  return h;
}

/** Whether nothing is kept on this machine for run `vm`: no provider instance, record, run folder, lock or list row. */
async function assertNothingKept(h, vm, what = vm) {
  assert.equal(Object.hasOwn(instances(h), "boat-" + vm), false, what + ": provider instance");
  assert.equal(existsSync(runFile(h, vm)), false, what + ": run record");
  assert.equal(existsSync(runFile(h, vm).slice(0, -".json".length)), false, what + ": run folder");
  const locks = join(h.bridge, "data", "boat-vm", "locks");
  assert.deepEqual(existsSync(locks) ? readdirSync(locks).filter(name => name.includes(vm)) : [], [], what + ": locks");
  assert.equal((await h.command("boat-vm.list")).output.some(run => run.vm === vm), false, what + ": listed");
}

// Input, config and the command name ------------------------------------------------------------------------------

test("boat-vm.start refuses a missing environment, an unknown command or source, or an invalid target, before any Boat call", async t => {
  const h = await harness(t);
  const refused = async (input, overrides, pattern) => {
    const response = await h.command("boat-vm.start", input, overrides);
    assert.equal(response.ok, false, JSON.stringify(response));
    assert.match(response.error.message, pattern);
  };
  const sourceEntry = config => writeJson(h.settingsPath, { providerInstances: { src: { driver: "fakedriver", enabled: true, ...(config ? { config } : {}) } } });
  await refused({ target: SOURCE }, { environment: "" }, /environment.*empty|Boat environment/i);
  await refused({ target: SOURCE }, { environment: "   " }, /environment/i);
  await refused({}, {}, /target.*object/);
  await refused({ target: { model: "model-a" } }, {}, /providerInstanceId/);
  await refused({ target: { providerInstanceId: "src" } }, {}, /model/);
  await refused({ target: { ...SOURCE, options: "high" } }, {}, /options/);
  await refused({ target: { ...SOURCE, options: [{ id: "effort" }] } }, {}, /options/);
  await refused({ target: { ...SOURCE, providerInstanceId: "absent" } }, {}, /absent.*not.*(found|known)/i);
  await refused({ target: SOURCE }, { t3Port: 0 }, /t3Port/);
  await refused({ target: SOURCE }, { passEnv: "bad-name" }, /passEnv.*bad-name/);
  await refused({ target: SOURCE }, { passEnv: "OK, A=B" }, /passEnv.*A=B/);
  await refused({ target: SOURCE }, { passEnv: ["PASS_ME"] }, /passEnv/);

  // A driver with no binaryPath and no providerCommands entry: the decided message, with the real driver and path.
  h.targets.providerCommands = { otherdriver: "othercli" };
  const unknown = "no command is known for T3 driver fakedriver: add \"providerCommands\": {\"fakedriver\": \"<command>\"} to " + join(h.bridge, "targets.json");
  for (const source of ["src", "builtin-src"]) {
    // A built-in instance that settings.json does not list is found through T3's server.getConfig.
    const response = await h.command("boat-vm.start", { target: { ...SOURCE, providerInstanceId: source } });
    assert.equal(response.ok, false, JSON.stringify(response));
    assert.equal(response.error.message, unknown);
  }
  // A command name that is not a plain command, from either source.
  h.targets.providerCommands = { fakedriver: "fake cli; rm" };
  await refused({ target: SOURCE }, {}, /command.*fake cli; rm/);
  h.targets.providerCommands = { fakedriver: "fakecli" };
  sourceEntry({ binaryPath: "/opt/x/bad name" });
  await refused({ target: SOURCE }, {}, /command.*bad name/);
  // A source instance that runs on a VM itself: its binary is boat-vm's own wrapper.
  sourceEntry({ binaryPath: join(plugin, "bin", "boat-provider.mjs") });
  await refused({ target: SOURCE }, {}, /src.*boat-vm|boat-vm.*src/);
  sourceEntry({ binaryPath: "/elsewhere/plugins/boat-vm/bin/boat-provider.mjs" });
  await refused({ target: SOURCE }, {}, /src.*boat-vm|boat-vm.*src/);
  assert.deepEqual(boatCalls(h.boatRoot), []);
});

test("boat-vm.start needs no provider file: the command is the base name of the source's binaryPath, else the driver's providerCommands entry", async t => {
  const h = await harness(t);
  const started = async vm => {
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    const response = await h.command("boat-vm.start", { target: SOURCE });
    assert.equal(response.ok, true, JSON.stringify(response));
    return readJson(join(h.bridge, "data", "boat-vm", "runs", vm + ".json"));
  };
  assert.equal(existsSync(h.providersFile), false);
  assert.equal((await started("bx_table")).cli, "fakecli");
  // An existing provider file of an earlier version is ignored.
  writeJson(h.providersFile, { fakedriver: { cli: "othercli", loginCheck: "false", instructionFile: "/a", skillFolder: "/b", passEnv: ["X"] } });
  const ignored = await started("bx_ignored");
  assert.equal(ignored.cli, "fakecli");
  assert.deepEqual(ignored.passEnv, ["PASS_ME"]);
  // The source instance's binaryPath wins over the table.
  const settings = readJson(h.settingsPath);
  settings.providerInstances.src.config = { binaryPath: "/opt/x/customcli" };
  writeJson(h.settingsPath, settings);
  assert.equal((await started("bx_binary")).cli, "customcli");
  h.targets.providerCommands = {};
  assert.equal((await started("bx_binaryonly")).cli, "customcli");
});

// Step 3: VM creation and run record ----------------------------------------------------------------------------------

const mode = path => statSync(path).mode & 0o777;

test("boat-vm.start creates the VM with the decided boat new call and records the run before any VM-side step", async t => {
  const h = await harness(t);
  writeFileSync(join(h.boatRoot, "next-id"), "bx_create1");
  failBoat(h.boatRoot, [{ cmd: "ssh", status: 7, times: 100 }]);
  // Boat does not confirm the deletion of the rollback, so the record stays.
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  const response = await h.command("boat-vm.start", { target: SOURCE }, {}, { BOAT_VM_DELETE_WAIT_MS: "0" });
  assert.equal(response.ok, false);
  const calls = boatCalls(h.boatRoot);
  const created = calls.filter(call => call.args[0] === "new");
  assert.equal(created.length, 1);
  const name = created[0].args[created[0].args.indexOf("--name") + 1];
  assert.match(name, /^t3-boat-vm-[0-9a-f]{12}$/);
  assert.deepEqual(created[0].args, ["new", "--json", "--type", "small", "--ttl", "3600", "--no-snapshots", "--name", name, "--environment", "test-env"]);
  assert.ok(calls.length > 1 && calls.every(call => call.noUpdate), JSON.stringify(calls));
  assert.equal(calls[1].args[0], "ssh", "the first call after creation is the first VM-side step");
  const runs = join(h.bridge, "data", "boat-vm", "runs");
  const record = readJson(join(runs, "bx_create1.json"));
  assert.equal(record.vm, "bx_create1");
  assert.equal(record.name, name);
  assert.equal(record.instance, "boat-bx_create1");
  assert.equal(record.environment, "test-env");
  assert.equal(record.model, "model-a");
  assert.equal(record.driver, "fakedriver");
  assert.match(record.created, /^\d{4}-\d\d-\d\dT/);
  assert.equal(record.state, "ended");
  assert.equal(mode(join(runs, "bx_create1.json")), 0o600);
  for (const dir of [join(h.bridge, "data", "boat-vm"), runs, join(runs, "bx_create1")]) assert.equal(mode(dir), 0o700, dir);
});

test("boat-vm.start finds a VM by its name when boat new prints no ID, and fails when Boat has none", async t => {
  const h = await harness(t);
  writeFileSync(join(h.boatRoot, "next-id"), "bx_byname");
  writeFileSync(join(h.boatRoot, "new-noid"), "");
  failBoat(h.boatRoot, [{ cmd: "ssh", status: 7, times: 100 }]);
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  await h.command("boat-vm.start", { target: SOURCE }, {}, { BOAT_VM_DELETE_WAIT_MS: "0" });
  assert.ok(boatCalls(h.boatRoot).some(call => call.args[0] === "list" && call.args.includes("--json")));
  assert.equal(readJson(join(h.bridge, "data", "boat-vm", "runs", "bx_byname.json")).vm, "bx_byname");

  failBoat(h.boatRoot, [{ cmd: "new", status: 1 }]);
  const response = await h.command("boat-vm.start", { target: SOURCE }, {}, { BOAT_VM_LOOKUP_WAIT_MS: "0" });
  assert.equal(response.ok, false);
  assert.match(response.error.message, /t3-boat-vm-[0-9a-f]{12}/);
});

// Step 4: VM bootstrap -------------------------------------------------------------------------------------------------

function hostAgentFiles(home) {
  const skills = join(home, ".agentrc", "skills");
  for (const [path, text] of [["boat-vm/SKILL.md", "own skill"], ["other/SKILL.md", "other skill"], ["other/scripts/run.sh", "#!/bin/sh\necho hi\n"], ["top.md", "top"]]) {
    mkdirSync(join(skills, path, ".."), { recursive: true });
    writeFileSync(join(skills, path), text, { mode: path.endsWith(".sh") ? 0o755 : 0o644 });
  }
  // Each block as t3-bridge writes it: "\n\n<!-- BEGIN t3-bridge:<id> -->\n...\n<!-- END t3-bridge:<id> -->\n".
  const block = (id, text) => "\n\n<!-- BEGIN t3-bridge:" + id + " -->\n" + text + "\n<!-- END t3-bridge:" + id + " -->\n";
  const instructions = "my rules\n" + block("other", "other block") + block("boat-vm", "own block") + block("third", "third block");
  writeFileSync(join(home, ".agentrc", "INSTRUCTIONS.md"), instructions);
}

test("boat-vm.start copies every target skill folder and instruction file that exists, without boat-vm's own skill and block", async t => {
  const h = await harness(t);
  hostAgentFiles(h.home);
  // A second skill folder and instruction file, under the home folder and outside it.
  const outside = join(h.root, "outside");
  mkdirSync(join(outside, "skills", "extra"), { recursive: true });
  writeFileSync(join(outside, "skills", "extra", "SKILL.md"), "extra skill");
  mkdirSync(join(outside, "skills", "boat-vm"));
  writeFileSync(join(outside, "skills", "boat-vm", "SKILL.md"), "own skill");
  mkdirSync(join(h.home, ".second"));
  writeFileSync(join(h.home, ".second", "RULES.md"), "second rules\n\n\n<!-- BEGIN t3-bridge:boat-vm -->\nown block\n<!-- END t3-bridge:boat-vm -->\n");
  h.targets.skillFolders = [join(h.home, ".agentrc", "skills"), join(h.home, ".missing", "skills"), join(outside, "skills")];
  h.targets.instructionFiles = [join(h.home, ".agentrc", "INSTRUCTIONS.md"), join(h.home, ".missing", "RULES.md"), join(h.home, ".second", "RULES.md")];
  writeFileSync(join(h.boatRoot, "next-id"), "bx_boot1");
  failBoat(h.boatRoot, [{ cmd: "forward", status: 9, times: 1000 }]);
  // The fake VM maps this machine's home folder and the outside folder to its own copies of those absolute paths.
  await h.command("boat-vm.start", { target: SOURCE }, {}, { BOAT_VM_TUNNEL_WAIT_MS: "500", FAKE_BOAT_COORD: h.home + ":" + outside });
  const vmHome = join(h.boatRoot, "bx_boot1", "home");
  const skills = join(vmHome, ".agentrc", "skills");
  assert.equal(readFileSync(join(skills, "other", "SKILL.md"), "utf8"), "other skill");
  assert.equal(readFileSync(join(skills, "top.md"), "utf8"), "top");
  assert.equal(readFileSync(join(skills, "other", "scripts", "run.sh"), "utf8"), "#!/bin/sh\necho hi\n");
  assert.ok(statSync(join(skills, "other", "scripts", "run.sh")).mode & 0o100);
  assert.equal(existsSync(join(skills, "boat-vm")), false);
  assert.equal(readFileSync(join(vmHome, ".agentrc", "INSTRUCTIONS.md"), "utf8"),
    "my rules\n\n\n<!-- BEGIN t3-bridge:other -->\nother block\n<!-- END t3-bridge:other -->\n\n\n<!-- BEGIN t3-bridge:third -->\nthird block\n<!-- END t3-bridge:third -->\n");
  assert.equal(readFileSync(join(vmHome, ".second", "RULES.md"), "utf8"), "second rules\n");
  // Targets under the home folder land under the VM user's home, not at this machine's absolute path.
  assert.equal(existsSync(vmPath(h.boatRoot, "bx_boot1", join(h.home, ".agentrc"))), false);
  // A target outside the home folder lands at the same absolute path on the VM.
  const outsideSkills = vmPath(h.boatRoot, "bx_boot1", join(outside, "skills"));
  assert.equal(readFileSync(join(outsideSkills, "extra", "SKILL.md"), "utf8"), "extra skill");
  assert.equal(existsSync(join(outsideSkills, "boat-vm")), false);
  // Missing targets are skipped.
  assert.equal(existsSync(join(vmHome, ".missing")), false);
  // T3's request_secret delivery folder exists at the same path on the VM.
  assert.ok(statSync(vmPath(h.boatRoot, "bx_boot1", join(h.t3home, "userdata", "secrets", "files"))).isDirectory());
  assert.equal(boatCalls(h.boatRoot).some(call => call.args[0] === "ssh" && /login/.test(call.args[2])), false);
});

// Step 5: provider registration, readiness and rollback ------------------------------------------------------------

const runFile = (h, vm) => join(h.bridge, "data", "boat-vm", "runs", vm + ".json");
const instances = h => readJson(h.settingsPath).providerInstances;

test("boat-vm.start registers the run's provider instance atomically, waits for T3 to list it, and returns the target", async t => {
  const h = await harness(t);
  const original = readJson(h.settingsPath);
  let reads = 0, broken = 0, polling = true;
  const poll = (async () => {
    while (polling) {
      try { JSON.parse(readFileSync(h.settingsPath, "utf8")); reads++; } catch { broken++; }
      await new Promise(resolve => setImmediate(resolve));
    }
  })();
  const forms = [["bx_obj", { effort: "high", fast: true }], ["bx_arr", [{ id: "effort", value: "low" }]], ["bx_none", undefined]];
  try {
  for (const [vm, options] of forms) {
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    const target = { ...SOURCE, ...(options === undefined ? {} : { options }) };
    if (options === undefined) delete target.options;
    const response = await h.command("boat-vm.start", { target });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.deepEqual(response.output, { vm, target: { ...target, providerInstanceId: "boat-" + vm } });
    assert.deepEqual(instances(h)["boat-" + vm], {
      driver: "fakedriver", displayName: "Boat " + vm, enabled: true,
      environment: [{ name: "BOAT_VM_RUN", value: vm, sensitive: false }],
      config: { binaryPath: join(plugin, "bin", "boat-provider.mjs") },
    });
    assert.equal(readJson(runFile(h, vm)).state, "active");
    // The VM-side relay port lies below Linux's default ephemeral range (32768-60999), so no outgoing connection holds it.
    const { remotePort } = readJson(runFile(h, vm));
    assert.ok(Number.isInteger(remotePort) && remotePort >= 1024 && remotePort < 32768, String(remotePort));
    assert.ok(h.t3.rpcs.some(call => call.tag === "server.getConfig"));
  }
  } finally {
    polling = false;
    await poll;
  }
  assert.ok(reads > 10 && broken === 0, reads + " reads, " + broken + " unparsable");
  const after = readJson(h.settingsPath);
  for (const key of Object.keys(original)) if (key !== "providerInstances") assert.deepEqual(after[key], original[key], key);
  assert.deepEqual(after.providerInstances.src, original.providerInstances.src);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(original).sort());
  assert.deepEqual(readdirSync(join(h.settingsPath, "..")).filter(name => name.endsWith(".tmp")), []);
});

test("boat-vm.start waits for T3's finished check and fails and rolls back when T3 reports the instance logged out or in error", async t => {
  const h = await harness(t);
  // T3's rows before its first check of an instance: version null, status warning, auth unknown, possibly with models.
  const unchecked = { installed: false, version: null, status: "warning", auth: { status: "unknown" }, message: "Not checked yet." };
  const checking = { installed: true, version: null, status: "warning", auth: { status: "unknown" }, message: "Checking fakecli availability..." };
  const loggedOut = "Not logged in. Run the CLI's login command.";
  const cases = {
    ready: { script: [{ status: "ready", auth: { status: "authenticated" } }] },
    unknownAuth: { script: [{ status: "ready", auth: { status: "unknown" } }] },
    afterCheck: { script: [unchecked, checking, checking, checking, { status: "ready", auth: { status: "authenticated" } }], polls: 5 },
    warningAfterCheck: { script: [checking, { status: "warning", auth: { status: "authenticated" }, message: "An update is available." }], polls: 2 },
    loggedOut: { script: [{ status: "error", auth: { status: "unauthenticated" }, message: loggedOut }], error: /logged out|not logged in/i },
    loggedOutNoModels: { script: [{ status: "error", auth: { status: "unauthenticated" }, message: loggedOut, models: [] }], error: /logged out|not logged in/i },
    loggedOutEarly: { script: [{ ...unchecked, auth: { status: "unauthenticated" }, message: loggedOut }], error: /logged out|not logged in/i },
    error: { script: [checking, { status: "error", auth: { status: "unknown" }, message: "The CLI exited with status 2." }], error: /status error.*The CLI exited with status 2\./ },
    neverReady: {
      script: [checking], env: { BOAT_VM_READY_WAIT_MS: "1500" },
      error: /T3 did not list provider instance boat-bx_\w+ .*model-a.*status "warning".*auth "unknown".*"Checking fakecli availability\.\.\."/,
    },
    errorWithoutModel: {
      script: [{ status: "error", auth: { status: "unknown" }, message: "No models.", models: [] }], env: { BOAT_VM_READY_WAIT_MS: "1500" },
      error: /T3 did not list provider instance .*status "error".*auth "unknown".*"No models\."/,
    },
  };
  for (const [name, { script, polls, error, env = {} }] of Object.entries(cases)) {
    const vm = "bx_status" + name;
    h.t3.scripts.set("boat-" + vm, script);
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    const response = await h.command("boat-vm.start", { target: SOURCE }, {}, env);
    if (!error) {
      assert.equal(response.ok, true, name + ": " + JSON.stringify(response));
      assert.equal(instances(h)["boat-" + vm].enabled, true, name);
      if (polls) assert.ok(h.t3.polls.get("boat-" + vm) >= polls, name + ": returned after " + h.t3.polls.get("boat-" + vm) + " polls");
      continue;
    }
    assert.equal(response.ok, false, name);
    assert.match(response.error.message, error, name);
    if (script[0].message === loggedOut) {
      assert.ok(response.error.message.includes(loggedOut), name + ": " + response.error.message);
      // A logged-out instance fails at once, without waiting for the readiness deadline.
      assert.equal(h.t3.polls.get("boat-" + vm), 1, name);
    }
    assert.ok(existsSync(join(h.boatRoot, vm, "gone")), name + ": VM deleted");
    assert.equal(response.stderr, "", name + ": the rollback had no problem");
    await assertNothingKept(h, vm, name);
  }
  assert.equal(boatCalls(h.boatRoot).some(call => call.args[0] === "ssh" && /login/.test(call.args[2])), false, "no login command runs on a VM");
});

test("a failure at each step of boat-vm.start deletes the VM, its instance, its record and its run folder", { skip: process.getuid() === 0 }, async t => {
  const h = await harness(t);
  const userdata = join(h.settingsPath, "..");
  const steps = {
    new: { prepare: () => writeFileSync(join(h.boatRoot, "new-status"), "1"), undo: () => rmSync(join(h.boatRoot, "new-status")), error: /boat new failed/ },
    copy: { prepare: () => failBoat(h.boatRoot, [{ cmd: "ssh", contains: "boat-vm-setup", status: 5 }]), error: /Copying the skills.*exit status 5/ },
    relay: { prepare: vm => mkdirSync(join(h.bridge, "data", "boat-vm", "runs", vm, "relay.sock", "blocker"), { recursive: true }), error: /relay of boat-vm run bx_failrelay exited before it answered/ },
    tunnel: { prepare: () => writeFileSync(join(h.boatRoot, "forward-fail"), ""), undo: () => rmSync(join(h.boatRoot, "forward-fail")), env: { BOAT_VM_TUNNEL_WAIT_MS: "1500" }, error: /cannot reach the run's relay/ },
    registration: { prepare: () => chmodSync(userdata, 0o500), undo: () => chmodSync(userdata, 0o700), error: /EACCES|permission/i },
    readiness: { prepare: vm => h.t3.hidden.add("boat-" + vm), env: { BOAT_VM_READY_WAIT_MS: "1500" }, error: /T3 did not list provider instance boat-bx_\w+ .*model-a/ },
  };
  for (const [step, { prepare, undo, env = {}, error }] of Object.entries(steps)) {
    const vm = "bx_fail" + step;
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    prepare(vm);
    const response = await h.command("boat-vm.start", { target: SOURCE }, {}, env);
    undo?.();
    assert.equal(response.ok, false, step);
    assert.match(response.error.message, error, step);
    assert.ok(existsSync(join(h.boatRoot, vm, "gone")), step + ": VM deleted");
    assert.equal(response.stderr, "", step + ": the rollback had no problem");
    await assertNothingKept(h, vm, step);
  }
});

// Step 6: wrapper boat-provider.mjs --------------------------------------------------------------------------------

/** A started run `vm`. */
async function startRun(h, vm) {
  writeFileSync(join(h.boatRoot, "next-id"), vm);
  const response = await h.command("boat-vm.start", { target: SOURCE });
  assert.equal(response.ok, true, JSON.stringify(response));
  return readJson(runFile(h, vm));
}

/** Runs the provider wrapper as T3 does, for run `vm`; writes `lines` to its input, then ends it unless `open`. */
function wrapper(h, vm, args, { cwd = h.home, env = {}, lines = [], open = false } = {}) {
  const child = spawn(process.execPath, [join(plugin, "bin", "boat-provider.mjs"), ...args], {
    cwd, env: { ...h.env, BOAT_VM_RUN: vm, ...env }, stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", data => { stdout += data; });
  child.stderr.on("data", data => { stderr += data; });
  child.stdin.on("error", () => {});
  for (const line of lines) child.stdin.write(line + "\n");
  if (!open) child.stdin.end();
  const done = new Promise(resolvePromise => child.on("close", (code, signal) => resolvePromise({ code, signal, stdout, stderr })));
  return { child, done };
}

const cliLog = (h, vm) => existsSync(join(h.boatRoot, vm, "home", "cli.log"))
  ? readFileSync(join(h.boatRoot, vm, "home", "cli.log"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

/** Everything the fake Boat received: the arguments of every call and every ssh input, as one text. */
function everythingSent(h) {
  const inputs = existsSync(join(h.boatRoot, "ssh-input")) ? readdirSync(join(h.boatRoot, "ssh-input")).map(name => readFileSync(join(h.boatRoot, "ssh-input", name), "utf8")) : [];
  return readFileSync(join(h.boatRoot, "calls"), "utf8") + inputs.join("\n");
}

test("the wrapper runs the CLI on the VM with the same arguments, folder and passed variables, and relays its output and status", async t => {
  const h = await harness(t);
  await startRun(h, "bx_wrap1");
  const version = await wrapper(h, "bx_wrap1", ["--version"]).done;
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout, "fakecli 9.9.9\n");
  const folder = join(h.home, "projects", "app");
  mkdirSync(folder, { recursive: true });
  const run = await wrapper(h, "bx_wrap1", ["--stderr", "--exit", "3", "a b", "it's"], {
    cwd: folder, env: { T3CODE_THREAD_ID: "thread-1", PASS_ME: "passed value", NOT_PASSED: "kept here" },
  }).done;
  assert.equal(run.code, 3);
  assert.match(run.stderr, /cli-stderr/);
  const [entry] = cliLog(h, "bx_wrap1");
  assert.deepEqual(entry.args, ["--stderr", "--exit", "3", "a b", "it's"]);
  assert.equal(entry.cwd, vmPath(h.boatRoot, "bx_wrap1", folder));
  assert.deepEqual(entry.passed, { T3CODE_THREAD_ID: "thread-1", PASS_ME: "passed value", OTHER: null });
  assert.equal(entry.env.includes("NOT_PASSED"), false);
  assert.equal(entry.env.includes("BOAT_VM_RUN"), false);
});

test("the plugin config passEnv names the variables the wrapper passes to the VM, besides T3CODE_THREAD_ID", async t => {
  const h = await harness(t);
  const env = { T3CODE_THREAD_ID: "thread-2", PASS_ME: "one", OTHER: "two" };
  const passed = async (vm, overrides) => {
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    const response = await h.command("boat-vm.start", { target: SOURCE }, overrides);
    assert.equal(response.ok, true, JSON.stringify(response));
    const run = await wrapper(h, vm, ["--exit", "0"], { env }).done;
    assert.equal(run.code, 0, run.stderr);
    return cliLog(h, vm)[0].passed;
  };
  assert.deepEqual(await passed("bx_env1", { passEnv: "PASS_ME, OTHER" }), { T3CODE_THREAD_ID: "thread-2", PASS_ME: "one", OTHER: "two" });
  assert.deepEqual(await passed("bx_env2", { passEnv: " OTHER\tPASS_ME,," }), { T3CODE_THREAD_ID: "thread-2", PASS_ME: "one", OTHER: "two" });
  // The default passes nothing else.
  assert.deepEqual(await passed("bx_env3", { passEnv: undefined }), { T3CODE_THREAD_ID: "thread-2", PASS_ME: null, OTHER: null });
  assert.deepEqual(await passed("bx_env4", { passEnv: "" }), { T3CODE_THREAD_ID: "thread-2", PASS_ME: null, OTHER: null });
  // A name that is set nowhere is not passed.
  assert.deepEqual(await passed("bx_env5", { passEnv: "PASS_ME UNSET_NAME" }), { T3CODE_THREAD_ID: "thread-2", PASS_ME: "one", OTHER: null });
  assert.equal(cliLog(h, "bx_env5")[0].env.includes("UNSET_NAME"), false);
});

test("the wrapper hands the VM the relay URL and an opaque credential, never T3's MCP token, and fails closed on a leftover token", async t => {
  const h = await harness(t);
  const record = await startRun(h, "bx_wrap2");
  const token = h.t3.issue("thread-1");
  writeFileSync(join(h.boatRoot, "probe"), token);
  const t3Url = "http://127.0.0.1:" + h.t3.port + "/mcp";
  const frame = { jsonrpc: "2.0", id: 1, method: "session/start", params: { mcpServers: [{ name: "t3", url: t3Url, headers: { Authorization: "Bearer " + token } }], other: "kept" } };
  const run = await wrapper(h, "bx_wrap2", ["--serve"], { env: { T3CODE_THREAD_ID: "thread-1", PASS_ME: token.slice(0, 8) }, lines: [JSON.stringify(frame), '{"plain":"frame"}'] }).done;
  assert.equal(run.code, 0, run.stderr);
  const lines = cliLog(h, "bx_wrap2").filter(entry => entry.line).map(entry => JSON.parse(entry.line));
  assert.equal(lines.length, 2);
  const server = lines[0].params.mcpServers[0];
  assert.equal(server.url, "http://127.0.0.1:" + record.remotePort + "/mcp");
  assert.match(server.headers.Authorization, /^Bearer t3b_[A-Za-z0-9_-]{43}$/);
  assert.equal(lines[0].params.other, "kept");
  assert.deepEqual(lines[1], { plain: "frame" });
  assert.equal(everythingSent(h).includes(token), false, "T3's token reached the fake Boat");
  const probed = boatCalls(h.boatRoot).filter(call => call.args[0] === "ssh" && "probeInEnv" in call);
  assert.ok(probed.length > 0 && probed.every(call => call.probeInEnv === false), "T3's token was in the environment of boat ssh");
  assert.equal(readdirSync(join(h.boatRoot, "bx_wrap2"), { recursive: true }).some(name => {
    const path = join(h.boatRoot, "bx_wrap2", name);
    return statSync(path).isFile() && readFileSync(path, "utf8").includes(token);
  }), false);

  // The token in a place the rewriting does not recognise: that frame and everything after it stay here.
  const leaked = await wrapper(h, "bx_wrap2", ["--serve"], { lines: [JSON.stringify(frame), JSON.stringify({ note: "copy " + token }), '{"after":1}'] }).done;
  assert.notEqual(leaked.code, 0);
  assert.match(leaked.stderr, /T3 credential.*not passed to the VM/);
  const after = cliLog(h, "bx_wrap2").filter(entry => entry.line).map(entry => JSON.parse(entry.line));
  assert.equal(after.length, 3, "only the first frame of the second run reached the VM");
  assert.equal(everythingSent(h).includes(token), false);
  const escaped = await wrapper(h, "bx_wrap2", ["--serve"], { lines: [JSON.stringify(frame), '{"note":"' + [...token].map(c => "\\u00" + c.charCodeAt(0).toString(16)).join("") + '"}'] }).done;
  assert.notEqual(escaped.code, 0);
  assert.equal(everythingSent(h).includes(token), false);
});

/** Runs a live provider of run `vm` with `frame`; resolves once its first line reached the VM, with that line decoded. */
async function liveFrame(t, h, vm, frame) {
  const before = cliLog(h, vm).filter(entry => entry.line).length;
  const { child, done } = wrapper(h, vm, ["--serve"], { lines: [JSON.stringify(frame)], open: true });
  h.closers.push(() => { child.stdin.end(); return done; });
  for (let i = 0; i < 100; i++) {
    const line = cliLog(h, vm).filter(entry => entry.line)[before];
    if (line) return { sent: JSON.parse(line.line), child, done };
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  throw new Error("the provider did not start");
}

test("the wrapper rewrites list-form MCP headers and env entries of T3's endpoint to the relay URL and an opaque credential the relay accepts", async t => {
  const h = await harness(t);
  const record = await startRun(h, "bx_wrap4");
  const t3Url = "http://127.0.0.1:" + h.t3.port + "/mcp";
  const relayUrl = "http://127.0.0.1:" + record.remotePort + "/mcp";
  const own = { type: "http", name: "own", url: "https://mcp.example.test/mcp", headers: [{ name: "Authorization", value: "Bearer users-own-token" }] };
  const shapes = {
    "list-form headers": token => ({
      frame: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/work", mcpServers: [{ type: "http", name: "t3-code", url: t3Url, headers: [{ name: "Authorization", value: "Bearer " + token }, { name: "X-Other", value: "kept" }] }, own] } },
      check: sent => {
        const [server, other] = sent.params.mcpServers;
        assert.equal(server.url, relayUrl);
        assert.deepEqual(server.headers[1], { name: "X-Other", value: "kept" });
        assert.deepEqual(other, own, "another MCP server's own header was changed");
        return server.headers[0].value;
      },
    }),
    "list-form env": token => ({
      frame: { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/work", mcpServers: [{ name: "t3-code", command: "/opt/t3/t3", args: ["acp-mcp-bridge"], env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }, { name: "T3_ACP_MCP_ENDPOINT", value: t3Url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer " + token }] }] } },
      check: sent => {
        const { env } = sent.params.mcpServers[0];
        assert.deepEqual(env.slice(0, 2), [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }, { name: "T3_ACP_MCP_ENDPOINT", value: relayUrl }]);
        assert.equal(env[2].name, "T3_ACP_MCP_AUTHORIZATION");
        return env[2].value;
      },
    }),
  };
  for (const [shape, make] of Object.entries(shapes)) {
    const token = h.t3.issue("thread-" + shape);
    const { frame, check } = make(token);
    const { sent, child, done } = await liveFrame(t, h, "bx_wrap4", frame);
    const header = check(sent);
    assert.match(header, /^Bearer t3b_[A-Za-z0-9_-]{43}$/, shape);
    const before = h.t3.received.length;
    const answer = await mcp(record, header.slice(7), { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.ok(answer.status < 300, shape + ": the relay refused the opaque credential (" + answer.status + ")");
    assert.equal(h.t3.received.length, before + 1, shape + ": the ping did not reach T3");
    assert.equal(h.t3.received.at(-1).bearer, token, shape);
    child.stdin.end();
    const run = await done;
    assert.equal(run.code, 0, shape + ": " + run.stderr);
    assert.equal(everythingSent(h).includes(token), false, shape + ": T3's token reached the fake Boat");
  }
});

test("the wrapper fails closed on a bearer value next to T3's endpoint in a shape it does not rewrite", async t => {
  const h = await harness(t);
  await startRun(h, "bx_wrap5");
  const t3Url = "http://127.0.0.1:" + h.t3.port + "/mcp";
  const shapes = {
    "a differently named list": token => ({ name: "t3-code", url: t3Url, auth: [{ key: "Authorization", val: "Bearer " + token }] }),
    "a nested object": token => ({ name: "t3-code", url: t3Url, transport: { credentials: { token: "Bearer " + token } } }),
    "a differently named env list": token => ({ name: "t3-code", command: "/opt/t3/t3", environment: [{ name: "T3_ACP_MCP_ENDPOINT", value: t3Url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer " + token }] }),
  };
  for (const [shape, server] of Object.entries(shapes)) {
    const token = h.t3.issue("thread-" + shape);
    const sentBefore = cliLog(h, "bx_wrap5").filter(entry => entry.line).length;
    const frame = { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/work", mcpServers: [server(token)] } };
    const run = await wrapper(h, "bx_wrap5", ["--serve"], { lines: [JSON.stringify(frame), '{"after":1}'] }).done;
    assert.notEqual(run.code, 0, shape + ": the wrapper did not fail");
    assert.match(run.stderr, /T3 credential.*not passed to the VM/, shape);
    assert.equal(cliLog(h, "bx_wrap5").filter(entry => entry.line).length, sentBefore, shape + ": a frame reached the VM");
    assert.equal(everythingSent(h).includes(token), false, shape + ": T3's token reached the fake Boat");
  }
});

test("the wrapper refuses an unknown or ended run before anything reaches a VM", async t => {
  const h = await harness(t);
  await startRun(h, "bx_wrap3");
  const before = boatCalls(h.boatRoot).length;
  const unknown = await wrapper(h, "bx_nosuch", ["--version"]).done;
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /bx_nosuch/);
  const missing = await wrapper(h, "", ["--version"]).done;
  assert.notEqual(missing.code, 0);
  const record = readJson(runFile(h, "bx_wrap3"));
  writeJson(runFile(h, "bx_wrap3"), { ...record, state: "ended" });
  const ended = await wrapper(h, "bx_wrap3", ["--version"]).done;
  assert.notEqual(ended.code, 0);
  assert.match(ended.stderr, /has ended/);
  assert.equal(boatCalls(h.boatRoot).length, before);
});

// Step 7: relay ----------------------------------------------------------------------------------------------------

/** A live provider process of run `vm` with T3 session `thread`: returns the opaque credential the VM received. */
async function liveProvider(t, h, vm, thread) {
  const token = h.t3.issue(thread);
  const frame = { id: 1, method: "start", params: { mcp: { url: "http://127.0.0.1:" + h.t3.port + "/mcp", headers: { authorization: "Bearer " + token } } } };
  const { child, done } = wrapper(h, vm, ["--serve"], { lines: [JSON.stringify(frame)], open: true });
  h.closers.push(() => { child.stdin.end(); return done; });
  for (let i = 0; i < 100; i++) {
    const line = cliLog(h, vm).find(entry => entry.line);
    if (line) return { token, credential: JSON.parse(line.line).params.mcp.headers.authorization.slice(7), child, done };
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  throw new Error("the provider did not start");
}

/** POSTs `message` to the relay as the VM reaches it. */
async function mcp(record, credential, message, headers = {}) {
  const response = await fetch("http://127.0.0.1:" + record.remotePort + "/mcp", {
    method: "POST", body: JSON.stringify(message),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(credential ? { authorization: "Bearer " + credential } : {}), ...headers },
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

test("the relay passes only the allowed MCP methods and tools to T3, with T3's token added here", async t => {
  const h = await harness(t);
  const record = await startRun(h, "bx_relay1");
  const { token, credential } = await liveProvider(t, h, "bx_relay1", "thread-1");
  const call = (name, args, id = 9) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const allowed = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    call("send_to_user", { message: "hello" }, 3),
    call("request_secret", { label: "Key", reason: "deploy", delivery: "secretRef", clientRequestId: "c0" }, 4),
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
  const listed = await mcp(record, credential, { jsonrpc: "2.0", id: 5, method: "tools/list" });
  assert.deepEqual(listed.body.result.tools.map(tool => tool.name).sort(), ["request_secret", "send_to_user"]);

  const refused = [
    { jsonrpc: "2.0", id: 6, method: "resources/list" },
    call("t3_thread_list", {}),
    call("delegate_task", { task: "x" }),
    call("send_to_user", { message: "hi", threadId: "other" }),
    call("request_secret", { label: "Key", fields: [{ name: "a" }] }),
    [{ jsonrpc: "2.0", id: 7, method: "ping" }, call("t3_thread_send", {})],
  ];
  const before = h.t3.received.length;
  for (const message of refused) {
    const answer = await mcp(record, credential, message);
    assert.equal(answer.status, 200, JSON.stringify(message));
    const replies = [answer.body].flat();
    assert.ok(replies.every(reply => reply.error || reply.result?.isError), JSON.stringify(answer.body));
  }
  for (const [credentialUsed, headers] of [[null, {}], ["t3b_" + "x".repeat(43), {}], [token, {}], [credential, { authorization: "Bearer " + credential + ", Bearer x" }]]) {
    assert.equal((await mcp(record, credentialUsed, { jsonrpc: "2.0", id: 8, method: "ping" }, headers)).status, 403);
  }
  const other = await fetch("http://127.0.0.1:" + record.remotePort + "/api/auth/websocket-ticket/rpc", { method: "POST", headers: { authorization: "Bearer " + credential } });
  assert.equal(other.status, 404);
  assert.equal(h.t3.received.length, before, "a refused request reached T3");
});

test("the relay delivers a request_secret file to the same path on the VM before it answers", async t => {
  const h = await harness(t);
  const record = await startRun(h, "bx_relay2");
  const { credential } = await liveProvider(t, h, "bx_relay2", "thread-2");
  const answer = await mcp(record, credential, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_secret", arguments: { label: "Key", delivery: "file", clientRequestId: "c1" } } });
  const file = answer.body.result.structuredContent.file;
  assert.equal(file.startsWith(join(h.t3home, "userdata", "secrets", "files") + "/"), true);
  assert.equal(readFileSync(vmPath(h.boatRoot, "bx_relay2", file), "utf8"), "value-for-thread-2");
  assert.equal(mode(vmPath(h.boatRoot, "bx_relay2", file)), 0o600);
});

test("the relay runs detached, survives the start command, and renews the VM only while a bound thread is running", async t => {
  const h = await harness(t);
  const record = await startRun(h, "bx_renew");
  const relay = readJson(join(h.bridge, "data", "boat-vm", "runs", "bx_renew", "relay.pid"));
  const stat = readFileSync("/proc/" + relay.pid + "/stat", "utf8");
  const [, , , session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  assert.equal(Number(session), relay.pid, "the relay leads its own session");
  const renew = (now) => new Promise((resolvePromise, reject) => {
    const script = "import { checkRenewal } from " + JSON.stringify(join(plugin, "lib", "renewal.mjs")) + ";\n" +
      "console.log(JSON.stringify(await checkRenewal(" + JSON.stringify("bx_renew") + ", { now: " + now + " })));";
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: h.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { err += data; });
    child.on("close", code => code === 0 ? resolvePromise(JSON.parse(out)) : reject(new Error(err)));
  });
  const extends_ = () => existsSync(join(h.boatRoot, "extends")) ? readFileSync(join(h.boatRoot, "extends"), "utf8").trim().split("\n").length : 0;
  const created = Date.parse(record.created) / 1000;
  const soon = record.archiveAfter - 600; // 10 minutes left: due for renewal.
  assert.equal((await renew(created + 60)).renewed, false, "not due: far from expiry");
  assert.equal((await renew(soon)).renewed, false, "no thread bound");
  h.t3.bind("boat-bx_renew", "session-1", ["thread-a", "thread-b"]);
  writeJson(join(h.t3Root, "threads.json"), { "thread-a": "idle", "thread-b": "ready" });
  assert.equal((await renew(soon)).renewed, false, "bound threads not running");
  assert.equal(extends_(), 0);
  writeJson(join(h.t3Root, "threads.json"), { "thread-a": "idle", "thread-b": "running" });
  const renewed = await renew(soon);
  assert.equal(renewed.renewed, true);
  assert.deepEqual(JSON.parse(readFileSync(join(h.boatRoot, "extends"), "utf8").trim()), ["extend", "bx_renew", "--ttl", "3600", "--json"]);
  assert.ok(readJson(runFile(h, "bx_renew")).archiveAfter > record.archiveAfter);
  assert.equal((await renew(created + 13 * 3600)).renewed, false, "past the maximum lifetime");
  assert.ok(sameIdentity(relay), "the relay still runs after the start command ended");
});

function sameIdentity(process_) {
  try {
    const stat = readFileSync("/proc/" + process_.pid + "/stat", "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) === process_.start;
  } catch { return false; }
}

// Calls from the VM -----------------------------------------------------------------------------------------------

const shellQuote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";

/** A host plugin whose commands record what they saw in $T3_BRIDGE_HOME/probe-seen and answer as their input asks. */
const PROBE = String.raw`#!/usr/bin/env node
import { appendFileSync, closeSync, openSync, readFileSync, readlinkSync } from "node:fs";
const request = JSON.parse(readFileSync(0, "utf8"));
const input = request.input ?? {};
let devTty = true;
try { closeSync(openSync("/dev/tty", "r")); } catch { devTty = false; }
const env = process.env;
appendFileSync(env.T3_BRIDGE_HOME + "/probe-seen", JSON.stringify({
  name: request.name, input, pwd: env.PWD ?? null, callerCwd: readlinkSync("/proc/" + process.ppid + "/cwd"),
  thread: env.T3CODE_THREAD_ID ?? null, callerDir: env.BOAT_VM_CALLER_DIR ?? null, callerVm: env.BOAT_VM_CALLER_VM ?? null,
  home: env.T3_BRIDGE_HOME ?? null, vmOnly: env.VM_ONLY ?? null, callUrl: env.T3_BRIDGE_CALL_URL ?? null,
  callToken: env.T3_BRIDGE_CALL_TOKEN ?? null, stdinTty: process.stdin.isTTY === true, devTty,
}) + "\n");
if (input.stderr) process.stderr.write(input.stderr);
if (input.sleep) await new Promise(resolve => setTimeout(resolve, input.sleep));
if (input.exit) process.exit(input.exit);
if (input.fail) process.stdout.write(JSON.stringify({ ok: false, error: { message: input.fail } }));
else process.stdout.write(JSON.stringify({ ok: true, ...(input.output === undefined ? {} : { output: input.output }) }));
`;

/** Runs `command`; resolves with its exit code, its stdout as bytes and its stderr as text. */
function collect(command, args, options) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const out = [], err = [];
    child.stdout.on("data", data => out.push(data));
    child.stderr.on("data", data => err.push(data));
    child.on("error", reject);
    child.on("close", code => resolvePromise({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

/** This machine's bridge with the probe plugin and boat-vm enabled, and a started run `vm`; `startEnv` goes to `start` and so to its relay. */
async function callSetup(h, vm, startEnv = {}) {
  const probe = join(h.root, "probe");
  mkdirSync(join(probe, "bin"), { recursive: true });
  writeFileSync(join(probe, "bin", "probe.mjs"), PROBE, { mode: 0o755 });
  writeJson(join(probe, "plugin.json"), {
    apiVersion: 1, id: "probe", version: "1.0.0", description: "probe",
    commands: { "probe.run": { run: "bin/probe.mjs", description: "probe" }, "probe.slow": { run: "bin/probe.mjs", description: "slow", timeoutMs: 1000 } },
  });
  writeJson(join(h.bridge, "targets.json"), { skillFolders: ["~/.agentrc/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md"], providerCommands: { fakedriver: "fakecli" } });
  for (const args of [["install"], ["enable", probe], ["enable", "boat-vm"]]) {
    const result = await bridgeCli(h, args);
    assert.equal(result.code, 0, result.stderr);
  }
  writeFileSync(join(h.boatRoot, "next-id"), vm);
  const response = await h.command("boat-vm.start", { target: SOURCE }, {}, startEnv);
  assert.equal(response.ok, true, JSON.stringify(response));
  return readJson(runFile(h, vm));
}

const seen = h => existsSync(join(h.bridge, "probe-seen"))
  ? readFileSync(join(h.bridge, "probe-seen"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const relayLog = (h, vm) => readFileSync(join(h.bridge, "data", "boat-vm", "runs", vm, "relay.log"), "utf8");

/** A live provider process of run `vm` in folder `cwd`: resolves with the call endpoint and credential its CLI got on the VM. */
async function liveCaller(t, h, vm, { cwd = h.home, thread } = {}) {
  const before = cliLog(h, vm).filter(entry => entry.call).length;
  const { child, done } = wrapper(h, vm, ["--serve"], { cwd, env: thread === undefined ? {} : { T3CODE_THREAD_ID: thread }, open: true });
  h.closers.push(() => { child.stdin.end(); return done; });
  for (let i = 0; i < 100; i++) {
    const entry = cliLog(h, vm).filter(entry => entry.call)[before];
    if (entry) return { ...entry.call, child, done };
    await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  }
  throw new Error("the provider did not start");
}

/**
 * Runs `t3-bridge <args>` on the fake VM of `vm` from the VM's copy of folder `cwd`, with only `env` added to the VM's
 * environment; `shell` runs the script with that shell instead of its #! line.
 */
function vmBridge(h, vm, args, { cwd = h.home, env = {}, shell } = {}) {
  const assignments = Object.entries(env).map(([name, value]) => " " + name + "=" + shellQuote(value)).join("");
  const command = "mkdir -p " + shellQuote(cwd) + " && cd " + shellQuote(cwd) + " && env" + assignments + (shell ? " " + shell : "") +
    ' "$HOME/.local/bin/t3-bridge"' + args.map(arg => " " + shellQuote(arg)).join("");
  return collect("boat", ["ssh", vm, command], { env: h.env });
}
const callEnv = caller => ({ T3_BRIDGE_CALL_URL: caller.url, T3_BRIDGE_CALL_TOKEN: caller.token });
/** The same `t3-bridge` command run on this machine, from folder `cwd`. */
const hostBridge = (h, args, cwd) => collect(process.execPath, [resolve("dist/cli.js"), ...args], { env: h.env, cwd });

/** One call in the relay's wire format, as the VM script sends it; returns the HTTP status and the decoded answer. */
async function rawCall(record, token, { name = "probe.run", pwd = "/vm/dir", input = "{}" } = {}) {
  const body = Buffer.concat([Buffer.from(Buffer.from(name).toString("base64") + "\n" + Buffer.from(pwd).toString("base64") + "\n"), Buffer.from(input)]);
  const response = await fetch("http://127.0.0.1:" + record.remotePort + "/call", {
    method: "POST", body, headers: token ? { authorization: "Bearer " + token } : {},
  });
  const data = Buffer.from(await response.arrayBuffer());
  const at = data.indexOf(10);
  const [magic, code, length] = data.subarray(0, at).toString("utf8").split(" ");
  assert.equal(magic, "t3-bridge-call/1");
  return {
    status: response.status, code: Number(code), stdout: data.subarray(at + 1, at + 1 + Number(length)).toString("utf8"),
    stderr: data.subarray(at + 1 + Number(length)).toString("utf8"),
  };
}

test("the wrapper gives the CLI on the VM the relay's call endpoint and a call credential of its own", async t => {
  const h = await harness(t);
  writeFileSync(join(h.boatRoot, "next-id"), "bx_cred1");
  // A host variable of the same name, even one passEnv names, does not replace them.
  const response = await h.command("boat-vm.start", { target: SOURCE }, { passEnv: "PASS_ME T3_BRIDGE_CALL_TOKEN T3_BRIDGE_CALL_URL" });
  assert.equal(response.ok, true, JSON.stringify(response));
  const record = readJson(runFile(h, "bx_cred1"));
  assert.equal(record.bridgeCli, resolve("dist/cli.js"), "start records the bridge's CLI for the relay");
  for (let i = 0; i < 2; i++) {
    const run = await wrapper(h, "bx_cred1", ["--exit", "0"], { env: { T3_BRIDGE_CALL_TOKEN: "host-value", T3_BRIDGE_CALL_URL: "host-url" } }).done;
    assert.equal(run.code, 0, run.stderr);
  }
  const calls = cliLog(h, "bx_cred1").map(entry => entry.call);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "http://127.0.0.1:" + record.remotePort + "/call");
    assert.match(call.token, /^t3c_[A-Za-z0-9_-]{43}$/);
  }
  assert.notEqual(calls[0].token, calls[1].token, "each provider process has its own call credential");
});

test("a call from the VM runs the plugin command on the host in the provider's folder, with its thread, and returns its answer unchanged", async t => {
  const h = await harness(t);
  // The relay's own environment holds another thread and folder: the starter's.
  const record = await callSetup(h, "bx_call1", { T3CODE_THREAD_ID: "lead-thread", PWD: "/" });
  const folder = join(h.home, "projects", "app");
  mkdirSync(folder, { recursive: true });
  const caller = await liveCaller(t, h, "bx_call1", { cwd: folder, thread: "thread-7" });
  const vmDir = join(h.home, "work", "clone");
  const input = { output: "héllo\nwörld\n", stderr: "probe-stderr ü\n" };
  const fromVm = await vmBridge(h, "bx_call1", ["call", "probe.run", JSON.stringify(input)], { cwd: vmDir, env: { ...callEnv(caller), VM_ONLY: "from-vm" } });
  const onHost = await hostBridge(h, ["call", "probe.run", JSON.stringify(input)], folder);
  assert.equal(fromVm.code, 0, fromVm.stderr);
  assert.equal(onHost.code, 0, onHost.stderr);
  assert.deepEqual(fromVm.stdout, onHost.stdout);
  assert.equal(fromVm.stdout.toString("utf8"), "héllo\nwörld\n\n");
  assert.equal(fromVm.stderr, onHost.stderr);
  assert.equal(fromVm.stderr, "probe-stderr ü\n");
  const command = seen(h)[0];
  assert.deepEqual(command.input, input);
  assert.equal(command.callerCwd, folder, "the host's t3-bridge call ran in the provider's folder");
  assert.equal(command.pwd, folder);
  assert.equal(command.thread, "thread-7");
  assert.equal(command.callerDir, vmPath(h.boatRoot, "bx_call1", vmDir), "BOAT_VM_CALLER_DIR is the folder of the call on the VM");
  assert.equal(command.callerVm, "bx_call1");
  assert.equal(command.home, h.bridge);
  assert.deepEqual([command.vmOnly, command.callUrl, command.callToken], [null, null, null], "nothing of the VM's environment reaches the command");
  assert.deepEqual([command.stdinTty, command.devTty], [false, false], "the command runs without a terminal");

  // Failures, an omitted input and a command without output, each as on the host.
  for (const args of [["call", "probe.run", '{"fail":"probe says no"}'], ["call", "probe.run", '{"exit":3}'], ["call", "probe.run"], ["call", "probe.absent"]]) {
    const vm = await vmBridge(h, "bx_call1", args, { cwd: vmDir, env: callEnv(caller) });
    const host = await hostBridge(h, args, folder);
    assert.deepEqual([vm.code, vm.stdout, vm.stderr], [host.code, host.stdout, host.stderr], args.join(" "));
  }
  assert.match((await hostBridge(h, ["call", "probe.run", '{"exit":3}'], folder)).stderr, /^t3-bridge: probe probe\.run .*exited with 3\n$/);
  assert.deepEqual(seen(h).find(entry => entry.input && !Object.keys(entry.input).length && entry.callerVm === "bx_call1").input, {});

  // A provider process that T3 gave no thread: the command gets none, not the relay's.
  const unthreaded = await liveCaller(t, h, "bx_call1", { cwd: folder });
  assert.equal((await vmBridge(h, "bx_call1", ["call", "probe.run"], { env: callEnv(unthreaded) })).code, 0);
  assert.equal(seen(h).at(-1).thread, null);

  // From the agent's own shell on the VM, with the environment the wrapper gives it.
  const agent = await wrapper(h, "bx_call1", ["--run", "t3-bridge call probe.run '{\"output\":\"via-agent\"}'"], { cwd: folder, env: { T3CODE_THREAD_ID: "thread-8" } }).done;
  assert.equal(agent.code, 0, agent.stderr);
  assert.equal(agent.stdout, "via-agent\n");
  assert.deepEqual([seen(h).at(-1).thread, seen(h).at(-1).pwd], ["thread-8", folder]);

  // One log line per call: name, thread, exit code and duration; never its input or output.
  const log = relayLog(h, "bx_call1");
  assert.match(log, /call probe\.run thread thread-7 exit 0 \d+ ms\n/);
  assert.match(log, /call probe\.run thread thread-7 exit 1 \d+ ms\n/);
  assert.match(log, /call probe\.run thread - exit 0 \d+ ms\n/);
  assert.match(log, /call probe\.run thread thread-8 exit 0 \d+ ms\n/);
  for (const text of ["héllo", "probe-stderr", "probe says no", "via-agent", "output", "fail"]) assert.equal(log.includes(text), false, text);
  assert.equal(log.includes(caller.token), false);
});

test("the relay refuses a call without a live call credential, boat-vm's own commands, and input that is not JSON or over 128 KiB", async t => {
  const h = await harness(t);
  const record = await callSetup(h, "bx_call2");
  const caller = await liveCaller(t, h, "bx_call2", { thread: "thread-1" });
  const { credential: mcpCredential } = await liveProvider(t, h, "bx_call2", "thread-mcp");
  const ended = await wrapper(h, "bx_call2", ["--exit", "0"]).done;
  assert.equal(ended.code, 0, ended.stderr);
  const endedToken = cliLog(h, "bx_call2").filter(entry => entry.call).at(-1).call.token;
  // A provider process killed outright never withdraws its credential: the relay sees that it no longer runs.
  const killed = await liveCaller(t, h, "bx_call2", { thread: "thread-killed" });
  killed.child.kill("SIGKILL");
  await killed.done;
  const before = seen(h).length;
  const refused = async (env, args, expected) => {
    const result = await vmBridge(h, "bx_call2", args, { env });
    assert.equal(result.code, 1, args.join(" ") + ": " + result.stderr);
    assert.equal(result.stdout.length, 0);
    if (typeof expected === "string") assert.equal(result.stderr, expected);
    else assert.match(result.stderr, expected);
  };
  for (const token of ["t3c_" + "x".repeat(43), endedToken, killed.token, mcpCredential, "not-a-credential"]) {
    await refused({ ...callEnv(caller), T3_BRIDGE_CALL_TOKEN: token }, ["call", "probe.run"], /^t3-bridge: the call was refused: .*credential.*\n$/);
  }
  const bare = await rawCall(record, null);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /^t3-bridge: the call was refused: .*credential/);
  assert.equal((await mcp(record, caller.token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 403, "a call credential is no MCP credential");
  for (const name of Object.keys(readJson(join(plugin, "plugin.json")).commands)) {
    await refused(callEnv(caller), ["call", name, name === "boat-vm.stop" ? '{"vm":"bx_call2"}' : "{}"], "t3-bridge: " + name + " cannot be called from a worker VM\n");
  }
  assert.equal(readJson(runFile(h, "bx_call2")).state, "active");
  await refused(callEnv(caller), ["call", "probe.run", "not json"], "t3-bridge: Invalid JSON argument\n");
  await refused(callEnv(caller), ["call", "probe.run", "{}", "extra"], "t3-bridge: Invalid arguments. See t3-bridge --help.\n");
  const large = await rawCall(record, caller.token, { input: JSON.stringify({ pad: "x".repeat(128 * 1024) }) });
  assert.equal(large.code, 1);
  assert.equal(large.stderr, "t3-bridge: the call was refused: its input is larger than 128 KiB\n");
  assert.equal(seen(h).length, before, "no refused call reached a command");
  const near = "x".repeat(128 * 1024 - 64 - '{"pad":""}'.length);
  const accepted = await rawCall(record, caller.token, { input: JSON.stringify({ pad: near }) });
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(seen(h).at(-1).input.pad, near);
});

test("a call over its time limit returns the bridge's time-out error, and after stop a call is refused", async t => {
  const h = await harness(t);
  const record = await callSetup(h, "bx_call3");
  const caller = await liveCaller(t, h, "bx_call3", { thread: "thread-3" });
  const slow = await vmBridge(h, "bx_call3", ["call", "probe.slow", '{"sleep":3000}'], { env: callEnv(caller) });
  assert.equal(slow.code, 1);
  assert.match(slow.stderr, /^t3-bridge: probe probe\.slow \(.+\): timed out after 1000 ms\n$/);
  assert.match(relayLog(h, "bx_call3"), /call probe\.slow thread thread-3 exit 1 \d+ ms\n/);
  // The VM stays reachable after this stop: Boat has not finished deleting it.
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  const stopped = await h.command("boat-vm.stop", { vm: "bx_call3" });
  assert.equal(readJson(runFile(h, "bx_call3")).retirement.status, "done", JSON.stringify(stopped));
  const before = seen(h).length;
  const after = await vmBridge(h, "bx_call3", ["call", "probe.run"], { env: callEnv(caller) });
  assert.equal(after.code, 1);
  assert.match(after.stderr, /^t3-bridge: /);
  await assert.rejects(rawCall(record, caller.token));
  assert.equal(seen(h).length, before);
});

test("after the relay restarts, a running provider's call credential works again", async t => {
  const h = await harness(t);
  await callSetup(h, "bx_call4");
  const caller = await liveCaller(t, h, "bx_call4", { thread: "thread-4" });
  assert.equal((await vmBridge(h, "bx_call4", ["call", "probe.run", '{"output":"one"}'], { env: callEnv(caller) })).code, 0);
  const pidFile = join(h.bridge, "data", "boat-vm", "runs", "bx_call4", "relay.pid");
  const relay = readJson(pidFile).pid;
  process.kill(relay, "SIGKILL");
  for (const line of readFileSync(join(h.boatRoot, "forwards"), "utf8").trim().split("\n")) {
    try { process.kill(Number(line.split(" ")[3]), "SIGKILL"); } catch {}
  }
  let result;
  for (let i = 0; i < 100; i++) {
    result = await vmBridge(h, "bx_call4", ["call", "probe.run", '{"output":"two"}'], { env: callEnv(caller) });
    if (result.code === 0) break;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.toString("utf8"), "two\n");
  assert.notEqual(readJson(pidFile).pid, relay, "a new relay answered");
});

// The t3-bridge script on the VM ----------------------------------------------------------------------------------

test("start installs t3-bridge on the VM: a POSIX sh script, mode 0755, that runs only call and says what is missing", async t => {
  const h = await harness(t);
  const script = vm => join(h.boatRoot, vm, "home", ".local", "bin", "t3-bridge");
  // A file already there is replaced.
  mkdirSync(join(script("bx_script"), ".."), { recursive: true });
  writeFileSync(script("bx_script"), "old", { mode: 0o600 });
  await startRun(h, "bx_script");
  assert.equal(readFileSync(script("bx_script"), "utf8"), readFileSync(join(plugin, "vm", "t3-bridge"), "utf8"));
  assert.equal(mode(script("bx_script")), 0o755);
  assert.match(readFileSync(script("bx_script"), "utf8"), /^#!\/bin\/sh\n/);
  for (const shell of ["sh", "dash"].filter(name => name === "sh" || existsSync("/usr/bin/" + name) || existsSync("/bin/" + name))) {
    const checked = await collect(shell, ["-n", script("bx_script")], {});
    assert.equal(checked.code, 0, shell + ": " + checked.stderr);
  }
  const endpoint = { T3_BRIDGE_CALL_URL: "http://127.0.0.1:9/call", T3_BRIDGE_CALL_TOKEN: "t3c_" + "a".repeat(43) };
  for (const args of [["list"], ["--help"], [], ["enable", "x"]]) {
    const result = await vmBridge(h, "bx_script", args, { env: endpoint });
    assert.deepEqual([result.code, result.stdout.length, result.stderr], [1, 0, 't3-bridge: only "call" works on a worker VM\n'], args.join(" "));
  }
  for (const env of [{}, { T3_BRIDGE_CALL_URL: endpoint.T3_BRIDGE_CALL_URL }, { T3_BRIDGE_CALL_TOKEN: endpoint.T3_BRIDGE_CALL_TOKEN }]) {
    const result = await vmBridge(h, "bx_script", ["call", "probe.run"], { env });
    assert.deepEqual([result.code, result.stderr], [1, "t3-bridge: no call endpoint in this shell: run it from the worker's agent session\n"], JSON.stringify(env));
  }
  const noCurl = await vmBridge(h, "bx_script", ["call", "probe.run"], { env: { ...endpoint, PATH: join(h.root, "empty-bin") } });
  assert.deepEqual([noCurl.code, noCurl.stderr], [1, "t3-bridge: curl is needed on the VM to forward calls\n"]);
  const unreachable = await vmBridge(h, "bx_script", ["call", "probe.run"], { env: endpoint });
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.stderr, /^t3-bridge: [^\n]+\n$/);
});

test("the VM script sends the name, its folder and the input, and passes stdout bytes, stderr and the exit code unchanged", async t => {
  const h = await harness(t);
  await startRun(h, "bx_script2");
  const requests = [];
  let reply;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, body: Buffer.concat(chunks) });
      response.writeHead(reply.status ?? 200, { "content-length": reply.body.length });
      response.end(reply.body);
    });
  });
  await new Promise(resolvePromise => server.listen(0, "127.0.0.1", resolvePromise));
  t.after(() => new Promise(resolvePromise => server.close(resolvePromise)));
  const env = { T3_BRIDGE_CALL_URL: "http://127.0.0.1:" + server.address().port + "/call", T3_BRIDGE_CALL_TOKEN: "t3c_" + "b".repeat(43) };
  const frame = (code, stdout, stderr) => Buffer.concat([Buffer.from("t3-bridge-call/1 " + code + " " + stdout.length + "\n"), stdout, Buffer.from(stderr)]);
  const bytes = Buffer.from([0x00, 0xff, 0x0a, 0xc3, 0xa9, 0x41]); // A NUL, an invalid UTF-8 byte, a newline, "é", and no final newline.
  const vmDir = join(h.home, "it's a dir");
  const shells = [undefined, ...["dash"].filter(name => existsSync("/usr/bin/" + name) || existsSync("/bin/" + name))];
  for (const shell of shells) {
    const cases = [
      [frame(7, bytes, "remote stderr ü\nsecond line"), 7, bytes, "remote stderr ü\nsecond line"],
      [frame(0, Buffer.alloc(0), ""), 0, Buffer.alloc(0), ""],
      [frame(1, Buffer.alloc(0), "t3-bridge: refused here\n"), 1, Buffer.alloc(0), "t3-bridge: refused here\n", 403],
    ];
    for (const [body, code, stdout, stderr, status] of cases) {
      reply = { body, status };
      const result = await vmBridge(h, "bx_script2", ["call", "probe.thing", '{"a": [1, "x y"]}'], { cwd: vmDir, env, shell });
      assert.deepEqual([result.code, result.stdout, result.stderr], [code, stdout, stderr], String(shell));
    }
    const sent = requests.at(-1);
    assert.deepEqual([sent.method, sent.url, sent.authorization], ["POST", "/call", "Bearer " + env.T3_BRIDGE_CALL_TOKEN]);
    const [name, pwd] = sent.body.toString("utf8").split("\n");
    assert.equal(Buffer.from(name, "base64").toString("utf8"), "probe.thing");
    assert.equal(Buffer.from(pwd, "base64").toString("utf8"), vmPath(h.boatRoot, "bx_script2", vmDir));
    assert.equal(sent.body.subarray(name.length + pwd.length + 2).toString("utf8"), '{"a": [1, "x y"]}');
    // An omitted input is {}.
    reply = { body: frame(0, Buffer.alloc(0), "") };
    assert.equal((await vmBridge(h, "bx_script2", ["call", "probe.thing"], { env, shell })).code, 0);
    assert.equal(requests.at(-1).body.toString("utf8").split("\n")[2], "{}");
    // An answer that is not a call frame.
    reply = { body: Buffer.from("Bad Gateway"), status: 502 };
    const bad = await vmBridge(h, "bx_script2", ["call", "probe.thing"], { env, shell });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^t3-bridge: [^\n]*502[^\n]*\n$/);
  }
});

// Step 8: stop and list --------------------------------------------------------------------------------------------

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** What `stop` says about a VM this machine has no record of. */
const NOT_LISTED = vm => new RegExp("^No VM " + vm + " exists on this machine\\. .*finished is no longer listed$");

test("boat-vm.stop detaches the run's sessions, retires it, deletes the VM, confirms the deletion and keeps nothing; a second stop says the VM is no longer listed", async t => {
  const h = await harness(t);
  await startRun(h, "bx_stop1");
  const provider = await liveProvider(t, h, "bx_stop1", "thread-1");
  h.t3.bind("boat-bx_stop1", "session-1", ["thread-1", "thread-2"]);
  h.t3.bind("boat-bx_stop1", "session-old", ["thread-3"], "stopped");
  h.t3.bind("src", "session-src", ["thread-9"]);
  const relay = readJson(join(h.bridge, "data", "boat-vm", "runs", "bx_stop1", "relay.pid")).pid;
  const response = await h.command("boat-vm.stop", { vm: "bx_stop1" });
  assert.equal(response.ok, true, JSON.stringify(response));
  const detaches = h.t3.rpcs.filter(call => call.tag === "orchestration.dispatchCommand").map(call => call.payload);
  assert.deepEqual(detaches.map(op => [op.type, op.threadId, op.providerSessionId, op.reason]).sort(),
    [["provider-session.detach", "thread-1", "session-1", "client-requested"], ["provider-session.detach", "thread-2", "session-1", "client-requested"]]);
  assert.deepEqual(h.t3.bindings("src"), [{ thread: "thread-9", session: "session-src" }]);
  const ended = await provider.done;
  assert.ok(ended.code !== null || ended.signal !== null);
  assert.equal(alive(relay), false, "the relay stopped");
  assert.ok(boatCalls(h.boatRoot).some(call => JSON.stringify(call.args) === JSON.stringify(["delete", "--yes", "bx_stop1", "--json"])));
  assert.ok(existsSync(join(h.boatRoot, "bx_stop1", "gone")));
  await assertNothingKept(h, "bx_stop1");
  assert.deepEqual(Object.keys(instances(h)), ["src"]);
  assert.deepEqual(response.output, { vm: "bx_stop1", state: "deleted", retirement: "done", deletion: "deleted:bdop_1" });
  const calls = boatCalls(h.boatRoot).length;
  const again = await h.command("boat-vm.stop", { vm: "bx_stop1" });
  assert.equal(again.ok, false);
  assert.match(again.error.message, NOT_LISTED("bx_stop1"));
  assert.equal(boatCalls(h.boatRoot).length, calls, "a released run asks Boat nothing");
  assert.match((await h.command("boat-vm.stop", { vm: "bx_unknown" })).error.message, NOT_LISTED("bx_unknown"));
  assert.match((await h.command("boat-vm.stop", {})).error.message, /vm/);
});

test("boat-vm.stop fails while Boat has not confirmed the deletion and a second stop resumes it by its operation", async t => {
  const h = await harness(t);
  await startRun(h, "bx_stop2");
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  const first = await h.command("boat-vm.stop", { vm: "bx_stop2" });
  assert.equal(first.ok, false);
  assert.match(first.error.message, /bdop_1 of bx_stop2 is still pending.*again/);
  const record = readJson(runFile(h, "bx_stop2"));
  assert.deepEqual([record.state, record.retirement.status, record.deletion.status, record.deletion.operation], ["ended", "done", "pending", "bdop_1"]);
  assert.equal(instances(h)["boat-bx_stop2"].enabled, false);
  assert.deepEqual((await h.command("boat-vm.list")).output.map(run => [run.vm, run.state, run.deletion]), [["bx_stop2", "ended", "pending:bdop_1"]]);
  writeFileSync(join(h.boatRoot, "ops", "bdop_1.next"), "completed");
  const second = await h.command("boat-vm.stop", { vm: "bx_stop2" });
  assert.equal(second.ok, true, JSON.stringify(second));
  const deletes = boatCalls(h.boatRoot).filter(call => call.args[0] === "delete");
  assert.equal(deletes.length, 1, "no second deletion was requested");
  assert.ok(boatCalls(h.boatRoot).some(call => JSON.stringify(call.args) === JSON.stringify(["deletion", "status", "bdop_1", "--json"])));
  assert.deepEqual(second.output, { vm: "bx_stop2", state: "deleted", retirement: "done", deletion: "deleted:bdop_1" });
  await assertNothingKept(h, "bx_stop2");

  // A deletion Boat reports failed is requested again; one whose request got no answer is not.
  await startRun(h, "bx_stop3");
  writeFileSync(join(h.boatRoot, "delete-status"), "failed");
  assert.match((await h.command("boat-vm.stop", { vm: "bx_stop3" })).error.message, /bdop_2 of bx_stop3 failed/);
  rmSync(join(h.boatRoot, "delete-status"));
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_stop3" })).output?.deletion, "deleted:bdop_3");
  await assertNothingKept(h, "bx_stop3");
  await startRun(h, "bx_stop4");
  failBoat(h.boatRoot, [{ cmd: "delete", status: 1 }]);
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_stop4" })).ok, false);
  const unanswered = await h.command("boat-vm.stop", { vm: "bx_stop4" });
  assert.equal(unanswered.ok, false, "the VM still exists and no operation is known: no second request");
  assert.match(unanswered.error.message, /still shows the VM/);
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete" && call.args[2] === "bx_stop4").length, 1);
});

test("two boat-vm.stop calls for one VM at the same time: one releases it, the other says it is no longer listed", async t => {
  const h = await harness(t);
  await startRun(h, "bx_twice");
  const [done, late] = (await Promise.all([1, 2].map(() => h.command("boat-vm.stop", { vm: "bx_twice" })))).sort((a, b) => Number(b.ok) - Number(a.ok));
  assert.equal(done.output?.state, "deleted", JSON.stringify(done));
  assert.match(late.error.message, NOT_LISTED("bx_twice"));
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete").length, 1);
  await assertNothingKept(h, "bx_twice");
});

test("a VM stopped while start waits for T3 is not kept, and that start fails without a cleanup problem", async t => {
  const h = await harness(t);
  writeFileSync(join(h.boatRoot, "next-id"), "bx_early");
  h.t3.hidden.add("boat-bx_early");
  const starting = h.command("boat-vm.start", { target: SOURCE }, {}, { BOAT_VM_READY_WAIT_MS: "3000" });
  for (let i = 0; i < 200 && !Object.hasOwn(instances(h), "boat-bx_early"); i++) await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_early" })).output?.state, "deleted");
  const response = await starting;
  assert.deepEqual([response.ok, response.stderr], [false, ""]);
  await assertNothingKept(h, "bx_early");
});

test("a stop that cannot remove the provider instance fails, and a second stop finishes without a second deletion", async t => {
  const h = await harness(t);
  await startRun(h, "bx_entry");
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_entry" }, {}, { BOAT_VM_DELETE_WAIT_MS: "0" })).ok, false);
  writeFileSync(join(h.boatRoot, "ops", "bdop_1.next"), "completed");
  const settings = readFileSync(h.settingsPath, "utf8");
  writeFileSync(h.settingsPath, "{");
  assert.match((await h.command("boat-vm.stop", { vm: "bx_entry" })).error.message, /^bx_entry is not fully released; .*not valid JSON.* Run boat-vm\.stop again$/);
  assert.equal(readJson(runFile(h, "bx_entry")).state, "ended");
  writeFileSync(h.settingsPath, settings);
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_entry" })).output?.state, "deleted");
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete").length, 1);
  await assertNothingKept(h, "bx_entry");
});

test("boat-vm.stop counts a VM Boat reports absent (404) as deleted, and boat-vm.list shows the runs that exist", async t => {
  const h = await harness(t);
  await startRun(h, "bx_gone");
  writeFileSync(join(h.boatRoot, "bx_gone", "gone"), "");
  const response = await h.command("boat-vm.stop", { vm: "bx_gone" });
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.equal(response.output.deletion, "deleted:vm-absent");
  await assertNothingKept(h, "bx_gone");
  await startRun(h, "bx_live");
  const list = await h.command("boat-vm.list");
  assert.equal(list.ok, true);
  assert.deepEqual(list.output, [
    { vm: "bx_live", state: "active", providerInstanceId: "boat-bx_live", model: "model-a", created: readJson(runFile(h, "bx_live")).created, retirement: null, deletion: null },
  ]);
});

// Leftovers --------------------------------------------------------------------------------------------------------

const environmentOf = vm => [{ name: "BOAT_VM_RUN", value: vm, sensitive: false }];
/** The provider wrapper of boat-vm's copy in the bridge home `bridge`. */
const wrapperIn = bridge => join(bridge, "plugins", "boat-vm", "bin", "boat-provider.mjs");
const entryOf = (vm, binaryPath, enabled = false) => ({ driver: "fakedriver", displayName: "Boat " + vm, enabled, environment: environmentOf(vm), config: { binaryPath } });
/**
 * Provider instances that look like boat-vm's and are not: no variable, another run's variable, no VM id, another key,
 * and those of a plugin copy in another bridge home or elsewhere.
 */
const foreign = h => {
  const own = wrapperIn(h.bridge);
  return {
    "boat-bx_novariable": { ...entryOf("bx_novariable", own), environment: [] },
    "boat-bx_othervalue": { ...entryOf("bx_othervalue", own), environment: environmentOf("bx_old1") },
    "boat-mine": { ...entryOf("mine", own), environment: environmentOf("mine") },
    other: entryOf("bx_norecord", own),
    "boat-bx_otherhome": entryOf("bx_otherhome", wrapperIn(join(h.root, "other", ".t3-bridge")), true),
    "boat-bx_elsewhere": entryOf("bx_elsewhere", "/x/boat-provider.mjs", true),
    "boat-bx_nobinary": { ...entryOf("bx_nobinary", own), config: undefined },
  };
};

/** What earlier versions left for finished runs: records, run folders and disabled instances, one without a record. */
function plantLeftovers(h, running) {
  const settings = readJson(h.settingsPath);
  for (const [vm, state] of [["bx_old1", "deleted"], ["bx_old2", "rolled-back"]]) {
    writeJson(runFile(h, vm), { ...readJson(runFile(h, running)), vm, instance: "boat-" + vm, state });
    writeJson(join(h.bridge, "data", "boat-vm", "runs", vm, "relay.log"), "log");
  }
  for (const vm of ["bx_old1", "bx_old2", "bx_norecord"]) settings.providerInstances["boat-" + vm] = entryOf(vm, wrapperIn(h.bridge));
  Object.assign(settings.providerInstances, foreign(h));
  writeJson(h.settingsPath, settings);
}

test("boat-vm.start and boat-vm.stop remove the leftovers of finished runs and nothing else", async t => {
  const h = await harness(t);
  await startRun(h, "bx_live");
  // A release that has not finished: its VM's deletion is not confirmed.
  await startRun(h, "bx_ending");
  writeFileSync(join(h.boatRoot, "delete-status"), "pending");
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_ending" })).ok, false);
  rmSync(join(h.boatRoot, "delete-status"));
  const passes = {
    start: () => startRun(h, "bx_extra"),
    stop: async () => assert.equal((await h.command("boat-vm.stop", { vm: "bx_extra" })).ok, true),
    "a stop of a finished run": async () => assert.match((await h.command("boat-vm.stop", { vm: "bx_old1" })).error.message, NOT_LISTED("bx_old1")),
  };
  for (const [name, pass] of Object.entries(passes)) {
    plantLeftovers(h, "bx_live");
    const planted = readJson(h.settingsPath);
    const records = ["bx_live", "bx_ending"].map(vm => readFileSync(runFile(h, vm), "utf8"));
    assert.deepEqual((await h.command("boat-vm.list")).output.filter(run => run.vm.startsWith("bx_old")), [], name + ": list shows only what exists");
    await pass();
    for (const vm of ["bx_old1", "bx_old2", "bx_norecord"]) {
      await assertNothingKept(h, vm, name + ": " + vm);
      delete planted.providerInstances["boat-" + vm];
    }
    const settings = readJson(h.settingsPath);
    for (const side of [settings, planted]) delete side.providerInstances["boat-bx_extra"];
    assert.equal(JSON.stringify(settings), JSON.stringify(planted), name + ": everything else in the settings, in the same order");
    assert.deepEqual(["bx_live", "bx_ending"].map(vm => readFileSync(runFile(h, vm), "utf8")), records, name + ": the records of unfinished runs");
    assert.ok(existsSync(join(h.bridge, "data", "boat-vm", "runs", "bx_live", "relay.pid")), name + ": the live run's folder");
  }
  // With nothing to remove the settings file is not written.
  const before = statSync(h.settingsPath);
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_unknown" })).ok, false);
  assert.deepEqual([statSync(h.settingsPath).ino, statSync(h.settingsPath).mtimeMs], [before.ino, before.mtimeMs]);
});

test("the disabled hook removes the leftovers, without and with a run to stop", async t => {
  const h = await harness(t);
  const hook = () => {
    const result = spawnSync(process.execPath, [join(plugin, "bin", "boat-vm-disabled.mjs")], { env: h.env, input: "{}\n", encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).output;
  };
  const clean = () => !readdirSync(join(h.bridge, "data", "boat-vm", "runs")).length && Object.keys(instances(h)).sort().join() === ["src", ...Object.keys(foreign(h))].sort().join();
  await startRun(h, "bx_hook1");
  plantLeftovers(h, "bx_hook1");
  assert.deepEqual(hook().releasing, ["bx_hook1"]);
  for (let i = 0; i < 300 && !clean(); i++) await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  assert.ok(clean(), Object.keys(instances(h)).join());
  await startRun(h, "bx_hook2");
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_hook2" })).ok, true);
  writeJson(runFile(h, "bx_old1"), { vm: "bx_old1", state: "deleted" });
  assert.deepEqual(hook(), { releasing: [] });
  assert.ok(clean(), "without a run to stop, the hook does it itself");
});

// Step 9: disable hook ---------------------------------------------------------------------------------------------

/** Runs the bridge CLI with the harness's machine. */
function bridgeCli(h, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [resolve("dist/cli.js"), ...args], { env: h.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject);
    child.on("close", code => resolvePromise({ code, stdout, stderr }));
  });
}

test("disable boat-vm returns at once and a detached release then stops every run that is not released", async t => {
  const h = await harness(t);
  assert.equal((await bridgeCli(h, ["install"])).code, 0);
  writeJson(join(h.bridge, "config.json"), { plugins: { "boat-vm": { environment: "test-env", t3Port: h.t3.port } } });
  // The bridge sends these targets to boat-vm: the command of the fake driver comes from them.
  writeJson(join(h.bridge, "targets.json"), { skillFolders: ["~/.agentrc/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md"], providerCommands: { fakedriver: "fakecli" } });
  assert.equal((await bridgeCli(h, ["enable", "boat-vm"])).code, 0);
  for (const vm of ["bx_dis1", "bx_dis2", "bx_dis3"]) {
    writeFileSync(join(h.boatRoot, "next-id"), vm);
    const started = await bridgeCli(h, ["call", "boat-vm.start", JSON.stringify({ target: SOURCE })]);
    assert.equal(started.code, 0, started.stderr);
    assert.equal(JSON.parse(started.stdout).vm, vm);
  }
  assert.equal(instances(h)["boat-bx_dis1"].config.binaryPath, join(h.bridge, "plugins", "boat-vm", "bin", "boat-provider.mjs"));
  assert.equal((await bridgeCli(h, ["call", "boat-vm.stop", '{"vm":"bx_dis3"}'])).code, 0);
  const deletesBefore = boatCalls(h.boatRoot).filter(call => call.args[0] === "delete").length;
  const began = Date.now();
  const disabled = await bridgeCli(h, ["disable", "boat-vm"]);
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.ok(Date.now() - began < 10_000, "disable took " + (Date.now() - began) + " ms");
  assert.equal(existsSync(join(h.bridge, "plugins", "boat-vm")), false);
  const release = join(h.bridge, "data", "boat-vm", "release");
  assert.ok(existsSync(join(release, "bin", "boat-vm.mjs")) && existsSync(join(release, "lib", "release.mjs")));
  for (let i = 0; i < 300 && ["bx_dis1", "bx_dis2"].some(vm => existsSync(runFile(h, vm))); i++) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  for (const vm of ["bx_dis1", "bx_dis2"]) {
    await assertNothingKept(h, vm);
    assert.ok(existsSync(join(h.boatRoot, vm, "gone")), vm);
  }
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete").length, deletesBefore + 2, "the released run was not stopped again");
  const log = readFileSync(join(h.bridge, "data", "boat-vm", "release.log"), "utf8");
  assert.match(log, /bx_dis1.*deleted/);
  assert.match(log, /bx_dis2.*deleted/);
  assert.doesNotMatch(log, /bx_dis3/);
});

/** Installs t3-bridge in the bridge home `bridge` of the harness's machine and T3, and enables boat-vm there. */
async function bridgeHome(h, bridge) {
  const machine = { env: { ...h.env, T3_BRIDGE_HOME: bridge } }, agent = join(h.home, "agent-of-" + basename(bridge));
  const cli = async (args, code = 0) => {
    const result = await bridgeCli(machine, args);
    assert.equal(result.code, code, args.join(" ") + ": " + result.stderr);
    return result.stdout;
  };
  await cli(["install"]);
  writeJson(join(bridge, "config.json"), { plugins: { "boat-vm": { environment: "test-env", t3Port: h.t3.port } } });
  writeJson(join(bridge, "targets.json"), { skillFolders: [join(agent, "skills")], instructionFiles: [join(agent, "INSTRUCTIONS.md")], providerCommands: { fakedriver: "fakecli" } });
  await cli(["enable", "boat-vm"]);
  const runs = join(bridge, "data", "boat-vm", "runs");
  return {
    cli, runs,
    async start(vm) {
      writeFileSync(join(h.boatRoot, "next-id"), vm);
      assert.equal(JSON.parse(await cli(["call", "boat-vm.start", JSON.stringify({ target: SOURCE })])).vm, vm);
      const { pid } = readJson(join(runs, vm, "relay.pid"));
      h.closers.push(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    },
    stop: (vm, code) => cli(["call", "boat-vm.stop", JSON.stringify({ vm })], code),
  };
}

test("start, stop and disable in a second bridge home with the same T3 leave the first one's entries alone", async t => {
  const h = await harness(t);
  const first = await bridgeHome(h, h.bridge), second = await bridgeHome(h, join(h.root, "second"));
  await first.start("bx_first");
  // An entry of the first bridge home without a record is a leftover too, but not the second one's.
  const settings = readJson(h.settingsPath);
  settings.providerInstances["boat-bx_norecord"] = entryOf("bx_norecord", wrapperIn(h.bridge));
  writeJson(h.settingsPath, settings);
  const [kept, record] = [JSON.stringify(instances(h)), readFileSync(runFile(h, "bx_first"), "utf8")];
  const assertKept = (what, own) => {
    const now = instances(h);
    if (own) delete now["boat-" + own];
    assert.equal(JSON.stringify(now), kept, what);
    assert.equal(readFileSync(runFile(h, "bx_first"), "utf8"), record, what);
  };
  await second.start("bx_second1");
  assert.equal(instances(h)["boat-bx_second1"].config.binaryPath, wrapperIn(join(h.root, "second")));
  assertKept("start", "bx_second1");
  await second.stop("bx_second1");
  assertKept("stop");
  await second.start("bx_second2");
  await second.cli(["disable", "boat-vm"]);
  for (let i = 0; i < 300 && (Object.hasOwn(instances(h), "boat-bx_second2") || readdirSync(second.runs).length); i++) await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
  assertKept("disable with a run to stop");
  await second.cli(["enable", "boat-vm"]);
  await second.cli(["disable", "boat-vm"]);
  assertKept("disable without one");

  await first.stop("bx_unknown", 1);
  assert.deepEqual(Object.keys(instances(h)).sort(), ["boat-bx_first", "src"], "the first bridge home removes its own leftover");
});

test("an entry the enabled copy wrote is recognised as this bridge home's, also when a link leads to that home", async t => {
  const h = await harness(t);
  mkdirSync(join(h.root, "real", "folder"), { recursive: true });
  symlinkSync(join(h.root, "real"), join(h.root, "link"));
  const linked = await bridgeHome(h, join(h.root, "link", "folder", "bridge"));
  await linked.start("bx_linked");
  assert.equal(instances(h)["boat-bx_linked"].config.binaryPath, wrapperIn(join(h.root, "real", "folder", "bridge")));
  rmSync(join(linked.runs, "bx_linked.json")); // Its record goes without its entry.
  await linked.stop("bx_unknown", 1);
  assert.deepEqual(Object.keys(instances(h)), ["src"]);
});

// boat-vm's own block in the VM copy: the same result as a real `disable boat-vm` ------------------------------------

/** An invented plugin that is always active, with one skill: enabling it writes its block as the bridge does. */
function alwaysPlugin(parent, id) {
  const dir = join(parent, id);
  mkdirSync(join(dir, "skills", id), { recursive: true });
  writeJson(join(dir, "plugin.json"), { apiVersion: 1, id, version: "0.1.0", description: "Invented plugin " + id, skills: "skills", activation: "always", entrySkill: id });
  writeFileSync(join(dir, "skills", id, "SKILL.md"), "---\nname: " + id + "\ndescription: Invented skill " + id + ".\n---\n\n" + id + " rules\n");
  return dir;
}

/**
 * Builds an instruction file with the real CLI in a temporary home: `steps` are, in order, plugin ids to enable
 * ("boat-vm" or an invented always plugin) and text the user appends. Returns the file as it was then (`kept`) and
 * as a real `disable boat-vm` left it (`expected`).
 */
function disabledFile(steps) {
  const root = mkdtempSync(join(tmpdir(), "boat-vm-block-"));
  try {
    const home = join(root, "home"), bridge = join(home, ".t3-bridge"), file = join(home, ".agentrc", "INSTRUCTIONS.md");
    const env = { PATH: process.env.PATH, HOME: home, T3_BRIDGE_HOME: bridge };
    const cli = (...args) => {
      const result = spawnSync(process.execPath, [resolve("dist/cli.js"), ...args], { env, encoding: "utf8" });
      assert.equal(result.status, 0, args.join(" ") + ": " + result.stderr);
      assert.doesNotMatch(result.stderr, /Preserved modified path/, args.join(" "));
    };
    mkdirSync(join(home, ".agentrc"), { recursive: true });
    cli("install");
    writeJson(join(bridge, "targets.json"), { skillFolders: ["~/.agentrc/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md"], providerCommands: {} });
    writeFileSync(file, "");
    for (const step of steps) {
      if (step === "boat-vm") cli("enable", "boat-vm");
      else if (/^[a-z]+$/.test(step)) cli("enable", alwaysPlugin(root, step));
      else appendFileSync(file, step);
    }
    const kept = readFileSync(file, "utf8");
    assert.match(kept, /<!-- BEGIN t3-bridge:boat-vm -->\n/);
    cli("disable", "boat-vm");
    const expected = readFileSync(file, "utf8");
    assert.doesNotMatch(expected, /t3-bridge:boat-vm /);
    return { kept, expected };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const BLOCK_CASES = [
  ["the block is the only content", ["boat-vm"]],
  ["the user's text with a final line break, then the block", ["my rules\n", "boat-vm"]],
  ["the user's text without a final line break, then the block", ["my rules", "boat-vm"]],
  ["the user's text without a final line break, the block, then the user's line directly after it", ["my rules", "boat-vm", "added later\n"]],
  ["the block first, then another plugin's block", ["boat-vm", "alpha"]],
  ["the block between two other plugins' blocks", ["alpha", "boat-vm", "omega"]],
  ["the block last, after another plugin's block", ["alpha", "boat-vm"]],
];
const blockFiles = new Map();
const blockFile = (name, steps) => {
  if (!blockFiles.has(name)) blockFiles.set(name, disabledFile(steps));
  return blockFiles.get(name);
};
const crlf = text => text.replaceAll("\n", "\r\n");

for (const [name, steps] of BLOCK_CASES) {
  test("withoutOwnBlock leaves what disable boat-vm leaves: " + name, () => {
    const { kept, expected } = blockFile(name, steps);
    assert.equal(withoutOwnBlock(kept), expected);
  });
  test("withoutOwnBlock with Windows line breaks leaves the LF result with Windows line breaks: " + name, () => {
    const { kept, expected } = blockFile(name, steps);
    assert.equal(withoutOwnBlock(crlf(kept)), crlf(expected));
  });
}

test("withoutOwnBlock keeps a boat-vm2 block byte for byte and returns a file without boat-vm's block unchanged", () => {
  // Blocks as the bridge writes them: "\n\n<!-- BEGIN t3-bridge:<id> -->\n...\n<!-- END t3-bridge:<id> -->\n".
  const block = (id, text) => "\n\n<!-- BEGIN t3-bridge:" + id + " -->\n" + text + "\n<!-- END t3-bridge:" + id + " -->\n";
  const similar = block("boat-vm2", "similar block");
  for (const text of ["my rules" + similar, "my rules\n" + similar + "added later\n", similar.slice(2)]) {
    assert.equal(withoutOwnBlock(text), text);
    assert.equal(withoutOwnBlock(crlf(text)), crlf(text));
  }
  const both = withoutOwnBlock("my rules\n" + similar + block("boat-vm", "own block"));
  assert.equal(both, "my rules\n" + similar);
  for (const text of ["", "my rules", "my rules\n", "my rules\n" + block("other", "other block") + "added later\n", "my rules\r\nmore rules\nlast"]) {
    assert.equal(withoutOwnBlock(text), text);
  }
});
