import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { collect, entries, harness, plugin, SOURCE, writeJson } from "./harness.mjs";

const environment = id => [{ name: "T3_SANDBOX_RUN", value: id, sensitive: false }];
const entry = (id, enabled = false) => ({ driver: "fakedriver", displayName: "Sandbox " + id, enabled, environment: environment(id), config: { binaryPath: "/x/sandbox-provider.mjs" } });
const reap = h => collect(process.execPath, [join(plugin, "bin", "sandbox-reaper.mjs")], { env: h.env });

/** What a finished run of an earlier version left: its record and folder, and its disabled provider instance. */
const DELETED = "sb_deleted000", ROLLED_BACK = "sb_rolledback", NO_RECORD = "sb_norecord00";
/** Provider instances that look like this plugin's and are not: no variable, another run's variable, no sandbox id. */
const FOREIGN = {
  "sandbox-sb_novariable": { ...entry("sb_novariable"), environment: [] },
  "sandbox-sb_othervalue": { ...entry("sb_othervalue"), environment: environment(DELETED) },
  "sandbox-mine": { ...entry("mine"), environment: environment("mine") },
  other: { driver: "fakedriver", enabled: false, environment: environment(NO_RECORD) },
};

function plant(h, running) {
  const settings = JSON.parse(readFileSync(h.settingsPath, "utf8"));
  for (const [id, state] of [[DELETED, "deleted"], [ROLLED_BACK, "rolled-back"]]) {
    writeJson(h.recordFile(id), { ...h.record(running), sandbox: id, instance: "sandbox-" + id, state });
    mkdirSync(join(h.data, "runs", id));
    writeFileSync(join(h.data, "runs", id, "relay.log"), "log");
  }
  for (const id of [DELETED, ROLLED_BACK, NO_RECORD]) settings.providerInstances["sandbox-" + id] = entry(id);
  Object.assign(settings.providerInstances, FOREIGN);
  writeJson(h.settingsPath, settings);
}

test("start, stop and the reaper remove the leftovers of finished runs and nothing else", async t => {
  const h = await harness(t);
  const running = await h.start();
  let extra;
  const passes = {
    start: async () => { extra = await h.start(); },
    stop: async () => assert.equal((await h.command("local-sandbox.stop", { sandbox: extra })).ok, true),
    "a stop of a finished run": async () => assert.match((await h.command("local-sandbox.stop", { sandbox: DELETED })).error.message, /^No sandbox sb_deleted000 exists on this machine/),
    reaper: async () => assert.deepEqual({ ...await reap(h), stdout: "" }, { code: 0, stdout: "", stderr: "" }),
  };
  for (const [name, pass] of Object.entries(passes)) {
    plant(h, running);
    const planted = JSON.parse(readFileSync(h.settingsPath, "utf8"));
    const record = readFileSync(h.recordFile(running));
    assert.equal((await h.command("local-sandbox.list")).output.some(run => [DELETED, ROLLED_BACK].includes(run.sandbox)), false, name + ": list shows only what exists");
    await pass();
    const settings = JSON.parse(readFileSync(h.settingsPath, "utf8"));
    for (const id of [DELETED, ROLLED_BACK, NO_RECORD]) {
      assert.equal(Object.hasOwn(settings.providerInstances, "sandbox-" + id), false, name + ": instance of " + id);
      assert.equal(existsSync(h.recordFile(id)) || existsSync(join(h.data, "runs", id)), false, name + ": record of " + id);
      delete planted.providerInstances["sandbox-" + id];
    }
    for (const side of [settings, planted]) delete side.providerInstances["sandbox-" + extra];
    assert.equal(JSON.stringify(settings), JSON.stringify(planted), name + ": everything else in the settings, in the same order");
    assert.deepEqual(readFileSync(h.recordFile(running)), record, name + ": the running sandbox's record");
    assert.ok(existsSync(join(h.data, "runs", running, "relay.pid")) && existsSync(join(h.data, "leases", running + ".json")), name + ": the running sandbox's files");
  }
});

test("a sandbox that is starting or being released keeps its entry and its record", async t => {
  const h = await harness(t);
  const running = await h.start();
  const kept = { sb_starting00: "starting", sb_released00: "ended" };
  const settings = JSON.parse(readFileSync(h.settingsPath, "utf8"));
  for (const [id, state] of Object.entries(kept)) {
    writeJson(h.recordFile(id), { ...h.record(running), sandbox: id, instance: "sandbox-" + id, state });
    settings.providerInstances["sandbox-" + id] = entry(id, state === "starting");
  }
  // A record that cannot be read is a record: nothing says that its run has finished.
  writeFileSync(h.recordFile("sb_unreadable"), "{");
  settings.providerInstances["sandbox-sb_unreadable"] = entry("sb_unreadable", true);
  writeJson(h.settingsPath, settings);
  const before = readFileSync(h.settingsPath, "utf8");
  const response = await h.command("local-sandbox.stop", { sandbox: "sb_unknown123" });
  assert.equal(response.ok, false);
  assert.equal(readFileSync(h.settingsPath, "utf8"), before);
  for (const [id, state] of Object.entries(kept)) assert.equal(h.record(id).state, state);
  assert.ok(existsSync(h.recordFile("sb_unreadable")));
});

test("with nothing to remove the settings file is not written", async t => {
  const h = await harness(t);
  await h.start();
  utimesSync(h.settingsPath, 1_000_000, 1_000_000);
  const before = statSync(h.settingsPath);
  assert.equal((await reap(h)).code, 0);
  const after = statSync(h.settingsPath);
  assert.deepEqual([after.mtimeMs, after.ino], [before.mtimeMs, before.ino]);
});

test("a failure to remove leftovers is reported on stderr and does not fail the command", async t => {
  const h = await harness(t);
  const id = await h.start();
  const settings = readFileSync(h.settingsPath, "utf8");
  writeFileSync(h.settingsPath, "{");
  const response = await h.command("local-sandbox.start", { target: { ...SOURCE, model: "" } });
  assert.match(response.stderr, /^Warning: .*leftovers.*not valid JSON/m);
  assert.match(response.error.message, /target\.model/);
  writeFileSync(h.settingsPath, settings);
  assert.equal(h.record(id).state, "active");
});

test("the disabled hook removes the leftovers, without and with sandboxes to stop", async t => {
  const h = await harness(t);
  const hook = () => {
    const result = spawnSync(process.execPath, [join(plugin, "bin", "local-sandbox-disabled.mjs")], { env: h.env, input: "{}\n", encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).output;
  };
  const id = await h.start();
  plant(h, id);
  assert.deepEqual(hook().releasing, [id]);
  const clean = () => !entries(join(h.data, "runs")).length && Object.keys(h.instances()).sort().join() === ["src", ...Object.keys(FOREIGN)].sort().join();
  for (let i = 0; i < 300 && !clean(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(clean(), JSON.stringify([entries(join(h.data, "runs")), Object.keys(h.instances())]));

  const again = await h.start();
  plant(h, again);
  assert.equal((await h.command("local-sandbox.stop", { sandbox: again })).ok, true);
  writeJson(h.recordFile(DELETED), { sandbox: DELETED, state: "deleted" });
  assert.deepEqual(hook(), { releasing: [] });
  assert.ok(clean(), "without a sandbox to stop, the hook does it itself");
});
