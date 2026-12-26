// The usage source: the config key, the response T3 reads, the service that serves it and its entry in T3's settings.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfig } from "../lib/config.mjs";
import { removeUsageSource, setUsageSource } from "../lib/settings.mjs";
import { usageResponse } from "../lib/usage.mjs";
import { plugin, readJson, until, writeJson } from "./harness.mjs";

const NOW = Date.UTC(2030, 0, 2, 3, 4, 5) / 1000;

/** A temporary folder that goes with the test. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "lsb-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Plants the run record of `sb_<name>` and, unless `deadline` is null, its lease. */
function plant(home, name, deadline, { state = "active", leaseSeconds = 3600 } = {}) {
  const id = "sb_" + name.padEnd(10, "0"), data = join(home, "data", "local-sandbox");
  writeJson(join(data, "runs", id + ".json"), { version: 1, sandbox: id, instance: "sandbox-" + id, model: "model-a", state, lease: { leaseSeconds, renewBelowSeconds: 900, maxLifetimeSeconds: 43200 } });
  if (deadline !== null) writeJson(join(data, "leases", id + ".json"), { createdAt: NOW - 600, deadline });
  return id;
}

test("usagePort is a TCP port, 37731 by default", () => {
  assert.equal(parseConfig({}).usagePort, 37731);
  assert.equal(parseConfig({ usagePort: 65535 }).usagePort, 65535);
  for (const usagePort of [0, 65536, 1.5]) assert.throws(() => parseConfig({ usagePort }), /usagePort must be a TCP port number/, String(usagePort));
});

test("one account describes one sandbox: its id, model, provider instance and lease", t => {
  const home = folder(t);
  const id = plant(home, "a", NOW + 1800);
  assert.deepEqual(usageResponse(home, NOW), {
    version: 1,
    accounts: [{
      id, label: id + " · model-a", providerInstanceId: "sandbox-" + id,
      windows: [{ id: "lease", kind: "other", label: "Lease", usedPercent: 50, resetsAt: "2030-01-02T03:34:05Z" }],
    }],
  });
});

test("usedPercent is 0 for a fresh or renewed lease, 50 for a half-used one and 100 after the deadline, by the lease length of that run", t => {
  for (const [name, left, leaseSeconds, expected] of [
    ["fresh", 3600, 3600, 0], ["half", 1800, 3600, 50], ["ending", 0, 3600, 100], ["passed", -120, 3600, 100],
    ["longer", 7200, 3600, 0], ["short", 30, 120, 75],
  ]) {
    const home = folder(t);
    plant(home, name, NOW + left, { leaseSeconds });
    assert.equal(usageResponse(home, NOW).accounts[0].windows[0].usedPercent, expected, name);
  }
  // A renewal sets the deadline to leaseSeconds from now, long after the creation of the sandbox.
  const home = folder(t), later = NOW + 5000.25;
  plant(home, "renewed", later + 3600);
  assert.equal(usageResponse(home, later).accounts[0].windows[0].usedPercent, 0);
});

test("only starting and active sandboxes with a lease are listed, the earliest deadline first", t => {
  const home = folder(t);
  assert.equal(JSON.stringify(usageResponse(home, NOW)), '{"version":1,"accounts":[]}', "no data folder");
  for (const state of ["ended", "deleted", "rolled-back"]) plant(home, state.replace("-", ""), NOW + 60, { state });
  plant(home, "nolease", null);
  assert.equal(JSON.stringify(usageResponse(home, NOW)), '{"version":1,"accounts":[]}');
  const late = plant(home, "a", NOW + 3000), early = plant(home, "b", NOW + 100, { state: "starting" });
  assert.deepEqual(usageResponse(home, NOW).accounts.map(account => account.id), [early, late]);
});

// The service ------------------------------------------------------------------------------------------------------

/** A loopback port nothing listens on. */
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer().on("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

/** Starts the service of the plugin in `dir` for the bridge home `home`; `exit` resolves with its exit code and signal. */
function serve(t, home, env = {}, dir = plugin) {
  const child = spawn(process.execPath, [join(dir, "bin", "sandbox-usage.mjs")], {
    cwd: "/", env: { PATH: process.env.PATH, HOME: home, T3_BRIDGE_HOME: home, T3CODE_HOME: join(home, ".t3"), ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const service = { child, out: "", err: "", lines: () => service.out.split("\n").filter(Boolean) };
  child.stdout.on("data", data => { service.out += data; });
  child.stderr.on("data", data => { service.err += data; });
  service.exit = new Promise(resolve => child.on("close", (code, signal) => resolve({ code, signal })));
  t.after(() => { child.kill("SIGKILL"); return service.exit; });
  return service;
}

/** A bridge home whose config names a free usage port. */
async function served(t) {
  const home = folder(t), port = await freePort();
  writeJson(join(home, "config.json"), { plugins: { "local-sandbox": { usagePort: port } } });
  return { home, port, url: "http://127.0.0.1:" + port };
}

const refused = (host, port) => new Promise(resolve => {
  const socket = connect({ host, port }).on("connect", () => { socket.destroy(); resolve(false); }).on("error", error => resolve(error.code === "ECONNREFUSED"));
});

test("the service answers GET /usage with the sandboxes of the moment, 404 for other paths and 405 for other methods, one log line each, on 127.0.0.1 only", async t => {
  const { home, port, url } = await served(t);
  const service = serve(t, home);
  await until("the service listens", () => service.lines().length);
  assert.deepEqual(service.lines(), ["Listening on " + url + "/usage"]);
  const empty = await fetch(url + "/usage");
  assert.deepEqual([empty.status, empty.headers.get("content-type"), await empty.text()], [200, "application/json", '{"version":1,"accounts":[]}']);
  // Read on every request; the deadline has passed, so the answer does not depend on the time of the request.
  plant(home, "a", NOW - 10 ** 9);
  assert.deepEqual(await (await fetch(url + "/usage")).json(), usageResponse(home));
  assert.equal(usageResponse(home).accounts.length, 1);
  assert.equal((await fetch(url + "/other")).status, 404);
  const post = await fetch(url + "/usage", { method: "POST", body: "{}" });
  assert.deepEqual([post.status, post.headers.get("allow")], [405, "GET"]);
  await until("the log lines", () => service.lines().length === 5);
  assert.deepEqual(service.lines().slice(1), ["GET /usage 200", "GET /usage 200", "GET /other 404", "POST /usage 405"]);
  assert.equal(await refused("127.0.0.1", port), false);
  assert.equal(await refused("127.0.0.2", port), true, "another address of this machine");
  service.child.kill("SIGTERM");
  assert.deepEqual(await service.exit, { code: 0, signal: null });
});

test("a second service on the same port fails with a message that names the port", async t => {
  const { home, port } = await served(t);
  const first = serve(t, home);
  await until("the first service listens", () => first.lines().length);
  const second = serve(t, home);
  assert.equal((await second.exit).code, 1);
  assert.match(second.err, new RegExp("^.*127\\.0\\.0\\.1:" + port + ".*usagePort.*\n$"));
  assert.equal(first.child.exitCode, null);
});

test("the service ends by itself once its program is gone, as after disable", async t => {
  const { home } = await served(t);
  const copy = join(home, "plugin");
  cpSync(join(plugin, "bin"), join(copy, "bin"), { recursive: true });
  cpSync(join(plugin, "lib"), join(copy, "lib"), { recursive: true });
  const service = serve(t, home, { LOCAL_SANDBOX_USAGE_WATCH_MS: "100" }, copy);
  await until("the service listens", () => service.lines().length);
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(service.child.exitCode, null, "it runs while its program exists");
  rmSync(copy, { recursive: true });
  assert.deepEqual(await Promise.race([service.exit, new Promise(resolve => setTimeout(resolve, 5000, "still running"))]), { code: 0, signal: null });
});

// The entry in T3's settings ---------------------------------------------------------------------------------------

const ENTRY = port => ({ kind: "http", label: "Local sandboxes", url: "http://127.0.0.1:" + port + "/usage", enabled: true });
const OTHERS = { theme: "dark", nested: { keep: [1, { x: "y" }] }, providerInstances: { src: { driver: "d", enabled: true } } };

/** A temporary T3 home, with `settings` when given, and bridge home for this process. */
function t3(t, settings) {
  const root = folder(t), before = process.env.T3CODE_HOME, path = join(root, "t3", "userdata", "settings.json");
  process.env.T3CODE_HOME = join(root, "t3");
  t.after(() => { if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before; });
  mkdirSync(join(path, ".."), { recursive: true });
  if (settings) writeJson(path, settings);
  return { path, home: join(root, "bridge") };
}

test("setUsageSource adds or updates exactly its own entry and removeUsageSource takes it away again", t => {
  const other = { kind: "http", label: "Other", url: "http://127.0.0.1:1/x", enabled: false };
  const before = { ...OTHERS, usageLimitSources: { other } };
  const { path, home } = t3(t, before);
  chmodSync(path, 0o640);
  setUsageSource(37731, home);
  const added = { ...OTHERS, usageLimitSources: { other, "local-sandbox": ENTRY(37731) } };
  assert.deepEqual(readJson(path), added);
  assert.equal(statSync(path).mode & 0o777, 0o640);
  const { ino } = statSync(path);
  setUsageSource(37731, home);
  assert.equal(statSync(path).ino, ino, "the same entry is not written again");
  setUsageSource(40000, home);
  assert.deepEqual(readJson(path), { ...OTHERS, usageLimitSources: { other, "local-sandbox": ENTRY(40000) } });
  removeUsageSource(home);
  assert.deepEqual(readJson(path), before);
  const removed = statSync(path).ino;
  removeUsageSource(home);
  assert.equal(statSync(path).ino, removed, "nothing to remove, nothing written");
});

test("removeUsageSource leaves the settings as they were before setUsageSource, with an empty usageLimitSources or without one", t => {
  for (const before of [OTHERS, { ...OTHERS, usageLimitSources: {} }]) {
    const { path, home } = t3(t, before);
    for (let round = 0; round < 2; round++) {
      setUsageSource(37731, home);
      setUsageSource(37732, home);
      assert.deepEqual(readJson(path), { ...OTHERS, usageLimitSources: { "local-sandbox": ENTRY(37732) } });
      removeUsageSource(home);
      assert.deepEqual(readJson(path), before);
    }
  }
});

test("without a settings file setUsageSource creates it and removeUsageSource does nothing; settings that are not valid are refused and left alone", t => {
  const { path, home } = t3(t);
  removeUsageSource(home);
  assert.equal(existsSync(path), false);
  setUsageSource(37731, home);
  assert.deepEqual(readJson(path), { usageLimitSources: { "local-sandbox": ENTRY(37731) } });
  writeJson(path, { usageLimitSources: [] });
  assert.throws(() => setUsageSource(37731, home), /usageLimitSources must be an object/);
  assert.deepEqual(readJson(path), { usageLimitSources: [] });
});
