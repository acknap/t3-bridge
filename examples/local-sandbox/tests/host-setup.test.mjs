import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dockerCalls, failDocker, hostCalls } from "./fakes.mjs";
import { addCommand, collect, entries, harness, plugin, readJson, UNITS, writeJson } from "./harness.mjs";

const setup = (h, action, node = [], ...options) => collect(process.execPath, [...node, join(plugin, "bin", "host-setup.mjs"), action, ...options], { env: h.env });
const unit = (h, name) => readFileSync(join(h.hostRoot, "etc", "systemd", "system", name), "utf8");
const SCRIPT = h => join(h.hostRoot, "usr", "local", "lib", "t3-sandbox", "firewall.sh");
const GIB = 2 ** 30;
const memory = (h, gib) => writeFileSync(join(h.hostRoot, "proc", "meminfo"), "MemTotal:       " + gib * GIB / 1024 + " kB\nMemAvailable: 1 kB\nSwapFree: 0 kB\n");
/** Every file below the fake host's /etc and /usr with its text. */
const files = h => ["etc", "usr"].flatMap(top => existsSync(join(h.hostRoot, top)) ? readdirSync(join(h.hostRoot, top), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => [join(entry.parentPath, entry.name).slice(h.hostRoot.length), readFileSync(join(entry.parentPath, entry.name), "utf8")]) : []).sort();

test("install writes the units, the slice for this machine's memory and the firewall, creates the network and builds the image; check follows it", async t => {
  const h = await harness(t, { ready: false });
  memory(h, 8);
  const before = await setup(h, "check");
  const lines = before.stdout.toString("utf8").trimEnd().split("\n");
  assert.equal(before.code, 1);
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "Docker: ok");
  assert.ok(lines[1].startsWith("Host setup: ") && lines[1].endsWith(" Run: " + join(plugin, "bin", "host-setup.mjs") + " install"), lines[1]);
  const first = await setup(h, "install");
  assert.equal(first.code, 0, first.stderr);
  const after = (await setup(h, "check")).stdout.toString("utf8").trimEnd().split("\n");
  assert.deepEqual(after.slice(0, 3), ["Docker: ok", "Host setup: ok", "Image: ok"]);
  assert.match(after[3], /^Template: .* Run: .*\/setup\.mjs$/);
  assert.deepEqual(after.slice(4), ["Usage source: ok"]);
  assert.ok(first.stdout.toString("utf8").trimEnd().endsWith(after.slice(3).join("\n")), "install ends with the next step");

  // 8 GiB: half and three quarters of the memory are above 8 - 6 and 8 - 4 GiB.
  const slice = unit(h, "t3-sandbox.slice");
  for (const line of ["CPUWeight=10", "IOWeight=10", "MemoryHigh=" + 4 * GIB, "MemoryMax=" + 6 * GIB]) assert.ok(slice.split("\n").includes(line), line + " in " + slice);
  // systemd puts t3-sandbox.slice below t3.slice, so its weights count only when t3.slice has them too.
  for (const line of ["CPUWeight=10", "IOWeight=10"]) assert.ok(unit(h, "t3.slice.d/t3-sandbox.conf").split("\n").includes(line));

  const service = unit(h, "t3-sandbox-reaper.service");
  assert.match(service, new RegExp("^User=" + userInfo().username + "$", "m"));
  for (const [name, value] of Object.entries({ PATH: h.env.PATH, HOME: h.home, T3_BRIDGE_HOME: h.bridge, T3CODE_HOME: h.t3home })) assert.ok(service.includes('Environment="' + name + "=" + value + '"\n'), name);
  assert.ok(service.includes('ExecStart="' + process.execPath + '" "' + join(plugin, "bin", "sandbox-reaper.mjs") + '"\n'), service);
  const timer = unit(h, "t3-sandbox-reaper.timer");
  assert.match(timer, /^OnCalendar=\*-\*-\* \*:\*:00$/m);
  assert.match(timer, /^AccuracySec=1s$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  // What root runs is root's own file; the unit comes back with Docker and at boot.
  const firewall = unit(h, "t3-sandbox-firewall.service");
  assert.match(firewall, /^ExecStart=\/usr\/local\/lib\/t3-sandbox\/firewall\.sh apply$/m);
  assert.match(firewall, /^After=docker\.service$/m);
  assert.match(firewall, /^PartOf=docker\.service$/m);
  assert.match(firewall, /^WantedBy=docker\.service multi-user\.target$/m);
  assert.doesNotMatch(firewall, /User=/);
  assert.equal(statSync(SCRIPT(h)).mode & 0o777, 0o755);
  for (const name of UNITS) assert.equal(statSync(join(h.hostRoot, "etc", "systemd", "system", name)).mode & 0o777, 0o644);
  assert.deepEqual(readJson(join(h.hostRoot, "units.json")), { "t3-sandbox-firewall.service": { enabled: true, active: true }, "t3-sandbox-reaper.timer": { enabled: true, active: true }, "t3-sandbox-usage.service": { enabled: true, active: true } });

  const network = dockerCalls(h.dockerRoot).find(call => call.args[0] === "network" && call.args[1] === "create").args;
  for (const word of ["com.docker.network.bridge.name=br-t3sandbox", "com.docker.network.bridge.enable_icc=false", "--ipv6=false"]) assert.ok(network.includes(word), word);
  assert.equal(network.at(-1), "t3-sandbox");
  const build = dockerCalls(h.dockerRoot).find(call => call.args[0] === "build").args;
  assert.ok(build.includes("t3-sandbox:latest") && build.at(-1) === join(plugin, "image"));

  // A second install gives the same result.
  const installed = files(h);
  const second = await setup(h, "install");
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(files(h), installed);
  assert.deepEqual(readJson(join(h.dockerRoot, "networks.json")), ["t3-sandbox"]);

  // 32 GiB: all but 6 and all but 4 GiB are more than half and three quarters.
  memory(h, 32);
  assert.equal((await setup(h, "install")).code, 0);
  assert.ok(unit(h, "t3-sandbox.slice").includes("MemoryHigh=" + 26 * GIB + "\nMemoryMax=" + 28 * GIB + "\n"));
});

test("the firewall drops what a sandbox sends to this machine, to private and link-local addresses and over IPv6; remove takes its rules away", { skip: !existsSync("/proc/net/if_inet6") }, async t => {
  const h = await harness(t, { ready: false });
  assert.equal((await setup(h, "install")).code, 0);
  const run = action => {
    const result = spawnSync("sh", [SCRIPT(h), action], { env: h.env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return { v4: readJson(join(h.hostRoot, "iptables.json")), v6: readJson(join(h.hostRoot, "ip6tables.json")) };
  };
  const { v4, v6 } = run("apply");
  const [jump] = v4["DOCKER-USER"];
  assert.match(jump, /^-i br-t3sandbox -j \S+$/);
  assert.deepEqual(v4[jump.split(" ").at(-1)], ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"].map(range => "-d " + range + " -j DROP"));
  for (const chain of [v4.INPUT, v6.INPUT, v6.FORWARD]) {
    assert.match(chain[0], /^-i br-t3sandbox -j \S+$/, "the first rule of the chain");
    assert.deepEqual((chain === v4.INPUT ? v4 : v6)[chain[0].split(" ").at(-1)], ["-j DROP"]);
  }
  assert.deepEqual(run("apply"), { v4, v6 }, "applying twice changes nothing");
  assert.deepEqual(run("remove"), { v4: { INPUT: [], FORWARD: ["-j DOCKER-USER"], "DOCKER-USER": [] }, v6: { INPUT: [], FORWARD: ["-j DOCKER-USER"], "DOCKER-USER": [] } });
  run("remove");
});

test("uninstall removes everything install made, leaves Docker and the template, and refuses while a sandbox exists", async t => {
  const h = await harness(t, { ready: false });
  const before = files(h);
  assert.equal((await setup(h, "install")).code, 0);
  mkdirSync(join(h.data, "template"), { recursive: true });
  writeFileSync(join(h.data, "template", "login"), "x");
  addCommand(h, "fakecli");
  const id = await h.start();
  const refused = await setup(h, "uninstall");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, new RegExp(id));
  assert.ok(existsSync(SCRIPT(h)));
  assert.equal((await h.command("local-sandbox.stop", { sandbox: id })).ok, true);

  const result = await setup(h, "uninstall");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(files(h), before);
  assert.equal(existsSync(join(h.hostRoot, "usr", "local", "lib", "t3-sandbox")), false);
  assert.equal(existsSync(join(h.hostRoot, "etc", "systemd", "system", "t3.slice.d")), false);
  assert.deepEqual(readJson(join(h.hostRoot, "units.json")), {});
  assert.ok(hostCalls(h.hostRoot).includes("sudo " + SCRIPT(h) + " remove"), "the firewall rules are removed");
  assert.deepEqual(readJson(join(h.dockerRoot, "networks.json")), []);
  assert.deepEqual(readJson(join(h.dockerRoot, "images.json")), []);
  assert.ok(existsSync(join(h.data, "template", "login")));
  assert.doesNotMatch(hostCalls(h.hostRoot).join("\n"), /apt|dpkg|usermod|gpasswd|(stop|disable|restart)\S* .*\bdocker\.(service|socket)/);
  assert.equal((await setup(h, "uninstall")).code, 0, "a second uninstall has nothing to do");
  assert.equal((await setup(h, "install")).code, 0);
});

test("the setup script refuses to run as root, and install stops when Docker is not usable or the image does not build", async t => {
  const h = await harness(t, { ready: false });
  const before = files(h);
  for (const action of ["install", "uninstall", "check"]) {
    const result = await setup(h, action, ["--import", "data:text/javascript,process.getuid=()=>0"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /without sudo/);
  }
  assert.deepEqual(hostCalls(h.hostRoot), []);
  writeFileSync(join(h.dockerRoot, "down"), "");
  const down = await setup(h, "install");
  assert.equal(down.code, 1);
  assert.match(down.stderr, /Docker: .* Run: sudo systemctl enable --now docker/);
  assert.deepEqual(files(h), before);
  rmSync(join(h.dockerRoot, "down"));
  failDocker(h.dockerRoot, [{ cmd: "build" }]);
  const unbuilt = await setup(h, "install");
  assert.equal(unbuilt.code, 1);
  assert.match(unbuilt.stderr, /image/);
  const usage = await setup(h, "reinstall");
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /install \| check \| uninstall/);
});

test("with --password-file every sudo reads the password from that file; without it the calls are as before", async t => {
  const h = await harness(t, { ready: false });
  // A sudo that needs a password: it takes one line of its input, and only with -S.
  const sudo = join(h.tools, "sudo"), log = join(h.root, "passwords");
  writeFileSync(sudo, `#!/bin/sh
printf '%s\\n' "sudo $*" >> "$FAKE_HOST_ROOT/host-calls"
[ "$1" = -S ] && [ "$2" = -p ] && [ -z "$3" ] || { echo "sudo: a terminal is required to read the password" >&2; exit 1; }
shift 3
IFS= read -r password; printf '%s\\n' "$password" >> "${log}"
[ "$password" = "the sudo password" ] || { echo "sudo: 1 incorrect password attempt" >&2; exit 1; }
FAKE_SUDO=1 exec "$@"
`);
  const file = join(h.root, "password"), wrong = join(h.root, "wrong");
  writeFileSync(file, "the sudo password\n");
  writeFileSync(wrong, "something else\n");
  const installed = await setup(h, "install", [], "--password-file", file);
  assert.equal(installed.code, 0, installed.stderr);
  const calls = hostCalls(h.hostRoot).filter(call => call.startsWith("sudo "));
  assert.ok(calls.length >= 10 && calls.every(call => call.startsWith("sudo -S -p  ")), calls.join("\n"));
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), calls.map(() => "the sudo password"));
  assert.equal((installed.stdout + installed.stderr + calls.join("\n")).includes("the sudo password"), false);
  assert.equal(readFileSync(file, "utf8"), "the sudo password\n");
  assert.equal((await setup(h, "uninstall", [], "--password-file", file)).code, 0);
  const refused = await setup(h, "install", [], "--password-file", wrong);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /incorrect password/);
  assert.equal((await setup(h, "install", [], "--password-file", join(h.root, "none"))).code, 1);

  const before = hostCalls(h.hostRoot).length;
  assert.equal((await setup(h, "install")).code, 1);
  assert.match(hostCalls(h.hostRoot)[before], /^(systemctl|sudo install -D )/);
  assert.ok(hostCalls(h.hostRoot).slice(before).every(call => !call.includes("-S")));
  for (const options of [["--password-file"], ["--password", file], ["--password-file", file, "more"]]) assert.equal((await setup(h, "install", [], ...options)).code, 2, options.join(" "));
});

const INSTALL = join(plugin, "bin", "host-setup.mjs") + " install";
const usageLine = async h => {
  const { code, stdout } = await setup(h, "check");
  const lines = stdout.toString("utf8").trimEnd().split("\n");
  assert.equal(lines.length, 5);
  return { code, line: lines[4], others: lines.slice(0, 4) };
};

test("install runs the usage source as this user and enters it in T3's settings; uninstall removes both", async t => {
  const h = await harness(t);
  rmSync(join(h.hostRoot, "etc", "systemd"), { recursive: true });
  rmSync(join(h.hostRoot, "units.json"));
  writeJson(join(h.bridge, "config.json"), { plugins: { "local-sandbox": { usagePort: 40123 } } });
  const before = readJson(h.settingsPath);
  const installed = await setup(h, "install");
  assert.equal(installed.code, 0, installed.stderr);
  const service = unit(h, "t3-sandbox-usage.service"), program = join(plugin, "bin", "sandbox-usage.mjs");
  const environment = text => text.split("\n").filter(line => line.startsWith("Environment="));
  assert.ok(environment(service).length >= 4);
  assert.deepEqual(environment(service), environment(unit(h, "t3-sandbox-reaper.service")));
  for (const line of ["User=" + userInfo().username, "ConditionPathExists=" + program, 'ExecStart="' + process.execPath + '" "' + program + '"', "Restart=on-failure", "WantedBy=multi-user.target"]) {
    assert.ok(service.split("\n").includes(line), line + " in " + service);
  }
  assert.equal(statSync(program).mode & 0o111, 0o111);
  const calls = hostCalls(h.hostRoot).filter(call => call.startsWith("systemctl") && call.includes("t3-sandbox-usage.service"));
  assert.deepEqual(calls.slice(0, 2), ["systemctl enable t3-sandbox-usage.service", "systemctl restart t3-sandbox-usage.service"]);
  const after = { ...before, usageLimitSources: { "local-sandbox": { kind: "http", label: "Local sandboxes", url: "http://127.0.0.1:40123/usage", enabled: true } } };
  assert.deepEqual(readJson(h.settingsPath), after);
  assert.deepEqual(await usageLine(h), { code: 0, line: "Usage source: ok", others: ["Docker: ok", "Host setup: ok", "Image: ok", "Template: ok"] });
  // A second install restarts the service, so that it runs the code of an updated plugin.
  assert.equal((await setup(h, "install")).code, 0);
  assert.equal(hostCalls(h.hostRoot).filter(call => call === "systemctl restart t3-sandbox-usage.service").length, 2);
  assert.deepEqual(readJson(h.settingsPath), after);

  assert.equal((await setup(h, "uninstall")).code, 0);
  assert.deepEqual(readJson(h.settingsPath), before);
  assert.equal(existsSync(join(h.hostRoot, "etc", "systemd", "system", "t3-sandbox-usage.service")), false);
  assert.deepEqual(readJson(join(h.hostRoot, "units.json")), {});
  assert.equal((await setup(h, "uninstall")).code, 0);
  assert.deepEqual(readJson(h.settingsPath), before);
});

test("check names what the usage source lacks, and start works without it", async t => {
  const h = await harness(t);
  assert.equal((await setup(h, "install")).code, 0);
  const units = join(h.hostRoot, "units.json"), all = readJson(units), settings = readJson(h.settingsPath);
  const expectProblem = async reason => {
    const { code, line, others } = await usageLine(h);
    assert.equal(code, 1);
    assert.match(line, reason);
    assert.ok(line.startsWith("Usage source: ") && line.endsWith(". Run: " + INSTALL), line);
    assert.deepEqual(others, ["Docker: ok", "Host setup: ok", "Image: ok", "Template: ok"]);
  };
  writeJson(units, { ...all, "t3-sandbox-usage.service": { enabled: true, active: false } });
  await expectProblem(/t3-sandbox-usage\.service is not active.*journalctl -u t3-sandbox-usage\.service/);
  writeJson(units, { ...all, "t3-sandbox-usage.service": { enabled: false, active: true } });
  await expectProblem(/t3-sandbox-usage\.service is not enabled/);
  writeJson(units, all);
  writeJson(h.settingsPath, { ...settings, usageLimitSources: {} });
  await expectProblem(/T3's settings/);
  writeJson(h.settingsPath, settings);
  // A changed usagePort needs another install too.
  writeJson(join(h.bridge, "config.json"), { plugins: { "local-sandbox": { usagePort: 40124 } } });
  await expectProblem(/T3's settings.*40124/);
  rmSync(join(h.bridge, "config.json"));
  // An install of an earlier version: neither unit nor entry.
  const { "t3-sandbox-usage.service": _, ...earlier } = all;
  writeJson(units, earlier);
  rmSync(join(h.hostRoot, "etc", "systemd", "system", "t3-sandbox-usage.service"));
  await expectProblem(/t3-sandbox-usage\.service is not installed/);
  const id = await h.start();
  assert.equal((await h.command("local-sandbox.stop", { sandbox: id })).output.state, "deleted");
});

// The template command -----------------------------------------------------------------------------------------------

const template = (h, input) => collect(process.execPath, [join(plugin, "bin", "template.mjs")], { env: h.env, input });

test("the template command runs commands from its input in a template container and keeps the home folder they leave", async t => {
  const h = await harness(t);
  rmSync(join(h.data, "template"), { recursive: true });
  const secret = "one-year-token-value";
  const first = await template(h, "mkdir -p .config/t3-sandbox .cache .npm\ncat > .config/t3-sandbox/env <<'END'\nLOGIN=" + secret + "\nEND\necho junk > .cache/x\necho junk > .npm/y\nln -s /home/agent/x link\npwd\n");
  assert.equal(first.code, 0, first.stderr);
  const dir = join(h.data, "template");
  assert.equal(readFileSync(join(dir, ".config", "t3-sandbox", "env"), "utf8"), "LOGIN=" + secret + "\n");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual([existsSync(join(dir, ".cache")), existsSync(join(dir, ".npm"))], [false, false], "caches are not kept");
  assert.equal(readFileSync(join(h.dockerRoot, "calls"), "utf8").includes(secret), false);
  assert.equal((first.stdout.toString("utf8") + first.stderr).includes(secret), false);
  assert.deepEqual(entries(join(h.dockerRoot, "containers")), []);
  // The container is as closed as a sandbox, has no mount at all, and does not count as one.
  const { args } = dockerCalls(h.dockerRoot).find(call => call.args[0] === "create");
  for (const word of ["--cap-drop", "no-new-privileges", "t3-sandbox.slice", "t3-sandbox"]) assert.ok(args.includes(word), word);
  assert.equal(args.includes("--mount") || args.some(arg => arg.startsWith("t3-bridge.local-sandbox=")), false);

  // A second run goes on from the template; one that fails changes nothing.
  assert.equal((await template(h, "test -s .config/t3-sandbox/env\necho two > second\nmkdir -p .local/bin\ntouch .local/bin/fakecli\n")).code, 0);
  assert.deepEqual([readFileSync(join(dir, "second"), "utf8"), existsSync(join(dir, ".config", "t3-sandbox", "env"))], ["two\n", true]);
  const failing = await template(h, "echo three > second\nfalse\necho four > second\n");
  assert.notEqual(failing.code, 0);
  assert.match(failing.stderr, /template is unchanged/);
  assert.equal(readFileSync(join(dir, "second"), "utf8"), "two\n");
  assert.deepEqual(entries(join(h.dockerRoot, "containers")), []);
  assert.deepEqual(entries(h.data).filter(name => name.startsWith("template")), ["template"]);
  // A sandbox started from it gets the login.
  const id = await h.start();
  assert.ok(existsSync(join(h.dockerRoot, "containers", "t3-sandbox-" + id, "home", ".config", "t3-sandbox", "env")));
});

test("the template command opens a shell on a terminal, and needs the host setup and the image", { skip: spawnSync("script", ["--version"]).status !== 0 }, async t => {
  const h = await harness(t);
  const command = process.execPath + " " + join(plugin, "bin", "template.mjs");
  const result = await collect("script", ["-qec", command, "/dev/null"], { env: { ...h.env, TERM: "dumb" }, input: "echo typed > typed\nexit 3\n" });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(h.data, "template", "typed"), "utf8"), "typed\n");
  const exec = dockerCalls(h.dockerRoot).find(call => call.args[0] === "exec" && call.args.includes("bash"));
  assert.ok(exec.args.includes("-t") && exec.args.includes("-i"));
  rmSync(join(h.dockerRoot, "images.json"));
  const missing = await template(h, "true\n");
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^Image: .* Run: .*host-setup\.mjs install$/m);
});
