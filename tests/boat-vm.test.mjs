import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { boatCalls, FakeT3, failBoat, installFakes, t3Calls, vmPath } from "./boat-vm-fakes.mjs";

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
    BOAT_VM_GRACE_MS: "300", BOAT_VM_DETACH_WAIT_MS: "3000",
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

  t.after(async () => {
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
  const h = { root, home, bridge, t3home, settingsPath, tools, boatRoot, t3Root, t3, env, config, command, providersFile, sessionToken, targets };
  return h;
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
  const response = await h.command("boat-vm.start", { target: SOURCE });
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
  assert.equal(mode(join(runs, "bx_create1.json")), 0o600);
  for (const dir of [join(h.bridge, "data", "boat-vm"), runs, join(runs, "bx_create1")]) assert.equal(mode(dir), 0o700, dir);
});

test("boat-vm.start finds a VM by its name when boat new prints no ID, and fails when Boat has none", async t => {
  const h = await harness(t);
  writeFileSync(join(h.boatRoot, "next-id"), "bx_byname");
  writeFileSync(join(h.boatRoot, "new-noid"), "");
  failBoat(h.boatRoot, [{ cmd: "ssh", status: 7, times: 100 }]);
  await h.command("boat-vm.start", { target: SOURCE });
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
    assert.equal(Object.hasOwn(instances(h), "boat-" + vm), false, name + ": no instance");
    const record = readJson(runFile(h, vm));
    assert.equal(record.state, "rolled-back", name);
    assert.match(record.rollback.error, error, name);
  }
  assert.equal(boatCalls(h.boatRoot).some(call => call.args[0] === "ssh" && /login/.test(call.args[2])), false, "no login command runs on a VM");
});

test("a failure at each step of boat-vm.start deletes the VM, removes the instance and records the rollback", { skip: process.getuid() === 0 }, async t => {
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
    assert.equal(Object.hasOwn(instances(h), "boat-" + vm), false, step + ": no instance");
    const record = readJson(runFile(h, vm));
    assert.equal(record.state, "rolled-back", step + ": " + JSON.stringify(record));
    assert.match(record.rollback.error, error, step);
    assert.equal(record.deletion.status, "confirmed", step);
    assert.equal(record.retirement.status, "done", step + ": " + JSON.stringify(record.retirement));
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
  t.after(() => { child.stdin.end(); return done; });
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
  t.after(() => { child.stdin.end(); return done; });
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

// Step 8: stop and list --------------------------------------------------------------------------------------------

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("boat-vm.stop detaches the run's sessions, retires it, deletes the VM and confirms the deletion; a second stop changes nothing", async t => {
  const h = await harness(t);
  await startRun(h, "bx_stop1");
  const provider = await liveProvider(t, h, "bx_stop1", "thread-1");
  h.t3.bind("boat-bx_stop1", "session-1", ["thread-1", "thread-2"]);
  h.t3.bind("boat-bx_stop1", "session-old", ["thread-3"], "stopped");
  h.t3.bind("src", "session-src", ["thread-9"]);
  const relay = readJson(join(h.bridge, "data", "boat-vm", "runs", "bx_stop1", "relay.pid")).pid;
  const entry = instances(h)["boat-bx_stop1"];
  const response = await h.command("boat-vm.stop", { vm: "bx_stop1" });
  assert.equal(response.ok, true, JSON.stringify(response));
  const detaches = h.t3.rpcs.filter(call => call.tag === "orchestration.dispatchCommand").map(call => call.payload);
  assert.deepEqual(detaches.map(op => [op.type, op.threadId, op.providerSessionId, op.reason]).sort(),
    [["provider-session.detach", "thread-1", "session-1", "client-requested"], ["provider-session.detach", "thread-2", "session-1", "client-requested"]]);
  assert.deepEqual(h.t3.bindings("src"), [{ thread: "thread-9", session: "session-src" }]);
  assert.deepEqual(instances(h)["boat-bx_stop1"], { ...entry, enabled: false });
  const ended = await provider.done;
  assert.ok(ended.code !== null || ended.signal !== null);
  assert.equal(alive(relay), false, "the relay stopped");
  assert.ok(boatCalls(h.boatRoot).some(call => JSON.stringify(call.args) === JSON.stringify(["delete", "--yes", "bx_stop1", "--json"])));
  assert.ok(existsSync(join(h.boatRoot, "bx_stop1", "gone")));
  const record = readJson(runFile(h, "bx_stop1"));
  assert.equal(record.state, "deleted");
  assert.equal(record.retirement.status, "done");
  assert.deepEqual([record.deletion.status, record.deletion.operation, record.deletion.evidence], ["confirmed", "bdop_1", "operation"]);
  assert.deepEqual(response.output, { vm: "bx_stop1", state: "deleted", retirement: "done", deletion: "deleted:bdop_1" });
  const calls = boatCalls(h.boatRoot).length;
  const again = await h.command("boat-vm.stop", { vm: "bx_stop1" });
  assert.equal(again.ok, true);
  assert.equal(again.output.state, "deleted");
  assert.equal(boatCalls(h.boatRoot).length, calls, "a released run asks Boat nothing");
  assert.match((await h.command("boat-vm.stop", { vm: "bx_unknown" })).error.message, /No boat-vm run bx_unknown/);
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
  writeFileSync(join(h.boatRoot, "ops", "bdop_1.next"), "completed");
  const second = await h.command("boat-vm.stop", { vm: "bx_stop2" });
  assert.equal(second.ok, true, JSON.stringify(second));
  const deletes = boatCalls(h.boatRoot).filter(call => call.args[0] === "delete");
  assert.equal(deletes.length, 1, "no second deletion was requested");
  assert.ok(boatCalls(h.boatRoot).some(call => JSON.stringify(call.args) === JSON.stringify(["deletion", "status", "bdop_1", "--json"])));
  assert.equal(readJson(runFile(h, "bx_stop2")).state, "deleted");

  // A deletion Boat reports failed is requested again; one whose request got no answer is not.
  await startRun(h, "bx_stop3");
  writeFileSync(join(h.boatRoot, "delete-status"), "failed");
  assert.match((await h.command("boat-vm.stop", { vm: "bx_stop3" })).error.message, /bdop_2 of bx_stop3 failed/);
  rmSync(join(h.boatRoot, "delete-status"));
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_stop3" })).ok, true);
  assert.deepEqual(readJson(runFile(h, "bx_stop3")).deletion.previous, ["bdop_2"]);
  await startRun(h, "bx_stop4");
  failBoat(h.boatRoot, [{ cmd: "delete", status: 1 }]);
  assert.equal((await h.command("boat-vm.stop", { vm: "bx_stop4" })).ok, false);
  const unanswered = await h.command("boat-vm.stop", { vm: "bx_stop4" });
  assert.equal(unanswered.ok, false, "the VM still exists and no operation is known: no second request");
  assert.match(unanswered.error.message, /still shows the VM/);
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete" && call.args[2] === "bx_stop4").length, 1);
});

test("boat-vm.stop counts a VM Boat reports absent (404) as deleted, and boat-vm.list shows every run", async t => {
  const h = await harness(t);
  await startRun(h, "bx_gone");
  writeFileSync(join(h.boatRoot, "bx_gone", "gone"), "");
  const response = await h.command("boat-vm.stop", { vm: "bx_gone" });
  assert.equal(response.ok, true, JSON.stringify(response));
  const record = readJson(runFile(h, "bx_gone"));
  assert.deepEqual([record.state, record.deletion.status, record.deletion.operation, record.deletion.evidence], ["deleted", "confirmed", null, "absent"]);
  await startRun(h, "bx_live");
  const list = await h.command("boat-vm.list");
  assert.equal(list.ok, true);
  assert.deepEqual(list.output, [
    { vm: "bx_gone", state: "deleted", providerInstanceId: "boat-bx_gone", model: "model-a", created: record.created, retirement: "done", deletion: "deleted:vm-absent" },
    { vm: "bx_live", state: "active", providerInstanceId: "boat-bx_live", model: "model-a", created: readJson(runFile(h, "bx_live")).created, retirement: null, deletion: null },
  ]);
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
  for (let i = 0; i < 300 && !["bx_dis1", "bx_dis2"].every(vm => readJson(runFile(h, vm)).state === "deleted"); i++) {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  for (const vm of ["bx_dis1", "bx_dis2"]) {
    assert.equal(readJson(runFile(h, vm)).state, "deleted", vm);
    assert.ok(existsSync(join(h.boatRoot, vm, "gone")), vm);
    assert.equal(instances(h)["boat-" + vm].enabled, false, vm);
  }
  assert.equal(boatCalls(h.boatRoot).filter(call => call.args[0] === "delete").length, deletesBefore + 2, "the released run was not stopped again");
  const log = readFileSync(join(h.bridge, "data", "boat-vm", "release.log"), "utf8");
  assert.match(log, /bx_dis1.*deleted/);
  assert.match(log, /bx_dis2.*deleted/);
  assert.doesNotMatch(log, /bx_dis3/);
});
