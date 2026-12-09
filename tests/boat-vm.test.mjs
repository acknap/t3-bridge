import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { boatCalls, FakeT3, failBoat, installFakes, t3Calls, vmPath } from "./boat-vm-fakes.mjs";

const plugin = resolve("examples/boat-vm");
const writeJson = (file, value) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const SOURCE = { providerInstanceId: "src", model: "model-a", options: { effort: "high" } };

/** A machine with a fake Boat, a fake T3 and boat-vm's data folder, all in one temporary folder. */
async function harness(t, { providers, settings } = {}) {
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
  const providersFile = join(bridge, "data", "boat-vm", "providers.json");
  if (providers !== null) {
    writeJson(providersFile, providers ?? {
      fakedriver: { cli: "fakecli", loginCheck: "true", instructionFile: "~/.agentrc/INSTRUCTIONS.md", skillFolder: "~/.agentrc/skills", passEnv: ["PASS_ME"] },
    });
  }
  const env = {
    PATH: tools + ":" + process.env.PATH, HOME: home, T3_BRIDGE_HOME: bridge, T3CODE_HOME: t3home,
    FAKE_BOAT_ROOT: boatRoot, FAKE_BOAT_COORD: home, FAKE_T3_ROOT: t3Root, LANG: "C",
    BOAT_VM_READY_WAIT_MS: "5000", BOAT_VM_TUNNEL_WAIT_MS: "10000", BOAT_VM_DELETE_WAIT_MS: "3000", BOAT_VM_POLL_MS: "100",
    BOAT_VM_GRACE_MS: "300", BOAT_VM_DETACH_WAIT_MS: "3000",
  };
  const config = { environment: "test-env", t3Port: t3.port };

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
    child.stdin.end(JSON.stringify({ apiVersion: 1, type: "command", name, plugin: { id: "boat-vm", dir: plugin, config: { ...config, ...overrides } }, input }) + "\n");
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
  return { root, home, bridge, t3home, settingsPath, tools, boatRoot, t3Root, t3, env, config, command, providersFile, sessionToken };
}

// Step 2: input, config and providers.json -------------------------------------------------------------------------

test("boat-vm.start refuses a missing environment, providers.json or entry, or an invalid target, before any Boat call", async t => {
  const h = await harness(t);
  const refused = async (input, overrides, pattern) => {
    const response = await h.command("boat-vm.start", input, overrides);
    assert.equal(response.ok, false, JSON.stringify(response));
    assert.match(response.error.message, pattern);
  };
  await refused({ target: SOURCE }, { environment: "" }, /environment.*empty|Boat environment/i);
  await refused({ target: SOURCE }, { environment: "   " }, /environment/i);
  await refused({}, {}, /target.*object/);
  await refused({ target: { model: "model-a" } }, {}, /providerInstanceId/);
  await refused({ target: { providerInstanceId: "src" } }, {}, /model/);
  await refused({ target: { ...SOURCE, options: "high" } }, {}, /options/);
  await refused({ target: { ...SOURCE, options: [{ id: "effort" }] } }, {}, /options/);
  await refused({ target: { ...SOURCE, providerInstanceId: "absent" } }, {}, /absent.*not.*(found|known)/i);
  await refused({ target: SOURCE }, { t3Port: 0 }, /t3Port/);

  writeJson(h.providersFile, { otherdriver: { cli: "x", loginCheck: "true", instructionFile: "/a", skillFolder: "/b" } });
  await refused({ target: SOURCE }, {}, /fakedriver.*providers\.json|providers\.json.*fakedriver/);
  // A built-in instance that settings.json does not list is found through T3's server.getConfig.
  await refused({ target: { ...SOURCE, providerInstanceId: "builtin-src" } }, {}, /fakedriver.*providers\.json|providers\.json.*fakedriver/);
  writeJson(h.providersFile, { fakedriver: { cli: "fakecli", loginCheck: "true", instructionFile: "/a" } });
  await refused({ target: SOURCE }, {}, /skillFolder/);
  writeJson(h.providersFile, { fakedriver: { cli: "fake cli; rm", loginCheck: "true", instructionFile: "/a", skillFolder: "/b" } });
  await refused({ target: SOURCE }, {}, /cli/);
  writeJson(h.providersFile, { fakedriver: { cli: "fakecli", loginCheck: "true", instructionFile: "/a", skillFolder: "/b", passEnv: ["A=B"] } });
  await refused({ target: SOURCE }, {}, /passEnv/);
  writeFileSync(h.providersFile, "{not json");
  await refused({ target: SOURCE }, {}, /providers\.json/);
  rmSync(h.providersFile);
  await refused({ target: SOURCE }, {}, /providers\.json.*(not found|does not exist|missing)/i);
  assert.deepEqual(boatCalls(h.boatRoot), []);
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
