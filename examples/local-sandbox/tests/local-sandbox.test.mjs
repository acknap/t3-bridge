import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { containerDir, dockerCalls, failDocker, hostCalls } from "./fakes.mjs";
import { addCommand, collect, entries, harness, MEMINFO, plugin, readJson, SOURCE, writeJson } from "./harness.mjs";

// Prerequisites, engine and status --------------------------------------------------------------------------------

/** The lines `host-setup.mjs check` prints on this fake machine. */
async function check(h) {
  const result = await collect(process.execPath, [join(plugin, "bin", "host-setup.mjs"), "check"], { env: h.env });
  return { code: result.code, lines: result.stdout.toString("utf8").trimEnd().split("\n"), stderr: result.stderr };
}

test("each missing prerequisite gives a line with the command that fixes it, and start fails with the line of Docker or the host setup", async t => {
  const h = await harness(t);
  writeJson(h.settingsPath, { ...readJson(h.settingsPath), usageLimitSources: { "local-sandbox": { kind: "http", label: "Local sandboxes", url: "http://127.0.0.1:37731/usage", enabled: true } } });
  const ok = await check(h);
  assert.deepEqual(ok.lines, ["Docker: ok", "Host setup: ok", "Image: ok", "Template: ok", "Usage source: ok"], ok.stderr);
  assert.equal(ok.code, 0);
  const install = join(plugin, "bin", "host-setup.mjs") + " install";
  const group = readFileSync(join(h.hostRoot, "etc", "group"), "utf8");
  const move = path => { renameSync(path, path + ".away"); return () => renameSync(path + ".away", path); };
  const file = (path, text) => { writeFileSync(path, text); return () => rmSync(path); };
  const cases = {
    "Docker is not installed": [0, () => move(join(h.tools, "docker")), /^Docker: .*not installed.* Run: .*get\.docker\.com.*usermod -aG docker/],
    "the user may not use Docker": [0, () => { const undo = file(join(h.dockerRoot, "denied"), ""); writeFileSync(join(h.hostRoot, "etc", "group"), "docker:x:999:someone\n"); return () => { undo(); writeFileSync(join(h.hostRoot, "etc", "group"), group); }; }, /^Docker: .* Run: sudo usermod -aG docker /],
    "the daemon is down": [0, () => file(join(h.dockerRoot, "down"), ""), /^Docker: .* Run: sudo systemctl enable --now docker$/],
    "a unit is missing": [1, () => move(join(h.hostRoot, "etc", "systemd", "system", "t3-sandbox-reaper.timer")), new RegExp("^Host setup: .*t3-sandbox-reaper\\.timer.* Run: " + install + "$")],
    "the firewall is not active": [1, () => move(join(h.hostRoot, "units.json")), new RegExp("^Host setup: .* Run: " + install + "$")],
    "the network is missing": [1, () => move(join(h.dockerRoot, "networks.json")), new RegExp("^Host setup: .*network.* Run: " + install + "$")],
    "the image is missing": [2, () => move(join(h.dockerRoot, "images.json")), new RegExp("^Image: .*t3-sandbox:latest.* Run: " + install + "$")],
    "the template is missing": [3, () => { rmSync(join(h.data, "template"), { recursive: true }); return () => addCommand(h, "fakecli"); }, new RegExp("^Template: .* Run: " + join(plugin, "bin", "setup.mjs") + "$")],
  };
  for (const [name, [index, prepare, pattern]] of Object.entries(cases)) {
    const undo = prepare();
    const path = h.env.PATH;
    // Without a docker anywhere: only the fake tools, which include Node, are on PATH.
    if (name === "Docker is not installed") h.env.PATH = h.tools;
    const { code, lines } = await check(h);
    // start builds a missing default image, and names its own driver's command: tests/setup.test.mjs.
    const response = index < 2 ? await h.command("local-sandbox.start", { target: SOURCE }) : null;
    h.env.PATH = path;
    undo();
    assert.equal(code, 1, name);
    assert.equal(lines.length, 5, name + ": " + lines.join("\n"));
    assert.match(lines[index], pattern, name);
    for (const line of lines) assert.ok(/: ok$/.test(line) || / Run: \S/.test(line), name + ": " + line);
    if (!response) continue;
    assert.equal(response.ok, false, name);
    assert.equal(response.error.message, lines.find(line => !line.endsWith(": ok")), name);
  }
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.args[0] === "create"), false);
  assert.equal(existsSync(join(h.data, "runs")), false, "nothing was recorded");
});

test("a configured image that is missing is named with the command that gets it", async t => {
  const h = await harness(t);
  writeJson(join(h.bridge, "config.json"), { plugins: { "local-sandbox": { image: "registry.example/custom:1" } } });
  const { lines } = await check(h);
  assert.match(lines[2], /^Image: .*registry\.example\/custom:1.* Run: docker pull registry\.example\/custom:1$/);
  const response = await h.command("local-sandbox.start", { target: SOURCE }, { image: "registry.example/custom:1" });
  assert.equal(response.error.message, lines[2]);
});

test("local-sandbox.status prints the host's memory, swap, load, CPUs, Docker's disk and the active sandboxes", async t => {
  const h = await harness(t);
  writeFileSync(join(h.dockerRoot, "root-dir"), h.root);
  const response = await h.command("local-sandbox.status");
  assert.equal(response.ok, true, JSON.stringify(response));
  const disk = statfsSync(h.root);
  const { memory, swap, load1, cpus: count, disk: found, activeSandboxes } = response.output;
  assert.deepEqual(memory, { totalMiB: Math.round(MEMINFO.MemTotal / 1024), availableMiB: Math.round(MEMINFO.MemAvailable / 1024) });
  assert.deepEqual(swap, { freeMiB: Math.round(MEMINFO.SwapFree / 1024) });
  assert.equal(load1, 1.25);
  assert.equal(count, cpus().length);
  assert.equal(found.path, h.root);
  assert.equal(found.totalMiB, Math.round(disk.blocks * disk.bsize / 2 ** 20));
  assert.ok(Math.abs(found.freeMiB - disk.bavail * disk.bsize / 2 ** 20) < 200);
  assert.equal(activeSandboxes, 0);
});

test("a Docker call denied by the socket is repeated through sg docker only when the group file lists the user", async t => {
  const h = await harness(t);
  writeFileSync(join(h.dockerRoot, "denied"), "");
  const response = await h.command("local-sandbox.status");
  assert.equal(response.ok, true, JSON.stringify(response));
  const calls = dockerCalls(h.dockerRoot);
  assert.equal(calls[0].sg, false);
  assert.ok(calls.length > 1 && calls.slice(1).every(call => call.sg), "after the first denial every call goes through sg");
  assert.deepEqual(calls[1].args, calls[0].args, "the denied call was repeated with the same arguments");
  assert.ok(hostCalls(h.hostRoot).every(call => call.startsWith("sg docker -c ")));
  writeFileSync(join(h.hostRoot, "etc", "group"), "docker:x:999:someone\n");
  const before = hostCalls(h.hostRoot).length;
  const refused = await h.command("local-sandbox.status");
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /^Docker: .*usermod/);
  assert.equal(hostCalls(h.hostRoot).length, before);
});

// start ------------------------------------------------------------------------------------------------------------

const settingsOf = (h, config, driver = "fakedriver") => writeJson(h.settingsPath, { providerInstances: { src: { driver, enabled: true, ...(config ? { config } : {}) } } });
const creates = h => dockerCalls(h.dockerRoot).filter(call => call.args[0] === "create");
const mode = path => statSync(path).mode & 0o777;

test("local-sandbox.start creates a container and a provider instance and returns the target with the same model and options", async t => {
  const h = await harness(t);
  const original = readJson(h.settingsPath);
  for (const options of [{ effort: "high", fast: true }, [{ id: "effort", value: "low" }], undefined]) {
    const target = { providerInstanceId: "src", model: "model-a", ...(options === undefined ? {} : { options }) };
    const response = await h.command("local-sandbox.start", { target });
    assert.equal(response.ok, true, JSON.stringify(response));
    const id = response.output.sandbox;
    assert.match(id, /^sb_[a-z0-9]{10}$/);
    assert.deepEqual(response.output, { sandbox: id, target: { ...target, providerInstanceId: "sandbox-" + id } });
    assert.deepEqual(h.instances()["sandbox-" + id], {
      driver: "fakedriver", displayName: "Sandbox " + id, enabled: true,
      environment: [{ name: "T3_SANDBOX_RUN", value: id, sensitive: false }],
      config: { binaryPath: join(plugin, "bin", "sandbox-provider.mjs") },
    });
    const record = h.record(id);
    assert.equal(record.state, "active");
    assert.ok(existsSync(containerDir(h.dockerRoot, id)));
    // Files 0600 in folders 0700; the lease lies beside the runs, outside the folder the sandbox sees.
    assert.equal(mode(join(h.data, "runs", id + ".json")), 0o600);
    for (const dir of [h.data, join(h.data, "runs"), join(h.data, "runs", id)]) assert.equal(mode(dir), 0o700, dir);
    const lease = readJson(join(h.data, "leases", id + ".json"));
    assert.equal(lease.deadline - lease.createdAt, 3600);
    assert.ok(Math.abs(lease.createdAt - Date.now() / 1000) < 30);
  }
  const after = readJson(h.settingsPath);
  assert.deepEqual({ ...after, providerInstances: { src: after.providerInstances.src } }, original);
});

test("the container is created with the decided flags and one mount, the relay's socket folder", async t => {
  const h = await harness(t);
  const id = await h.start({ dns: "9.9.9.9 149.112.112.112" });
  const [{ args }] = creates(h);
  const pair = (name, value) => assert.ok(args.some((arg, at) => arg === name && args[at + 1] === value), name + " " + value + " in " + args.join(" "));
  pair("--name", "t3-sandbox-" + id);
  pair("--label", "t3-bridge.local-sandbox=" + id);
  pair("--user", "agent");
  pair("--cap-drop", "ALL");
  pair("--security-opt", "no-new-privileges");
  pair("--log-driver", "local");
  pair("--oom-score-adj", "500");
  pair("--cgroup-parent", "t3-sandbox.slice");
  pair("--network", "t3-sandbox");
  pair("--dns", "9.9.9.9");
  pair("--dns", "149.112.112.112");
  pair("--sysctl", "net.ipv6.conf.all.disable_ipv6=1");
  assert.ok(args.includes("--init"));
  assert.ok(args.includes("t3-sandbox:latest"));
  assert.deepEqual(args.filter((_, at) => args[at - 1] === "--mount"), ["type=bind,src=" + join(h.data, "runs", id, "sock") + ",dst=/run/t3-sandbox,readonly"]);
  for (const arg of args) assert.doesNotMatch(arg, /docker\.sock|^(-v|--volume|--volumes-from|-p|--publish|-P|--publish-all|--privileged|--pid|--ipc|--device|--cap-add|--tmpfs|--group-add)(=|$)/);
  // The socket folder holds nothing but the relay's socket.
  assert.deepEqual(entries(join(h.data, "runs", id, "sock")).filter(name => name !== "relay.sock"), []);
});

test("the sandbox's home is the template, the bridge's skills and instructions without this plugin's own, and no login of this machine", async t => {
  const h = await harness(t);
  // Logins in this machine's own folders, which no sandbox may get.
  const logins = [".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".config/gh/hosts.yml", ".ssh/id_ed25519", ".npmrc", ".git-credentials"];
  for (const path of logins) { mkdirSync(join(h.home, path, ".."), { recursive: true }); writeFileSync(join(h.home, path), "HOST-LOGIN " + path); }
  // The template: a login, a program and a link, as a CLI's installer leaves them.
  const template = join(h.data, "template");
  mkdirSync(join(template, ".local", "bin"), { recursive: true });
  writeFileSync(join(template, ".local", "cli"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("/home/agent/.local/cli", join(template, ".local", "bin", "cli"));
  const skills = join(h.home, ".agentrc", "skills"), outside = join(h.root, "outside");
  for (const [path, text] of [["local-sandbox/SKILL.md", "own"], ["other/SKILL.md", "other skill"], ["other/run.sh", "#!/bin/sh\n"]]) {
    mkdirSync(join(skills, path, ".."), { recursive: true });
    writeFileSync(join(skills, path), text, { mode: path.endsWith(".sh") ? 0o755 : 0o644 });
  }
  mkdirSync(join(outside, "skills", "extra"), { recursive: true });
  writeFileSync(join(outside, "skills", "extra", "SKILL.md"), "extra skill");
  const block = (id, text) => "\n\n<!-- BEGIN t3-bridge:" + id + " -->\n" + text + "\n<!-- END t3-bridge:" + id + " -->\n";
  writeFileSync(join(h.home, ".agentrc", "INSTRUCTIONS.md"), "my rules\n" + block("other", "other block") + block("local-sandbox", "own block"));
  h.targets.skillFolders.push(join(outside, "skills"), join(h.home, ".missing", "skills"));
  const id = await h.start({}, { FAKE_DOCKER_COORD: h.home + ":" + outside });
  const home = join(containerDir(h.dockerRoot, id), "home");
  assert.equal(readFileSync(join(home, ".login"), "utf8"), "template login");
  assert.equal(readlinkSync(join(home, ".local", "bin", "cli")), "/home/agent/.local/cli");
  assert.ok(statSync(join(home, ".local", "cli")).mode & 0o100);
  assert.equal(readFileSync(join(home, ".agentrc", "skills", "other", "SKILL.md"), "utf8"), "other skill");
  assert.ok(statSync(join(home, ".agentrc", "skills", "other", "run.sh")).mode & 0o100);
  assert.equal(existsSync(join(home, ".agentrc", "skills", "local-sandbox")), false);
  assert.equal(readFileSync(join(home, ".agentrc", "INSTRUCTIONS.md"), "utf8"), "my rules\n" + block("other", "other block"));
  assert.equal(readFileSync(join(containerDir(h.dockerRoot, id), "coord", outside, "skills", "extra", "SKILL.md"), "utf8"), "extra skill");
  assert.equal(readFileSync(join(home, ".local", "bin", "t3-bridge"), "utf8"), readFileSync(join(plugin, "sandbox", "t3-bridge"), "utf8"));
  assert.equal(mode(join(home, ".local", "bin", "t3-bridge")), 0o755);
  // No host login, neither as a file in the container nor in anything the engine was given.
  for (const name of readdirSync(containerDir(h.dockerRoot, id), { recursive: true })) {
    const path = join(containerDir(h.dockerRoot, id), name);
    if (lstatSync(path).isFile()) assert.equal(readFileSync(path, "utf8").includes("HOST-LOGIN"), false, name);
  }
  assert.equal(everythingSent(h).includes("HOST-LOGIN"), false);
  assert.equal(readFileSync(join(template, ".login"), "utf8"), "template login");
});

/** Everything the fake engine received: the arguments of every call and the input of every `docker exec`, as one text. */
function everythingSent(h) {
  const inputs = entries(join(h.dockerRoot, "exec-input")).map(name => readFileSync(join(h.dockerRoot, "exec-input", name), "latin1"));
  return readFileSync(join(h.dockerRoot, "calls"), "utf8") + inputs.join("\n");
}

test("a failure at each step of start leaves no container, no instance, no run record, no data folder and no lease", async t => {
  const h = await harness(t);
  const steps = {
    "docker create fails after it made the container": { rule: { cmd: "create", after: true }, error: /Creating the container.*exit status 1/ },
    "docker start": { rule: { cmd: "start" }, error: /Starting the container.*injected failure/ },
    "copying the template": { rule: { cmd: "exec", contains: "tar" }, error: /Copying the template/ },
    "copying the skills": { rule: { cmd: "exec", contains: "sh -s" }, error: /Copying the skills/ },
    "T3 never lists the instance": { hide: true, env: { LOCAL_SANDBOX_READY_WAIT_MS: "600" }, error: /T3 did not list provider instance sandbox-sb_\w+ .*model-a/ },
    "T3 reports it logged out": { script: { status: "error", auth: { status: "unauthenticated" }, message: "Not logged in." }, error: /logged out.*Not logged in\..*template\.mjs/ },
  };
  for (const [name, { rule, hide, script, env, error }] of Object.entries(steps)) {
    if (rule) failDocker(h.dockerRoot, [rule]);
    h.t3.rowOf = hide ? { installed: false, status: "error", message: "Not found" } : script;
    const response = await h.command("local-sandbox.start", { target: SOURCE }, {}, env);
    h.t3.rowOf = undefined;
    assert.equal(response.ok, false, name);
    assert.match(response.error.message, error, name);
    assert.equal(response.stderr, "", name + ": the rollback had no problem");
    assert.deepEqual(entries(join(h.dockerRoot, "containers")), [], name);
    assert.deepEqual(Object.keys(h.instances()), ["src"], name);
    for (const folder of ["runs", "leases", "locks"]) assert.deepEqual(entries(join(h.data, folder)), [], name + ": " + folder);
    assert.deepEqual((await h.command("local-sandbox.list")).output, [], name);
  }
});

test("start refuses invalid input, config and sources before any container is created", async t => {
  const h = await harness(t);
  const refused = async (input, overrides, pattern) => {
    const response = await h.command("local-sandbox.start", input, overrides);
    assert.equal(response.ok, false, JSON.stringify(response));
    assert.match(response.error.message, pattern);
  };
  await refused({}, {}, /target.*object/);
  await refused({ target: { model: "model-a" } }, {}, /providerInstanceId/);
  await refused({ target: { providerInstanceId: "src" } }, {}, /model/);
  await refused({ target: { ...SOURCE, options: [{ id: "effort" }] } }, {}, /options/);
  await refused({ target: { ...SOURCE, providerInstanceId: "absent" } }, {}, /absent.*not found/);
  await refused({ target: SOURCE }, { t3Port: 0 }, /t3Port/);
  await refused({ target: SOURCE }, { passEnv: "OK, A=B" }, /passEnv.*A=B/);
  await refused({ target: SOURCE }, { leaseSeconds: 0 }, /leaseSeconds/);
  await refused({ target: SOURCE }, { dns: "resolver.example" }, /dns.*resolver\.example/);
  await refused({ target: SOURCE }, { image: "--privileged" }, /image/);
  settingsOf(h, { binaryPath: "/opt/x/bad name" });
  await refused({ target: SOURCE }, {}, /command.*bad name/);
  settingsOf(h, { binaryPath: "/elsewhere/plugins/local-sandbox/bin/sandbox-provider.mjs" });
  await refused({ target: SOURCE }, {}, /src runs in a sandbox itself/);
  assert.deepEqual(creates(h), []);
});

test("start refuses the drivers T3 runs inside its own process and accepts every driver with a command", async t => {
  const h = await harness(t);
  h.targets.providerCommands = readJson("config/targets.default.json").providerCommands;
  for (const driver of ["cursor", "acpRegistry"]) {
    for (const config of [undefined, { binaryPath: "/opt/bin/some-cli" }]) {
      settingsOf(h, config, driver);
      const response = await h.command("local-sandbox.start", { target: SOURCE });
      assert.equal(response.ok, false);
      assert.match(response.error.message, new RegExp("driver " + driver + "\\b"));
    }
  }
  assert.deepEqual(creates(h), []);
  const commands = { claudeAgent: "claude", codex: "codex", opencode: "opencode", pi: "pi", fx: "fx", kiro: "kiro-cli", muse: "muse", antigravity: "agy" };
  for (const command of [...Object.values(commands), "customcli"]) addCommand(h, command);
  for (const [driver, command] of Object.entries(commands)) {
    settingsOf(h, undefined, driver);
    const id = await h.start();
    assert.equal(h.record(id).cli, command, driver);
    assert.equal(h.instances()["sandbox-" + id].driver, driver);
  }
  settingsOf(h, { binaryPath: "/opt/x/customcli" }, "codex");
  assert.equal(h.record(await h.start()).cli, "customcli");
  settingsOf(h, undefined, "newdriver");
  const unknown = await h.command("local-sandbox.start", { target: SOURCE });
  assert.equal(unknown.error.message, 'no command is known for T3 driver newdriver: add "providerCommands": {"newdriver": "<command>"} to ' + join(h.bridge, "targets.json"));
});

test("two starts issued at the same time return two ids and leave two instances and containers", async t => {
  const h = await harness(t);
  const ids = await Promise.all([h.start(), h.start()]);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(Object.keys(h.instances()).sort(), ["sandbox-" + ids[0], "sandbox-" + ids[1], "src"].sort());
  for (const id of ids) assert.ok(existsSync(containerDir(h.dockerRoot, id)));
});
