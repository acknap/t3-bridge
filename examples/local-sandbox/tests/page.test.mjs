// The status page: the file page/status.json in the plugin's data, and page/page.html, which shows it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collect, harness, MEMINFO, plugin, readJson, SOURCE, until, writeJson } from "./harness.mjs";

const folder = h => join(h.data, "page");
const statusFile = h => join(folder(h), "status.json");
const lease = (h, id) => join(h.data, "leases", id + ".json");
const write = (h, args = [], env = {}) => collect(process.execPath, [join(plugin, "bin", "write-status.mjs"), ...args], { env: { ...h.env, ...env } });
const threads = (h, rows) => writeJson(join(h.t3Root, "threads.json"), rows);

/** A run as `start` records it, without its container. */
function addRun(h, id, { state = "active", model = "model-a", created = "2030-01-02T03:04:05Z", deadline = 1_893_557_045 } = {}) {
  writeJson(h.recordFile(id), { version: 1, sandbox: id, instance: "sandbox-" + id, model, settingsPath: h.settingsPath, state, created });
  if (deadline !== null) writeJson(lease(h, id), { createdAt: deadline - 3600, deadline });
}

async function written(h, args, env) {
  const result = await write(h, args, env);
  assert.deepEqual([result.code, result.stdout.length, result.stderr], [0, 0, ""]);
  return readJson(statusFile(h));
}

// The file ---------------------------------------------------------------------------------------------------------

test("without a sandbox the status file holds this machine's figures and an empty list", async t => {
  const h = await harness(t);
  writeFileSync(join(h.dockerRoot, "root-dir"), h.root);
  const before = Date.now();
  const { written: at, ...rest } = await written(h);
  assert.ok(Date.parse(at) >= before - 1000 && Date.parse(at) <= Date.now(), at);
  const { disk } = (await h.command("local-sandbox.status")).output;
  assert.ok(Math.abs(rest.disk.freeMiB - disk.freeMiB) < 200);
  assert.deepEqual({ ...rest, disk: { ...rest.disk, freeMiB: 0 } }, {
    version: 1, memory: { totalMiB: Math.round(MEMINFO.MemTotal / 1024), availableMiB: Math.round(MEMINFO.MemAvailable / 1024) },
    disk: { totalMiB: disk.totalMiB, freeMiB: 0 }, load1: 1.25, cpus: cpus().length, sandboxes: [],
  });
});

test("each sandbox is listed with its model, state, times and the title and status of its thread", async t => {
  const h = await harness(t);
  addRun(h, "sb_aaaaaaaaaa");
  addRun(h, "sb_bbbbbbbbbb", { state: "starting", model: "model-b", created: "2030-01-02T03:14:05Z", deadline: 1_893_557_645 });
  addRun(h, "sb_cccccccccc", { state: "ended", deadline: null });
  addRun(h, "sb_dddddddddd");
  addRun(h, "sb_eeeeeeeeee", { state: "deleted" });
  h.t3.bind("sandbox-sb_aaaaaaaaaa", "session-1", ["thread-1"]);
  h.t3.bind("sandbox-sb_dddddddddd", "session-2", ["thread-2", "thread-3"], "stopped");
  h.t3.bind("src", "session-3", ["thread-9"]);
  threads(h, { "thread-1": { status: "completed", title: "First <task>" }, "thread-2": { status: "idle", title: "Second" }, "thread-3": { status: "running", title: "Third" }, "thread-9": "running" });
  assert.deepEqual((await written(h)).sandboxes, [
    { sandbox: "sb_aaaaaaaaaa", model: "model-a", state: "active", created: "2030-01-02T03:04:05Z", deadline: 1_893_557_045, thread: { title: "First <task>", working: false } },
    { sandbox: "sb_bbbbbbbbbb", model: "model-b", state: "starting", created: "2030-01-02T03:14:05Z", deadline: 1_893_557_645, thread: null },
    { sandbox: "sb_cccccccccc", model: "model-a", state: "ended", created: "2030-01-02T03:04:05Z", deadline: null, thread: null },
    { sandbox: "sb_dddddddddd", model: "model-a", state: "active", created: "2030-01-02T03:04:05Z", deadline: 1_893_557_045, thread: { title: "Third", working: true } },
  ]);
  threads(h, { "thread-1": { status: "running", title: "Renamed" } });
  const { sandboxes } = await written(h);
  assert.deepEqual(sandboxes[0].thread, { title: "Renamed", working: true });
  assert.deepEqual(sandboxes[3].thread, { title: null, working: null }, "a thread is bound, and T3 says nothing about it");
});

test("the status file is private, is replaced and never written in place, and --out puts it elsewhere", async t => {
  const h = await harness(t);
  await written(h);
  assert.deepEqual([statSync(statusFile(h)).mode & 0o777, statSync(folder(h)).mode & 0o777], [0o600, 0o700]);
  const { ino } = statSync(statusFile(h));
  await written(h);
  assert.notEqual(statSync(statusFile(h)).ino, ino);
  assert.deepEqual(readdirSync(folder(h)), ["status.json"], "no temporary file is left");
  rmSync(folder(h), { recursive: true });
  const elsewhere = join(h.root, "elsewhere");
  mkdirSync(elsewhere);
  assert.equal((await write(h, ["--out", elsewhere])).code, 0);
  assert.equal(readJson(join(elsewhere, "status.json")).version, 1);
  assert.equal(existsSync(folder(h)), false, "the bridge home is only read");
  assert.equal((await write(h, ["--other"])).code, 2);
});

test("a figure that cannot be read is null and the rest is written", async t => {
  const h = await harness(t);
  addRun(h, "sb_aaaaaaaaaa");
  h.t3.bind("sandbox-sb_aaaaaaaaaa", "session-1", ["thread-1"]);
  threads(h, { "thread-1": "running" });
  writeFileSync(join(h.dockerRoot, "down"), "");
  const noDocker = await written(h);
  assert.equal(noDocker.disk, null);
  assert.equal(noDocker.load1, 1.25);
  assert.deepEqual(noDocker.sandboxes[0].thread, { title: "Title of thread-1", working: true });
  rmSync(join(h.dockerRoot, "down"));
  rmSync(join(h.hostRoot, "proc"), { recursive: true });
  rmSync(h.t3.dbPath);
  const status = await written(h);
  assert.deepEqual([status.memory, status.load1, status.cpus, status.sandboxes.length, status.sandboxes[0].thread], [null, null, cpus().length, 1, null]);
  assert.ok(status.disk.totalMiB > 0);
});

// When it is written -------------------------------------------------------------------------------------------------

const reap = h => collect(process.execPath, [join(plugin, "bin", "sandbox-reaper.mjs")], { env: h.env });
const listed = h => { try { return readJson(statusFile(h)).sandboxes.map(row => row.sandbox); } catch { return null; } };
const old = "2020-01-01T00:00:00Z";
const age = h => writeJson(statusFile(h), { ...readJson(statusFile(h)), written: old });

test("a start puts its sandbox into the status file, and a stop takes it out", async t => {
  const h = await harness(t);
  const id = await h.start();
  await until("the start is in the file", () => listed(h)?.includes(id));
  const [row] = readJson(statusFile(h)).sandboxes;
  assert.deepEqual(row, { sandbox: id, model: "model-a", state: "active", created: h.record(id).created, deadline: readJson(lease(h, id)).deadline, thread: null });
  assert.equal((await h.command("local-sandbox.stop", { sandbox: id })).ok, true);
  await until("the stop is in the file", () => listed(h)?.length === 0);
});

test("a start that fails leaves no sandbox in the file", async t => {
  const h = await harness(t);
  h.t3.rowOf = { status: "error", auth: { status: "unauthenticated" }, message: "Not logged in." };
  assert.equal((await h.command("local-sandbox.start", { target: SOURCE })).ok, false);
  await until("the file is written", () => existsSync(statusFile(h)));
  assert.deepEqual(listed(h), []);
});

test("neither start nor stop waits for the status file", async t => {
  const h = await harness(t);
  const id = await h.start(), other = await h.start();
  await until("both starts are in the file", () => listed(h)?.length === 2);
  h.t3.bind("sandbox-" + other, "session-1", ["thread-1"]);
  threads(h, { "thread-1": { status: "running", answerAfterMs: 4000 } });
  assert.equal((await h.command("local-sandbox.stop", { sandbox: id })).ok, true);
  assert.deepEqual(listed(h).sort(), [id, other].sort(), "stop has answered, and the file is not written yet");
  await until("the stop is in the file", () => listed(h).length === 1);
  assert.deepEqual(readJson(statusFile(h)).sandboxes[0].thread, { title: "Title of thread-1", working: true });
});

test("each run of the reaper writes the file, after its releases and also while the engine is down", async t => {
  const h = await harness(t);
  await written(h);
  age(h);
  assert.equal((await reap(h)).code, 0);
  assert.notEqual(readJson(statusFile(h)).written, old);
  addRun(h, "sb_aaaaaaaaaa", { deadline: 1000 });
  addRun(h, "sb_bbbbbbbbbb", { state: "starting", deadline: 4_000_000_000 });
  const released = await reap(h);
  assert.deepEqual([released.code, released.stderr], [0, ""]);
  assert.match(released.stdout.toString(), /^sb_aaaaaaaaaa released: .*\n$/);
  assert.deepEqual(listed(h), ["sb_bbbbbbbbbb"]);
  age(h);
  writeFileSync(join(h.dockerRoot, "down"), "");
  const down = await reap(h);
  assert.notEqual(down.code, 0);
  assert.match(down.stderr, /daemon/);
  assert.notEqual(readJson(statusFile(h)).written, old);
});

test("an error while writing the file changes neither start, stop nor the reaper", async t => {
  const h = await harness(t);
  writeFileSync(folder(h), "not a folder");
  assert.notEqual((await write(h)).code, 0);
  const started = await h.command("local-sandbox.start", { target: SOURCE });
  assert.deepEqual([started.code, started.ok, started.stderr], [0, true, ""], JSON.stringify(started));
  const reaped = await reap(h);
  assert.deepEqual([reaped.code, reaped.stdout.length, reaped.stderr], [0, 0, ""]);
  const stopped = await h.command("local-sandbox.stop", { sandbox: started.output.sandbox });
  assert.deepEqual([stopped.code, stopped.stderr, stopped.output], [0, "", { sandbox: started.output.sandbox, state: "deleted" }]);
});
