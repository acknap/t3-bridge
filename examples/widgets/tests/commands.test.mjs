import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import test from "node:test";
import { build, main } from "../desktop/t3-widgets.mjs";
import { app, temporary, tree } from "./harness.mjs";
import { schedulers } from "./schedulers.mjs";

const command = resolve("examples/widgets/desktop/t3-widgets.mjs");
const client = { "index.html": "<!doctype html>\n<html>\n<head>\n  <script>1</script>\n</head>\n</html>\n", "assets/a.js": "one" };

/** A computer with the app installed and a home folder of its own, on which the command runs with fake schedulers. */
async function computer(t, platform, { mode, user, limit = 20_000 } = {}) {
  const root = temporary(t), home = join(root, "home földer & <more>");
  mkdirSync(home);
  const { app: path } = await app(root, client);
  const fake = schedulers(root, mode, user);
  const run = async (...args) => {
    const lines = [], warnings = [];
    const code = await main(args, { platform, home, uid: 501, env: { ...fake.env, HOME: home, USERPROFILE: home, USERDOMAIN: "WRONG", USERNAME: "wrong" }, limit, pause: 5, say: line => lines.push(line), warn: line => warnings.push(line) });
    return { code, out: lines.join("\n"), err: warnings.join("\n") };
  };
  const out = join(root, "out");
  return { root, home, own: join(home, ".t3-widgets"), app: path, out, fake, run, install: () => run("install", "--app", path, "--out", out) };
}
/** Everything under a folder with its size and time of change. */
const listing = root => readdirSync(root, { recursive: true }).sort().map(name => { const { size, mtimeMs } = statSync(join(root, name)); return [name, size, mtimeMs]; });
const until = async condition => { for (let count = 0; !condition() && count < 400; count++) await new Promise(done => setTimeout(done, 25)); assert.ok(condition()); };
const version = out => JSON.parse(readFileSync(join(out, ".t3-widgets.json"), "utf8")).appVersion;

test("install keeps a copy of itself and the options it was run with, as full paths", async t => {
  const { own, app: path, out, install } = await computer(t, "linux");
  assert.equal((await install()).code, 0);
  assert.ok(readFileSync(join(own, "t3-widgets.mjs")).equals(readFileSync(command)));
  assert.deepEqual(JSON.parse(readFileSync(join(own, "options.json"), "utf8")), { app: path, out });
});

test("install keeps an --app and an --out given as relative paths, and names no app when none was given", async t => {
  const { root, home, own, app: path, run } = await computer(t, "linux");
  assert.equal((await run("install", "--app", relative(process.cwd(), path), "--out", relative(process.cwd(), join(root, "other")))).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(own, "options.json"), "utf8")), { app: path, out: join(root, "other") });
  const place = join(home, "Applications", "T3 Code.app", "Contents", "Resources");
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, "app.asar"), readFileSync(join(path, "resources", "server.asar")));
  const mac = schedulers(join(root, "mac"), "idle");
  await main(["install"], { platform: "darwin", home, uid: 501, env: { ...mac.env, HOME: home }, limit: 10, pause: 5, say() {}, warn() {} });
  assert.deepEqual(JSON.parse(readFileSync(join(own, "options.json"), "utf8")), { out: join(home, "t3-widgets-frontend") });
});

test("refresh changes nothing after an install, and rebuilds after an update of the app or when index.html is gone", async t => {
  const { root, home, own, out, install } = await computer(t, "linux");
  await install();
  // The copy runs as the background task does: with no option, from another folder, and without a connection to be had.
  const guard = join(root, "guard.mjs"), used = join(root, "network");
  writeFileSync(guard, `import net from "node:net"; import dgram from "node:dgram"; import dns from "node:dns"; import { writeFileSync } from "node:fs";
    const stop = () => { writeFileSync(${JSON.stringify(used)}, ""); throw new Error("network"); };
    net.Socket.prototype.connect = stop; dgram.createSocket = stop; dns.lookup = stop; globalThis.fetch = stop;`);
  const refresh = () => spawnSync(process.execPath, ["--import", guard, join(own, "t3-widgets.mjs"), "refresh"], { cwd: "/", encoding: "utf8", env: { HOME: home, USERPROFILE: home, PATH: "" } });
  const before = [listing(out), listing(own)];
  let result = refresh();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([listing(out), listing(own)], before);

  await app(root, { ...client, "assets/a.js": "two" }, { version: "0.1.19" });
  result = refresh();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(version(out), "0.1.19");
  assert.equal(readFileSync(join(out, "assets/a.js"), "utf8"), "two");
  assert.match(readFileSync(join(out, "t3-widgets.js"), "utf8"), /"installedAppVersion":"0\.1\.19"/);

  rmSync(join(out, "index.html"));
  assert.equal(refresh().status, 0);
  assert.match(readFileSync(join(out, "index.html"), "utf8"), /t3-widgets\.js/);
  rmSync(out, { recursive: true });
  assert.equal(refresh().status, 0);
  assert.ok(existsSync(join(out, "index.html")));
  assert.ok(!existsSync(used));
});

test("a rebuild that stopped half-way is done again by the next refresh", async t => {
  const { root, app: path, out, install, run } = await computer(t, "linux");
  await install();
  await app(root, { ...client, "assets/a.js": "two" }, { version: "0.1.19" });
  assert.throws(() => build({ app: path, out }, { write: (path, content) => { if (path.endsWith("a.js")) throw new Error("the computer was turned off"); writeFileSync(path, content); } }), /turned off/);
  assert.equal((await run("refresh")).code, 0);
  assert.equal(readFileSync(join(out, "assets/a.js"), "utf8"), "two");
  assert.equal(version(out), "0.1.19");
});

test("refresh with nothing installed, and with the app gone, fails with a message", async t => {
  const { app: path, install, run, out } = await computer(t, "linux");
  const none = await run("refresh");
  assert.notEqual(none.code, 0);
  assert.match(none.err, /install/);
  await install();
  const before = listing(out);
  rmSync(path, { recursive: true });
  const gone = await run("refresh");
  assert.notEqual(gone.code, 0);
  assert.match(gone.err, /--app/);
  assert.deepEqual(listing(out), before);
});

test("only install takes options", () => {
  for (const name of ["refresh", "status", "uninstall"]) {
    const result = spawnSync(process.execPath, [command, name, "--out", "x"], { encoding: "utf8", env: { HOME: "/nonexistent", PATH: "" } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--out/);
  }
});

test("on Linux install sets up no task, says so and calls no scheduler", async t => {
  const { fake, install, run } = await computer(t, "linux");
  const { code, out } = await install();
  assert.equal(code, 0);
  assert.match(out, /No background task is set up on Linux/);
  assert.match(out, /View → Use Custom Frontend…/);
  assert.match((await run("status")).out, /Background task: none/);
  assert.equal((await run("uninstall")).code, 0);
  assert.deepEqual(fake.calls(), []);
});

test("Windows: install registers the task for the current user, starts it once through the scheduler and prints that it works", async t => {
  const { own, out, fake, install } = await computer(t, "win32");
  const { code, out: printed } = await install();
  assert.equal(code, 0);
  assert.match(printed, /^Background refresh: works$/m);
  assert.ok(printed.includes(out));
  await until(fake.quiet);
  const { xml, bytes, all } = fake.task();
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]); // UTF-16 with its mark, as the text's first line says
  assert.match(xml, /^\ufeff<\?xml version="1\.0" encoding="UTF-16"\?>/);
  // Without the user in the trigger itself, Windows refuses the task to a user who is no administrator.
  assert.deepEqual(all("LogonTrigger > UserId"), ["place\\user"]);
  assert.deepEqual(all("Principal > UserId"), ["place\\user"]);
  assert.deepEqual(all("LogonTrigger > Repetition"), []);
  assert.deepEqual(all("LogonType"), ["InteractiveToken"]);
  assert.deepEqual(all("RunLevel"), ["LeastPrivilege"]);
  assert.deepEqual(all("TimeTrigger > Repetition > Interval"), ["PT30M"]);
  assert.deepEqual(all("Duration"), []); // without an end
  assert.ok(new Date(all("TimeTrigger > StartBoundary")[0]) < new Date());
  for (const [name, value] of Object.entries({ StartWhenAvailable: "true", DisallowStartIfOnBatteries: "false", StopIfGoingOnBatteries: "false", MultipleInstancesPolicy: "IgnoreNew", ExecutionTimeLimit: "PT10M" })) assert.deepEqual(all("Settings > " + name), [value], name);
  assert.match(xml, /home földer &amp; &lt;more&gt;/);
  assert.deepEqual(all("Exec > Command"), ["wscript.exe"]);
  assert.equal(all("Exec > Arguments")[0], ["//B //Nologo //E:JScript", ...[join(own, "run-hidden.js"), process.execPath, join(own, "t3-widgets.mjs"), "refresh"].map(part => '"' + part + '"')].join(" "));
  const calls = fake.calls();
  assert.deepEqual(calls.filter(([name]) => name === "schtasks").map(([, action, ...rest]) => [action, rest.slice(0, 2)]), [["/Create", ["/F", "/TN"]], ["/Run", ["/TN", "T3 Widgets"]]]);
  assert.deepEqual(calls.find(([, action]) => action === "/Create").slice(1), ["/Create", "/F", "/TN", "T3 Widgets", "/XML", join(own, "task.xml")]);
  assert.deepEqual(calls.filter(([name]) => name === "run"), [["run", 0, true]]); // 0: no window
  assert.deepEqual(readdirSync(own).sort(), ["options.json", "run-hidden.js", "t3-widgets.mjs"]);
  assert.deepEqual([...readFileSync(join(own, "run-hidden.js")).subarray(0, 2)], [0xff, 0xfe]);
  assert.doesNotMatch(readFileSync(command, "utf8"), /powershell|detached/i);
});

test("Windows: a user whose name whoami cannot print in plain letters is named by the SID", async t => {
  const { fake, install } = await computer(t, "win32", { user: "place\\jürgen" });
  assert.match((await install()).out, /^Background refresh: works$/m);
  await until(fake.quiet);
  for (const place of ["LogonTrigger > UserId", "Principal > UserId"]) assert.deepEqual(fake.task().all(place), ["S-1-5-21-1-2-3-1001"]);
});

test("macOS: install writes, loads and starts a launch agent and prints that it works", async t => {
  const { home, own, fake, install } = await computer(t, "darwin");
  const { code, out } = await install();
  assert.equal(code, 0);
  assert.match(out, /^Background refresh: works$/m);
  const folder = join(home, "Library", "LaunchAgents"), [name, ...others] = readdirSync(folder);
  assert.deepEqual(others, []);
  const plist = readFileSync(join(folder, name), "utf8");
  const escaped = path => path.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  assert.ok(plist.includes("<array>" + [process.execPath, join(own, "t3-widgets.mjs"), "refresh"].map(part => "<string>" + escaped(part) + "</string>").join("") + "</array>"));
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/);
  assert.ok(isAbsolute(process.execPath));
  assert.match(out, /macOS shows a notice .*"node"/);
  const label = /<key>Label<\/key>\s*<string>([^<]*)</.exec(plist)[1];
  assert.equal(name, label + ".plist");
  assert.deepEqual(fake.calls(), [["launchctl", "enable", "gui/501/" + label], ["launchctl", "bootout", "gui/501/" + label], ["launchctl", "bootstrap", "gui/501", join(folder, name)], ["launchctl", "kickstart", "gui/501/" + label]]);
  assert.deepEqual(readdirSync(own).sort(), ["options.json", "t3-widgets.mjs"]);
});

test("macOS: a former agent that is still on its way out does not stop the new one", async t => {
  const { fake, install } = await computer(t, "darwin", { mode: "slow" });
  assert.match((await install()).out, /^Background refresh: works$/m);
  assert.equal(fake.calls().filter(([, action]) => action === "bootstrap").length, 2);
});

test("a refresh that fails when the scheduler runs it makes install say why", async t => {
  const { app: path, fake, install } = await computer(t, "win32", { mode: "held" });
  const running = install();
  await until(() => fake.calls().some(([, action]) => action === "/Run"));
  rmSync(path, { recursive: true });
  fake.letGo();
  const { code, out } = await running;
  assert.equal(code, 0);
  assert.match(out, /^Background refresh: failed: No T3 Code desktop app at/m);
  await until(fake.quiet);
});

test("macOS: an agent that was switched off before is switched on again", async t => {
  const { install } = await computer(t, "darwin", { mode: "disabled" });
  assert.match((await install()).out, /^Background refresh: works$/m);
});

for (const platform of ["win32", "darwin"]) {
  test(platform + ": when the scheduler does not run the task, or refuses it, install says why and still installs", async t => {
    for (const [mode, reason, limit] of [["idle", /^Background refresh: failed: .*did not run.*$/m, 300], ["refused", /^Background refresh: failed: .*(Zugriff verweigert|Domain does not support).*$/m, 20_000]]) {
      const { own, out: folder, install } = await computer(t, platform, { mode, limit });
      const started = Date.now();
      const { code, out } = await install();
      assert.ok(Date.now() - started < 15_000);
      assert.equal(code, 0);
      assert.match(out, reason);
      assert.match(out, /View → Use Custom Frontend…/);
      assert.ok(existsSync(join(folder, "index.html")));
      assert.ok(!existsSync(join(own, "check.json")));
    }
  });

  test(platform + ": status names the folder, both versions and the task; a second install keeps one task; uninstall removes it", async t => {
    const { root, home, own, out, fake, install, run } = await computer(t, platform);
    const first = (await run("status")).out;
    assert.match(first, /Background task: none/);
    await install();
    if (platform === "win32") await until(fake.quiet);
    await app(root, client, { version: "0.1.19" });
    const { code, out: printed } = await run("status");
    assert.equal(code, 0);
    assert.ok(printed.includes(out));
    assert.match(printed, /App version at install: 0\.1\.18$/m);
    assert.match(printed, /Installed app version: 0\.1\.19$/m);
    assert.match(printed, /Background task: exists/);

    await install();
    assert.equal(platform === "win32" ? fake.tasks().length : readdirSync(join(home, "Library", "LaunchAgents")).length, 1);
    if (platform === "win32") await until(fake.quiet);

    const removed = await run("uninstall");
    assert.equal(removed.code, 0);
    assert.match(removed.out, /View → Restore Bundled Frontend/);
    assert.ok(removed.out.includes(out));
    assert.ok(!existsSync(own));
    assert.ok(existsSync(join(out, "index.html")));
    if (platform === "win32") assert.deepEqual(fake.tasks(), []);
    else {
      assert.deepEqual(readdirSync(join(home, "Library", "LaunchAgents")), []);
      assert.ok(fake.fileAtBootout());
    }
    assert.match((await run("status")).out, /Background task: none/);
    assert.equal((await run("uninstall")).code, 0);
  });
}

test("the copied command can install and uninstall itself", async t => {
  const { home, own, app: path, out, install } = await computer(t, "linux");
  await install();
  const env = { HOME: home, USERPROFILE: home, PATH: "" };
  for (const args of [["install", "--app", path, "--out", out], ["uninstall"]]) {
    const result = spawnSync(process.execPath, [join(own, "t3-widgets.mjs"), ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.ok(!existsSync(own));
  assert.ok(existsSync(dirname(own)) && Object.keys(tree(out)).length > 0);
});
