import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { collect, entries, harness, plugin, prepare, readJson, SOURCE, until, writeJson } from "./harness.mjs";

const environment = id => [{ name: "T3_SANDBOX_RUN", value: id, sensitive: false }];
/** The provider wrapper of the plugin's copy in the bridge home `bridge`. */
const wrapperIn = bridge => join(bridge, "plugins", "local-sandbox", "bin", "sandbox-provider.mjs");
const entry = (id, binaryPath, enabled = false) => ({ driver: "fakedriver", displayName: "Sandbox " + id, enabled, environment: environment(id), config: { binaryPath } });
const reap = h => collect(process.execPath, [join(plugin, "bin", "sandbox-reaper.mjs")], { env: h.env });

/** What a finished run of an earlier version left: its record and folder, and its disabled provider instance. */
const DELETED = "sb_deleted000", ROLLED_BACK = "sb_rolledback", NO_RECORD = "sb_norecord00";
/**
 * Provider instances that look like this plugin's and are not: no variable, another run's variable, no sandbox id,
 * another key, and those of a plugin copy in another bridge home or elsewhere.
 */
const foreign = h => {
  const own = wrapperIn(h.bridge);
  return {
    "sandbox-sb_novariable": { ...entry("sb_novariable", own), environment: [] },
    "sandbox-sb_othervalue": { ...entry("sb_othervalue", own), environment: environment(DELETED) },
    "sandbox-mine": { ...entry("mine", own), environment: environment("mine") },
    other: entry(NO_RECORD, own),
    "sandbox-sb_otherhome0": entry("sb_otherhome0", wrapperIn(join(h.root, "other", ".t3-bridge")), true),
    "sandbox-sb_elsewhere0": entry("sb_elsewhere0", "/x/sandbox-provider.mjs", true),
    "sandbox-sb_nobinary00": { ...entry("sb_nobinary00", own), config: undefined },
  };
};

function plant(h, running) {
  const settings = JSON.parse(readFileSync(h.settingsPath, "utf8"));
  for (const [id, state] of [[DELETED, "deleted"], [ROLLED_BACK, "rolled-back"]]) {
    writeJson(h.recordFile(id), { ...h.record(running), sandbox: id, instance: "sandbox-" + id, state });
    mkdirSync(join(h.data, "runs", id));
    writeFileSync(join(h.data, "runs", id, "relay.log"), "log");
  }
  for (const id of [DELETED, ROLLED_BACK, NO_RECORD]) settings.providerInstances["sandbox-" + id] = entry(id, wrapperIn(h.bridge));
  Object.assign(settings.providerInstances, foreign(h));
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
    settings.providerInstances["sandbox-" + id] = entry(id, wrapperIn(h.bridge), state === "starting");
  }
  // A record that cannot be read is a record: nothing says that its run has finished.
  writeFileSync(h.recordFile("sb_unreadable"), "{");
  settings.providerInstances["sandbox-sb_unreadable"] = entry("sb_unreadable", wrapperIn(h.bridge), true);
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
  const clean = () => !entries(join(h.data, "runs")).length && Object.keys(h.instances()).sort().join() === ["src", ...Object.keys(foreign(h))].sort().join();
  for (let i = 0; i < 300 && !clean(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(clean(), JSON.stringify([entries(join(h.data, "runs")), Object.keys(h.instances())]));

  const again = await h.start();
  plant(h, again);
  assert.equal((await h.command("local-sandbox.stop", { sandbox: again })).ok, true);
  writeJson(h.recordFile(DELETED), { sandbox: DELETED, state: "deleted" });
  assert.deepEqual(hook(), { releasing: [] });
  assert.ok(clean(), "without a sandbox to stop, the hook does it itself");
});

// Bridge homes -----------------------------------------------------------------------------------------------------

/** Installs t3-bridge in the bridge home `bridge` of the harness's machine and T3, and enables this plugin there. */
async function bridgeHome(h, bridge) {
  const env = { ...h.env, T3_BRIDGE_HOME: bridge }, agent = join(h.home, "agent-of-" + basename(bridge));
  const cli = async (args, code = 0) => {
    const result = await collect(process.execPath, [resolve("dist/cli.js"), ...args], { env });
    assert.equal(result.code, code, args.join(" ") + ": " + result.stderr);
    return result.stdout.toString("utf8");
  };
  await cli(["install"]);
  writeJson(join(bridge, "config.json"), { plugins: { "local-sandbox": { t3Port: h.t3.port } } });
  writeJson(join(bridge, "targets.json"), { skillFolders: [join(agent, "skills")], instructionFiles: [join(agent, "INSTRUCTIONS.md")], providerCommands: { fakedriver: "fakecli" } });
  await cli(["enable", "local-sandbox"]);
  const data = join(bridge, "data", "local-sandbox");
  prepare({ ...h, data });
  return {
    cli, data, env,
    start: async () => JSON.parse(await cli(["call", "local-sandbox.start", JSON.stringify({ target: SOURCE })])).sandbox,
    stop: (id, code) => cli(["call", "local-sandbox.stop", JSON.stringify({ sandbox: id })], code),
    reap: () => collect(process.execPath, [join(bridge, "plugins", "local-sandbox", "bin", "sandbox-reaper.mjs")], { env }),
  };
}

test("start, stop, the reaper and disable in a second bridge home with the same T3 leave the first one's entries alone", async t => {
  const h = await harness(t);
  const first = await bridgeHome(h, h.bridge), second = await bridgeHome(h, join(h.root, "second"));
  const running = await first.start();
  // An entry of the first bridge home without a record is a leftover too, but not the second one's.
  const settings = readJson(h.settingsPath);
  settings.providerInstances["sandbox-" + NO_RECORD] = entry(NO_RECORD, wrapperIn(h.bridge));
  writeJson(h.settingsPath, settings);
  const [kept, record] = [JSON.stringify(h.instances()), readFileSync(h.recordFile(running), "utf8")];
  const assertKept = what => {
    const now = h.instances();
    if (extra) delete now["sandbox-" + extra];
    assert.equal(JSON.stringify(now), kept, what);
    assert.equal(readFileSync(h.recordFile(running), "utf8"), record, what);
  };
  let extra = await second.start();
  assert.equal(h.instances()["sandbox-" + extra].config.binaryPath, wrapperIn(join(h.root, "second")));
  assertKept("start");
  assert.equal((await second.reap()).stderr, "");
  assert.ok(h.instances()["sandbox-" + extra], "its own running sandbox stays");
  assertKept("reaper");
  await second.stop(extra);
  assert.equal(Object.hasOwn(h.instances(), "sandbox-" + extra), false);
  assertKept("stop");
  extra = await second.start();
  await second.cli(["disable", "local-sandbox"]);
  await until("the second bridge home's sandbox is released", () => !Object.hasOwn(h.instances(), "sandbox-" + extra) && !entries(join(second.data, "runs")).length);
  assertKept("disable with a sandbox to stop");
  await second.cli(["enable", "local-sandbox"]);
  await second.cli(["disable", "local-sandbox"]);
  assertKept("disable without one");

  await first.stop("sb_unknown123", 1);
  assert.deepEqual(Object.keys(h.instances()).sort(), ["sandbox-" + running, "src"], "the first bridge home removes its own leftover");
});

test("an entry the enabled copy wrote is recognised as this bridge home's, also when a link leads to that home", async t => {
  const h = await harness(t);
  mkdirSync(join(h.root, "real", "folder"), { recursive: true });
  symlinkSync(join(h.root, "real"), join(h.root, "link"));
  const linked = await bridgeHome(h, join(h.root, "link", "folder", "bridge"));
  const id = await linked.start();
  assert.equal(h.instances()["sandbox-" + id].config.binaryPath, wrapperIn(join(h.root, "real", "folder", "bridge")));
  // Its record goes without its entry.
  const { pid } = readJson(join(linked.data, "runs", id, "relay.pid"));
  process.kill(pid, "SIGKILL");
  rmSync(join(linked.data, "runs", id + ".json"));
  await linked.stop("sb_unknown123", 1);
  assert.deepEqual(Object.keys(h.instances()), ["src"]);
});
