import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { containerDir, dockerCalls, failDocker } from "./fakes.mjs";
import { collect, entries, harness, plugin, readJson, SOURCE, until, writeJson } from "./harness.mjs";

const alive = pid => { try { return !/\) Z /.test(readFileSync("/proc/" + pid + "/stat", "utf8")); } catch { return false; } };
const relayPid = (h, id) => readJson(join(h.data, "runs", id, "relay.pid")).pid;
const volumes = h => existsSync(join(h.dockerRoot, "volumes.json")) ? Object.keys(readJson(join(h.dockerRoot, "volumes.json"))) : [];
const stop = (h, id, env) => h.command("local-sandbox.stop", { sandbox: id }, {}, env);
const leases = (h, id) => join(h.data, "leases", id + ".json");
const containers = h => entries(join(h.dockerRoot, "containers"));

/** Whether nothing of the sandbox runs or holds data: no container, volume, data folder, lease, lock or relay. */
function assertGone(h, id, what = "") {
  assert.equal(existsSync(containerDir(h.dockerRoot, id)), false, what + " container");
  assert.equal(volumes(h).some(name => name.includes(id)), false, what + " volume");
  assert.equal(existsSync(join(h.data, "runs", id)), false, what + " data folder");
  assert.equal(existsSync(leases(h, id)), false, what + " lease");
  assert.deepEqual(entries(join(h.data, "locks")).filter(name => name.includes(id)), [], what + " locks");
}

/** Whether nothing at all is kept for the sandbox: neither the above, nor its provider instance, nor its record. */
async function assertNothingKept(h, id, what = "") {
  assertGone(h, id, what);
  assert.equal(Object.hasOwn(h.instances(), "sandbox-" + id), false, what + " provider instance");
  assert.equal(existsSync(h.recordFile(id)), false, what + " run record");
  assert.equal((await h.command("local-sandbox.list")).output.some(run => run.sandbox === id), false, what + " listed");
}

/** A live provider process of the sandbox, as T3 keeps one for a session. */
async function provider(h, id) {
  const child = spawn(process.execPath, [join(plugin, "bin", "sandbox-provider.mjs"), "--serve"], { cwd: h.home, env: { ...h.env, T3_SANDBOX_RUN: id }, stdio: ["pipe", "ignore", "ignore"] });
  child.stdin.on("error", () => {});
  const done = new Promise(resolvePromise => child.on("close", resolvePromise));
  h.closers.push(() => { child.kill("SIGKILL"); return done; });
  await until("the provider starts", () => existsSync(join(containerDir(h.dockerRoot, id), "home", "cli.log")));
  return { child, done };
}

/** What `stop` says about a sandbox this machine has no record of. */
const NOT_LISTED = id => new RegExp("^No sandbox " + id + " exists on this machine\\. .*finished is no longer listed$");

// stop and list ----------------------------------------------------------------------------------------------------

test("stop deletes everything of the sandbox, its instance and its record too, and leaves another sandbox alone; a second stop says it is no longer listed", async t => {
  const h = await harness(t);
  const [id, other] = [await h.start(), await h.start()];
  writeJson(join(h.dockerRoot, "volumes.json"), { ["v-" + id]: { "t3-bridge.local-sandbox": id }, ["v-" + other]: { "t3-bridge.local-sandbox": other }, unrelated: {} });
  h.t3.bind("sandbox-" + id, "session-1", ["thread-1", "thread-2"]);
  h.t3.bind("sandbox-" + id, "session-old", ["thread-3"], "stopped");
  h.t3.bind("sandbox-" + other, "session-2", ["thread-9"]);
  const running = await provider(h, id);
  const relay = relayPid(h, id), kept = h.instances()["sandbox-" + other];
  const response = await stop(h, id);
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(response.output, { sandbox: id, state: "deleted" });
  await assertNothingKept(h, id);
  await running.done;
  assert.equal(alive(relay), false, "the relay ended");
  const detached = h.t3.rpcs.filter(call => call.tag === "orchestration.dispatchCommand").map(({ payload }) => [payload.type, payload.threadId, payload.providerSessionId]);
  assert.deepEqual(detached.sort(), [["provider-session.detach", "thread-1", "session-1"], ["provider-session.detach", "thread-2", "session-1"]]);

  // The other sandbox still runs: its container, instance, relay, lease and volume are as they were.
  assert.ok(alive(readJson(join(containerDir(h.dockerRoot, other), "container.json")).pid));
  assert.deepEqual(h.instances()["sandbox-" + other], kept);
  assert.ok(alive(relayPid(h, other)) && existsSync(leases(h, other)));
  assert.deepEqual(volumes(h), ["v-" + other, "unrelated"]);
  await provider(h, other);

  const calls = dockerCalls(h.dockerRoot).length;
  const again = await stop(h, id);
  assert.equal(again.ok, false);
  assert.match(again.error.message, NOT_LISTED(id));
  assert.equal(dockerCalls(h.dockerRoot).length, calls, "a released sandbox asks the engine nothing");
  const list = (await h.command("local-sandbox.list")).output;
  assert.deepEqual(list.map(run => [run.sandbox, run.state, run.providerInstanceId, run.model, run.created]),
    [[other, "active", "sandbox-" + other, "model-a", h.record(other).created]]);
  assert.equal(Date.parse(list[0].deadline) / 1000, readJson(leases(h, other)).deadline);
  assert.match((await stop(h, "sb_unknown123")).error.message, NOT_LISTED("sb_unknown123"));
  assert.equal(entries(join(h.data, "locks")).length, 0, "no lock is taken for an unknown sandbox");
  assert.match((await h.command("local-sandbox.stop", {})).error.message, /"sandbox"/);
});

test("stop reports an engine error, and a second stop finishes what is left", async t => {
  const h = await harness(t);
  const id = await h.start();
  failDocker(h.dockerRoot, [{ cmd: "rm", stderr: "Error response from daemon: removal failed" }]);
  const first = await stop(h, id);
  assert.equal(first.ok, false);
  assert.match(first.error.message, /not fully released.*removal failed.*Run local-sandbox\.stop again/);
  assert.equal(h.record(id).state, "ended");
  assert.equal(h.instances()["sandbox-" + id].enabled, false);
  const [listed] = (await h.command("local-sandbox.list")).output;
  assert.deepEqual([listed.sandbox, listed.state, listed.problems.length], [id, "ended", 1]);
  const second = await stop(h, id);
  assert.deepEqual(second.output, { sandbox: id, state: "deleted" }, JSON.stringify(second));
  await assertNothingKept(h, id);
});

test("two stops of one sandbox at the same time: one releases it, the other says it is no longer listed", async t => {
  const h = await harness(t);
  const id = await h.start();
  const [done, late] = (await Promise.all([stop(h, id), stop(h, id)])).sort((a, b) => Number(b.ok) - Number(a.ok));
  assert.deepEqual(done.output, { sandbox: id, state: "deleted" }, JSON.stringify(done));
  assert.match(late.error.message, NOT_LISTED(id));
  await assertNothingKept(h, id);
});

test("a sandbox stopped while start waits for T3 is not kept, and that start fails without a cleanup problem", async t => {
  const h = await harness(t);
  h.t3.rowOf = { installed: false, status: "error", message: "Not found" };
  const starting = h.command("local-sandbox.start", { target: SOURCE }, {}, { LOCAL_SANDBOX_READY_WAIT_MS: "3000" });
  const id = await until("the instance is registered", () => Object.keys(h.instances()).find(key => key.startsWith("sandbox-"))?.slice("sandbox-".length));
  assert.equal((await stop(h, id)).output?.state, "deleted");
  const response = await starting;
  assert.equal(response.ok, false);
  assert.equal(response.stderr, "");
  await assertNothingKept(h, id);
});

test("with T3 unreachable stop still removes the container and reports an error, and a later stop finishes", async t => {
  const h = await harness(t);
  const id = await h.start();
  h.t3.bind("sandbox-" + id, "session-1", ["thread-1"]);
  await h.t3.close();
  const first = await stop(h, id);
  assert.equal(first.ok, false);
  assert.match(first.error.message, /T3 at 127\.0\.0\.1:\d+ cannot be reached/);
  assertGone(h, id);
  assert.equal(h.record(id).state, "ended");
  await h.t3.restart();
  const second = await stop(h, id);
  assert.equal(second.output?.state, "deleted", JSON.stringify(second));
  await assertNothingKept(h, id);
  assert.deepEqual(h.t3.bindings("sandbox-" + id), []);
});

test("disable returns at once and a detached release then stops every sandbox", async t => {
  const h = await harness(t);
  const cli = args => collect(process.execPath, [resolve("dist/cli.js"), ...args], { env: h.env });
  assert.equal((await cli(["install"])).code, 0);
  writeJson(join(h.bridge, "config.json"), { plugins: { "local-sandbox": { t3Port: h.t3.port } } });
  writeJson(join(h.bridge, "targets.json"), { skillFolders: ["~/.agentrc/skills"], instructionFiles: ["~/.agentrc/INSTRUCTIONS.md"], providerCommands: { fakedriver: "fakecli" } });
  assert.equal((await cli(["enable", "local-sandbox"])).code, 0);
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const started = await cli(["call", "local-sandbox.start", JSON.stringify({ target: SOURCE })]);
    assert.equal(started.code, 0, started.stderr);
    ids.push(JSON.parse(started.stdout).sandbox);
  }
  assert.equal(h.instances()["sandbox-" + ids[0]].config.binaryPath, join(h.bridge, "plugins", "local-sandbox", "bin", "sandbox-provider.mjs"));
  const disabled = await cli(["disable", "local-sandbox"]);
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.equal(existsSync(join(h.bridge, "plugins", "local-sandbox")), false);
  await until("both sandboxes are released", () => ids.every(id => !existsSync(h.recordFile(id))));
  for (const id of ids) {
    await assertNothingKept(h, id);
    await until("the release is logged", () => readFileSync(join(h.data, "release.log"), "utf8").includes(id + " deleted"));
    assert.match(readFileSync(join(h.data, "release.log"), "utf8"), new RegExp(id + " deleted"));
  }
});

test("the disabled hook removes the usage source from T3's settings and nothing else, with and without a sandbox to stop", async t => {
  const h = await harness(t);
  const entry = { kind: "http", label: "Local sandboxes", url: "http://127.0.0.1:37731/usage", enabled: true };
  const hook = async () => {
    const result = await collect(process.execPath, [join(plugin, "bin", "local-sandbox-disabled.mjs")], { env: h.env, input: "{}\n" });
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout).output.releasing;
  };
  const before = { ...readJson(h.settingsPath), usageLimitSources: { other: { ...entry, label: "Other" } } };
  const add = () => { const settings = readJson(h.settingsPath); writeJson(h.settingsPath, { ...settings, usageLimitSources: { ...before.usageLimitSources, "local-sandbox": entry } }); };
  add();
  assert.deepEqual(await hook(), []);
  assert.deepEqual(readJson(h.settingsPath), before);
  const id = await h.start();
  add();
  assert.deepEqual(await hook(), [id]);
  assert.deepEqual(readJson(h.settingsPath).usageLimitSources, before.usageLimitSources, "gone when the hook returns");
  await until("the sandbox is released", () => !existsSync(h.recordFile(id)));
  assert.deepEqual(readJson(h.settingsPath), before);
});

test("the disabled hook stops the sandboxes also when it cannot change T3's settings", async t => {
  const h = await harness(t);
  const id = await h.start();
  writeJson(h.settingsPath, { ...readJson(h.settingsPath), usageLimitSources: [] });
  const result = await collect(process.execPath, [join(plugin, "bin", "local-sandbox-disabled.mjs")], { env: h.env, input: "{}\n" });
  assert.deepEqual(JSON.parse(result.stdout).output.releasing, [id]);
  assert.match(result.stderr, /^Warning: the usage source was not removed: .*usageLimitSources must be an object\n$/);
  await until("the sandbox is released", () => !existsSync(h.recordFile(id)));
});

// The reaper -------------------------------------------------------------------------------------------------------

const reap = h => collect(process.execPath, [join(plugin, "bin", "sandbox-reaper.mjs")], { env: h.env });

test("the reaper releases a sandbox whose deadline passed, whose lease is missing or whose container is not running, and an unknown container; it leaves the rest", async t => {
  const h = await harness(t);
  const [expired, unleased, killed, healthy] = [await h.start(), await h.start(), await h.start(), await h.start()];
  const pid = id => readJson(join(containerDir(h.dockerRoot, id), "container.json")).pid;
  const now = Math.floor(Date.now() / 1000);
  writeJson(leases(h, expired), { createdAt: now - 3600, deadline: now - 1 });
  rmSync(leases(h, unleased));
  process.kill(pid(killed), "SIGKILL");
  // A container with the label but without a record, and one of something else.
  const unknown = "sb_norecord00", kept = readJson(join(containerDir(h.dockerRoot, healthy), "container.json"));
  for (const [name, labels] of [["t3-sandbox-" + unknown, { "t3-bridge.local-sandbox": unknown }], ["unrelated", {}]]) {
    mkdirSync(join(h.dockerRoot, "containers", name), { recursive: true });
    writeJson(join(h.dockerRoot, "containers", name, "container.json"), { ...kept, pid: undefined, labels });
  }
  // A run that start is still creating: its container was made but does not run yet. Another whose start never went on.
  const [starting, stuck] = ["sb_starting00", "sb_stuck00000"];
  for (const [id, deadline] of [[starting, now + 3000], [stuck, now - 5]]) {
    writeJson(join(h.data, "runs", id + ".json"), { ...h.record(healthy), sandbox: id, instance: "sandbox-" + id, state: "starting" });
    writeJson(leases(h, id), { createdAt: now - 60, deadline });
    mkdirSync(join(h.dockerRoot, "containers", "t3-sandbox-" + id), { recursive: true });
    writeJson(join(containerDir(h.dockerRoot, id), "container.json"), { ...kept, pid: undefined, labels: { "t3-bridge.local-sandbox": id } });
  }
  const result = await reap(h);
  assert.equal(result.code, 0, result.stderr);
  for (const [id, why] of [[expired, /lease has expired/], [unleased, /lease record is missing/], [killed, /container is not running/], [stuck, /lease has expired/]]) {
    await assertNothingKept(h, id, id);
    const lines = result.stdout.toString("utf8").split("\n").filter(line => line.includes(id));
    assert.equal(lines.length, 1, "one line for each sandbox: " + lines.join(" / "));
    assert.match(lines[0], why);
  }
  assert.deepEqual(containers(h).sort(), ["t3-sandbox-" + healthy, "t3-sandbox-" + starting, "unrelated"].sort());
  assert.equal(h.record(healthy).state, "active");
  assert.equal(h.record(starting).state, "starting");
  assert.ok(alive(pid(healthy)) && existsSync(leases(h, healthy)) && existsSync(leases(h, starting)));
  assert.equal(h.instances()["sandbox-" + healthy].enabled, true);
  assert.equal((await reap(h)).stdout.length, 0, "a second run has nothing to do");
});

test("the reaper finishes a release that failed, skips one that is under way, and changes nothing while the engine is down", async t => {
  const h = await harness(t);
  const [failed, held] = [await h.start(), await h.start()];
  failDocker(h.dockerRoot, [{ cmd: "rm" }]);
  assert.equal((await stop(h, failed)).ok, false);
  writeFileSync(join(h.dockerRoot, "down"), "");
  rmSync(leases(h, held));
  const down = await reap(h);
  assert.notEqual(down.code, 0);
  assert.match(down.stderr, /daemon/);
  assert.equal(h.record(held).state, "active");
  rmSync(join(h.dockerRoot, "down"));
  // `held` is being released by a live process: this test.
  const stat = readFileSync("/proc/self/stat", "utf8");
  writeJson(join(h.data, "locks", held + ".release"), { pid: process.pid, start: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]), boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), purpose: "test" });
  const beside = await reap(h);
  assert.deepEqual([beside.code, beside.stderr], [0, ""], "a release under way elsewhere is no failure");
  await assertNothingKept(h, failed);
  assert.equal(h.record(held).state, "active");
  rmSync(join(h.data, "locks", held + ".release"));
  await reap(h);
  await assertNothingKept(h, held);
});
