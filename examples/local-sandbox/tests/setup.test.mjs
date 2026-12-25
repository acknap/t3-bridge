// local-sandbox.setup, local-sandbox.logins, the terminal command bin/setup.mjs and the plugin.enabled hook.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { dockerCalls, failDocker, hostCalls, installProvider } from "./fakes.mjs";
import { addCommand, collect, entries, harness, plugin, readJson, SOURCE, until, writeJson } from "./harness.mjs";

const ONE = "good-secret-of-driver-one-4711", GITHUB = "github-token-value-0815";
/** Two drivers: `one` stores secrets in variables, with a further variable and files; `two` stores them with a command. */
const SETUP = {
  one: { install: installProvider("onecli"), logins: [
    { id: "key", label: "Key of one", secret: { env: "ONE_KEY" }, hint: "Create it on the page of one.", url: "https://one.example/keys", env: { EXTRA: "extra-value" }, files: { "~/.one/settings.json": { mode: "key" }, "~/.one/note": "text\n" }, check: "onecli --check ONE_KEY" },
    { id: "plan", label: "Plan of one", secret: { env: "ONE_PLAN" }, hint: "Run onecli plan.", check: "onecli --check ONE_PLAN" },
  ] },
  two: { install: installProvider("twocli", ".local/bin"), logins: [{ id: "stored", label: "Key of two", secret: { stdin: "twocli --login" }, hint: "Ask two for it.", check: "twocli --check stored" }] },
};

const GUIDANCE = readJson("config/targets.default.json").githubToken;

/** A prepared fake machine whose bridge knows the two drivers; without a template unless `template`. */
async function machine(t, { template = false } = {}) {
  const h = await harness(t);
  if (!template) rmSync(join(h.data, "template"), { recursive: true });
  h.targets.providerCommands = { one: "onecli", two: "twocli" };
  h.targets.providerSetup = structuredClone(SETUP);
  writeJson(h.env.FAKE_BRIDGE_TARGETS, h.targets);
  h.secrets = join(h.root, "secrets");
  mkdirSync(h.secrets);
  /** The path of a file that holds `text`, as request_secret delivers one. */
  h.secret = (name, text) => { const path = join(h.secrets, name); writeFileSync(path, text, { mode: 0o600 }); return path; };
  h.template = (...path) => join(h.data, "template", ...path);
  return h;
}

/** Every entry below `dir`: its path, mode and content. */
function snapshot(dir) {
  return entries(dir).length === 0 ? [] : readdirSync(dir, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name), stat = lstatSync(path);
    return [path.slice(dir.length), stat.mode, stat.mtimeMs, entry.isFile() ? readFileSync(path, "base64") : null];
  }).sort();
}

/** The files below the test's folder that hold `text`; the fake engine's own log of what its commands read is left out. */
const holders = (h, text) => readdirSync(h.root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).filter(path => !path.startsWith(join(h.dockerRoot, "exec-input")) && readFileSync(path).includes(text));

const full = h => ({ driver: "one", login: "key", secretFile: h.secret("one", ONE + "\n"), githubTokenFile: h.secret("github", GITHUB) });

test("logins lists each driver that has setup data, with its command, its logins and where their secrets come from, and the GitHub token's guidance", async t => {
  const h = await machine(t);
  h.targets.providerSetup.absent = SETUP.one; // A targets.json that replaced providerCommands leaves such entries.
  const logins = {
    one: [{ id: "key", label: "Key of one", hint: "Create it on the page of one.", url: "https://one.example/keys" }, { id: "plan", label: "Plan of one", hint: "Run onecli plan." }],
    two: [{ id: "stored", label: "Key of two", hint: "Ask two for it." }],
  };
  const answer = await h.command("local-sandbox.logins");
  assert.deepEqual(Object.keys(answer.output), ["drivers", "githubToken"]);
  assert.deepEqual(answer.output.githubToken, GUIDANCE);
  assert.ok(GUIDANCE.hint && GUIDANCE.url);
  // An older bridge, whose targets file has no guidance.
  assert.equal((await h.command("local-sandbox.logins", {}, {}, { T3_BRIDGE_CLI: join(h.root, "old", "dist", "cli.js") })).output.githubToken, undefined);
  const list = async () => (await h.command("local-sandbox.logins")).output.drivers;
  assert.deepEqual(await list(), [{ driver: "one", command: "onecli", inTemplate: false, logins: logins.one }, { driver: "two", command: "twocli", inTemplate: false, logins: logins.two }]);
  addCommand(h, "twocli");
  assert.deepEqual((await list()).map(item => item.inTemplate), [false, true]);
  delete h.targets.providerSetup;
  assert.deepEqual(await list(), []);
  h.targets = readJson("config/targets.default.json");
  const defaults = await list();
  assert.deepEqual(defaults.map(item => [item.driver, item.command]), Object.entries(h.targets.providerCommands));
  for (const { driver, logins } of defaults) for (const login of logins) assert.ok(login.hint, driver + " " + login.id);
});

test("setup installs the command, stores the secret, logs in to GitHub, sets the Git identity and checks the login, in this order, and saves the template", async t => {
  const h = await machine(t);
  writeFileSync(join(h.dockerRoot, "probe"), ONE);
  const response = await h.command("local-sandbox.setup", full(h));
  assert.equal(response.ok, true, JSON.stringify(response));
  assert.deepEqual(response.output, { driver: "one", login: "key", command: "onecli", version: "onecli 1.2.3", checked: true });
  assert.match(response.stderr, /onecli 1\.2\.3/);
  assert.deepEqual(readFileSync(h.template("steps.log"), "utf8").trim().split("\n"), [
    "install onecli", "onecli --version",
    "gh auth login --hostname github.com --git-protocol https --with-token", "gh auth setup-git", "gh api user",
    "onecli --check ONE_KEY EXTRA=extra-value",
  ]);
  // The secret is stored between the installation and the GitHub login.
  const execs = dockerCalls(h.dockerRoot).filter(call => call.args[0] === "exec").map(call => call.args.join(" "));
  const at = text => execs.findIndex(line => line.includes(text));
  const places = [at("onecli --version"), execs.findIndex(line => line.endsWith(" store")), at("--with-token")];
  assert.ok(places[0] >= 0 && places[0] < places[1] && places[1] < places[2], String(places));
  assert.equal(readFileSync(h.template(".config", "t3-sandbox", "env"), "utf8"), "ONE_KEY=" + ONE + "\nEXTRA=extra-value\n");
  assert.equal(statSync(h.template(".config", "t3-sandbox", "env")).mode & 0o777, 0o600);
  assert.deepEqual(readJson(h.template(".one", "settings.json")), { mode: "key" });
  assert.equal(readFileSync(h.template(".one", "note"), "utf8"), "text\n");
  const gitconfig = readFileSync(h.template(".gitconfig"), "utf8");
  assert.match(gitconfig, /name = Sam Example\n\s*email = 42\+sam@users\.noreply\.github\.com/);

  // The secrets: in no output, in no argument or host variable, and in no file but the template's and the user's own.
  for (const secret of [ONE, GITHUB]) assert.equal((JSON.stringify(response)).includes(secret), false);
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.probe || call.args.join(" ").includes(GITHUB)), false);
  assert.deepEqual(holders(h, ONE).sort(), [h.template(".config", "t3-sandbox", "env"), join(h.dockerRoot, "probe"), join(h.secrets, "one")].sort());
  assert.deepEqual(holders(h, GITHUB).sort(), [h.template(".config", "gh", "hosts.yml"), join(h.secrets, "github")].sort());
  assert.equal(readFileSync(join(h.secrets, "one"), "utf8"), ONE + "\n", "the files that held the secrets are left alone");
  assert.deepEqual(entries(join(h.dockerRoot, "containers")), []);
  assert.deepEqual(entries(h.data).filter(name => name.startsWith("template")), ["template"]);
  // The container is a template container as template.mjs makes it, without a mount.
  const { args } = dockerCalls(h.dockerRoot).find(call => call.args[0] === "create");
  assert.ok(args.includes("no-new-privileges") && !args.includes("--mount"));
});

test("a failure of each step ends the setup with the step's name and the tool's message, and leaves the template byte-identical", async t => {
  const h = await machine(t);
  assert.equal((await h.command("local-sandbox.setup", full(h))).ok, true);
  const before = snapshot(h.template());
  const two = { driver: "two", login: "stored", secretFile: h.secret("two", "good-two") };
  const cases = {
    "install": [two, targets => { targets.providerSetup.two.install = "echo no network >&2; exit 7"; }, /install step.*exit status 7.*no network/],
    "install, in a pipe": [two, targets => { targets.providerSetup.two.install = "(echo fetched nothing >&2; exit 6) | cat"; }, /install step.*exit status 6.*fetched nothing/],
    "install without the command": [two, targets => { targets.providerSetup.two.install = "true"; }, /install step.*twocli/],
    "login": [{ ...two, secretFile: h.secret("malformed", "malformed-secret-value") }, undefined, /login step.*malformed key \[secret\]/],
    "GitHub login": [{ ...full(h), githubTokenFile: h.secret("bad", "bad-github-token") }, undefined, /GitHub login step.*token \[secret\]: HTTP 401: Bad credentials/],
    "Git identity": [full(h), () => failDocker(h.dockerRoot, [{ cmd: "exec", contains: "gh api user", stderr: "gh: HTTP 502" }]), /Git identity step.*HTTP 502/],
    "check": [{ ...two, secretFile: h.secret("wrong", "wrong-secret-value") }, undefined, /check step.*twocli says: 401: the provider refused \[secret\]$/],
    "saving": [two, () => failDocker(h.dockerRoot, [{ cmd: "exec", contains: "-cf", stderr: "tar: no space" }]), /Saving the template failed.*no space/],
  };
  for (const [name, [input, prepare, pattern]] of Object.entries(cases)) {
    h.targets.providerSetup = structuredClone(SETUP);
    prepare?.(h.targets);
    const response = await h.command("local-sandbox.setup", input);
    assert.equal(response.ok, false, name);
    assert.match(response.error.message, pattern, name);
    assert.doesNotMatch(JSON.stringify(response), /malformed-secret|bad-github|wrong-secret/, name);
    assert.deepEqual(snapshot(h.template()), before, name);
    assert.deepEqual(entries(join(h.dockerRoot, "containers")), [], name);
    assert.deepEqual(entries(h.data).filter(entry => entry.startsWith("template")), ["template"], name);
  }
  // As the bridge reports it: exit status 1.
  h.targets.providerSetup = structuredClone(SETUP);
  const call = await collect("t3-bridge", ["call", "local-sandbox.setup", JSON.stringify({ ...two, secretFile: join(h.secrets, "wrong") })], { env: h.env });
  assert.equal(call.code, 1);
  assert.match(call.stderr, /check step/);
});

test("setup refuses wrong input before it creates a container, and never repeats what a secret file holds", async t => {
  const h = await machine(t);
  const refused = async (input, pattern) => {
    const response = await h.command("local-sandbox.setup", input);
    assert.equal(response.ok, false, JSON.stringify(input));
    assert.match(response.error.message, pattern);
    assert.doesNotMatch(response.error.message, /two words/);
  };
  const good = full(h);
  await refused({}, /driver.*login.*secretFile/);
  await refused({ ...good, driver: "three" }, /three.*one, two/);
  await refused({ ...good, login: "other" }, /other.*key, plan/);
  await refused({ ...good, secretFile: "one" }, /secretFile.*absolute/);
  await refused({ ...good, secretFile: join(h.secrets, "none") }, /secretFile.*ENOENT/);
  await refused({ ...good, secretFile: h.secret("empty", "\n") }, /secretFile.*empty/);
  await refused({ ...good, secretFile: h.secret("words", "two words\n") }, /secretFile.*one word/);
  await refused({ ...good, githubTokenFile: h.secret("empty", "\n") }, /githubTokenFile.*empty/);
  await refused({ ...good, gitName: "a\nb" }, /gitName/);
  for (const wrong of [{ secret: { env: "ONE KEY" } }, { hint: "" }, { url: "http://one.example" }]) {
    h.targets.providerSetup = structuredClone(SETUP);
    Object.assign(h.targets.providerSetup.one.logins[0], wrong);
    await refused(good, /providerSetup.*one/);
  }
  delete h.targets.providerSetup;
  await refused(good, /no setup data.*one/);
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.args[0] === "create"), false);
  assert.equal(existsSync(h.template()), false);
});

test("a setup for a second driver, or a second login, keeps what the template holds", async t => {
  const h = await machine(t, { template: true });
  assert.equal((await h.command("local-sandbox.setup", full(h))).ok, true);
  writeFileSync(h.template(".one", "settings.json"), '{"mode":"other","kept":1}');
  const kept = [["onecli", h.template(".npm-global", "bin", "onecli")], ["login", h.template(".config", "gh", "hosts.yml")], ["identity", h.template(".gitconfig")], ["env", h.template(".config", "t3-sandbox", "env")], ["file", h.template(".one", "settings.json")]]
    .map(([name, path]) => [name, path, readFileSync(path, "utf8")]);
  const second = await h.command("local-sandbox.setup", { driver: "two", login: "stored", secretFile: h.secret("two", "good-two") });
  assert.equal(second.ok, true, JSON.stringify(second));
  for (const [name, path, text] of kept) assert.equal(readFileSync(path, "utf8"), text, name);
  assert.equal(readFileSync(h.template(".login"), "utf8"), "template login");
  assert.equal(readFileSync(h.template(".twocli-login"), "utf8"), "good-two");
  assert.deepEqual((await h.command("local-sandbox.logins")).output.drivers.map(item => item.inTemplate), [true, true]);

  // Another login of the first driver: its check does not see the first login's variables, the first login's secret
  // stays, its further variables go, and a note says that both logins are there.
  const plan = await h.command("local-sandbox.setup", { driver: "one", login: "plan", secretFile: h.secret("plan", "good-plan"), gitName: "Ada", gitEmail: "ada@example.com" });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(readFileSync(h.template(".config", "t3-sandbox", "env"), "utf8"), "ONE_KEY=" + ONE + "\nONE_PLAN=good-plan\n");
  assert.match(plan.stderr, /ONE_KEY/);
  assert.equal(readFileSync(h.template("steps.log"), "utf8").trimEnd().split("\n").at(-1), "onecli --check ONE_PLAN");
  assert.match(readFileSync(h.template(".gitconfig"), "utf8"), /name = Ada\n\s*email = ada@example\.com/);
  // The first login again, with a new key: its line is replaced and its JSON file keeps its other keys.
  const again = await h.command("local-sandbox.setup", { driver: "one", login: "key", secretFile: h.secret("new", "good-new-key") });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(readFileSync(h.template(".config", "t3-sandbox", "env"), "utf8"), "ONE_PLAN=good-plan\nONE_KEY=good-new-key\nEXTRA=extra-value\n");
  assert.deepEqual(readJson(h.template(".one", "settings.json")), { mode: "key", kept: 1 });
});

test("the commands and setup.mjs run without V8's background tasks, whose threads can keep a finished Node process from ending", () => {
  for (const name of ["local-sandbox.mjs", "setup.mjs"]) {
    assert.equal(readFileSync(join(plugin, "bin", name), "utf8").split("\n")[0], "#!/usr/bin/env -S node --single-threaded", name);
  }
  // As the bridge runs a command: the file itself, so its first line counts.
  const { T3_BRIDGE_CLI, ...env } = process.env;
  const answer = spawnSync(join(plugin, "bin", "local-sandbox.mjs"), { env, input: '{"type":"command","name":"local-sandbox.logins","input":{},"targets":{}}', encoding: "utf8" });
  assert.deepEqual(JSON.parse(answer.stdout), { ok: true, output: { drivers: [] } }, answer.stderr);
});

test("a missing default image is built by start and by setup; another missing image is not", async t => {
  const h = await machine(t, { template: true });
  const images = join(h.dockerRoot, "images.json");
  const builds = () => dockerCalls(h.dockerRoot).filter(call => call.args[0] === "build").length;
  h.targets.providerCommands.fakedriver = "fakecli";
  rmSync(images);
  const started = await h.command("local-sandbox.start", { target: SOURCE });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.deepEqual([builds(), readJson(images)], [1, ["t3-sandbox:latest"]]);
  rmSync(images);
  const made = await h.command("local-sandbox.setup", full(h));
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual([builds(), readJson(images)], [2, ["t3-sandbox:latest"]]);
  rmSync(images);
  failDocker(h.dockerRoot, [{ cmd: "build", stderr: "no route to the registry" }]);
  const failed = await h.command("local-sandbox.start", { target: SOURCE });
  assert.match(failed.error.message, /Building the image t3-sandbox:latest failed/);
  for (const [name, input] of [["start", { target: SOURCE }], ["setup", full(h)]]) {
    const other = await h.command("local-sandbox." + name, input, { image: "registry.example/custom:1" });
    assert.equal(other.error.message, "Image: registry.example/custom:1 is missing. Run: docker pull registry.example/custom:1");
  }
  assert.equal(builds(), 3);
});

test("the Template line is ok only with a driver's command, and start names the setup for a driver whose command is absent", async t => {
  const h = await machine(t);
  h.targets.providerCommands.fakedriver = "fakecli";
  h.targets.providerSetup.fakedriver = SETUP.one;
  writeJson(h.env.FAKE_BRIDGE_TARGETS, h.targets);
  const line = async (env = h.env) => (await collect(process.execPath, [join(plugin, "bin", "host-setup.mjs"), "check"], { env })).stdout.toString("utf8").trimEnd().split("\n")[3];
  const setup = new RegExp("^Template: .* Run: " + join(plugin, "bin", "setup.mjs") + "$");
  assert.match(await line(), setup);
  mkdirSync(h.template(".npm-global", "bin"), { recursive: true });
  writeFileSync(h.template(".bashrc"), "");
  assert.match(await line(), setup, "a folder without a command");
  writeFileSync(h.template(".npm-global", "bin", "othertool"), "");
  assert.match(await line(), setup, "a command of no driver");

  const refused = async pattern => {
    const response = await h.command("local-sandbox.start", { target: SOURCE });
    assert.equal(response.ok, false);
    assert.match(response.error.message, pattern);
    assert.equal(response.error.message.includes("\n"), false);
  };
  addCommand(h, "onecli");
  assert.equal(await line(), "Template: ok");
  await refused(/^Template: .*fakecli.*fakedriver.*local-sandbox\.setup '\{"driver": "fakedriver"/);
  // The setup cannot install a command of the user's own: that is the manual way.
  delete h.targets.providerSetup.fakedriver;
  await refused(/^Template: .*fakecli.*fakedriver.*local-sandbox\.setup has no data.*template\.mjs/);
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.args[0] === "create"), false);
  // Without an answer of the bridge the line says so, and still names a command.
  rmSync(h.env.FAKE_BRIDGE_TARGETS);
  assert.match(await line(), /^Template: not known.* Run: t3-bridge call local-sandbox\.logins$/);
});

// The plugin.enabled hook --------------------------------------------------------------------------------------------

const enabled = (h, env = {}) => collect(process.execPath, [join(plugin, "bin", "local-sandbox-enabled.mjs")], {
  cwd: plugin, env: { ...h.env, ...env },
  input: JSON.stringify({ apiVersion: 1, type: "hook", name: "plugin.enabled", plugin: { id: "local-sandbox", dir: plugin, config: {} }, targets: h.targets, event: { pluginId: "local-sandbox" } }) + "\n",
});

test("the plugin.enabled hook writes one line with the next command when a prerequisite is missing, and nothing otherwise or under plugin check", async t => {
  const h = await machine(t);
  const line = async pattern => {
    const result = await enabled(h);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).ok, true);
    assert.match(result.stderr, pattern);
    assert.equal(result.stderr.trimEnd().includes("\n"), false);
  };
  await line(new RegExp("^local-sandbox: .* Run: " + join(plugin, "bin", "setup.mjs") + "\n$"));
  addCommand(h, "twocli");
  const ready = await enabled(h);
  assert.deepEqual([ready.code, ready.stderr], [0, ""]);
  rmSync(join(h.dockerRoot, "networks.json"));
  await line(/^local-sandbox: Host setup: .* Run: .*host-setup\.mjs install\n$/);
  writeFileSync(join(h.dockerRoot, "down"), "");
  await line(/^local-sandbox: Docker: .* Run: sudo systemctl enable --now docker\n$/);

  const calls = dockerCalls(h.dockerRoot).length, before = snapshot(h.home);
  const checked = await enabled(h, { T3_BRIDGE_HOME: "/tmp/t3-bridge-check-abc123", TMPDIR: "/tmp" });
  assert.deepEqual([checked.code, checked.stderr, dockerCalls(h.dockerRoot).length], [0, "", calls]);
  assert.deepEqual(snapshot(h.home), before);
});

// The terminal command -----------------------------------------------------------------------------------------------

const TERMINAL = process.execPath + " " + join(plugin, "bin", "setup.mjs");

/** Runs setup.mjs on a pseudo-terminal and types each answer when its question appears; {code, output}. */
async function terminal(h, answers, env = {}) {
  const child = spawn("script", ["-qec", TERMINAL, "/dev/null"], { env: { ...h.env, TERM: "dumb", ...env }, stdio: ["pipe", "pipe", "inherit"] });
  let output = "", from = 0;
  child.stdout.on("data", data => { output += data; });
  const done = new Promise(resolve => child.on("close", resolve));
  let ended = false;
  done.then(() => { ended = true; });
  try {
    for (const [question, answer] of answers) {
      await until("the question " + question, () => ended || question.test(output.slice(from)));
      assert.equal(ended, false, output);
      from = output.length;
      child.stdin.write(answer);
    }
    return { code: await done, output };
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(error.message + "\nThe terminal showed: " + output);
  }
}

test("setup.mjs asks for the driver, the login, the secret and the GitHub token, says first where each secret comes from, echoes none and saves the template", { skip: spawnSync("script", ["--version"]).status !== 0 }, async t => {
  const h = await machine(t);
  writeFileSync(join(h.dockerRoot, "probe"), ONE);
  const result = await terminal(h, [
    [/2\) two[^]*: $/, "7\r"], [/: $/, "1\r"],
    [/2\) Plan of one[^]*: $/, "1\r"],
    [/Key of one.*: $/, "x\x7f" + ONE + "\r"],
    [/GitHub.*: $/, GITHUB + "\r"],
  ]);
  assert.equal(result.code, 0, result.output);
  const order = ["Create it on the page of one.", "https://one.example/keys", "Key of one (not shown): ", GUIDANCE.hint, GUIDANCE.url, "GitHub token for gh and git"]
    .reduce((found, text) => [...found, result.output.indexOf(text, found.at(-1) ?? 0)], []);
  assert.ok(order.every((at, index) => at >= 0 && at > (order[index - 1] ?? -1)), order + " in " + result.output);
  assert.equal(result.output.includes("Run onecli plan."), false, "only the chosen login's hint");
  for (const secret of [ONE, GITHUB]) assert.equal(result.output.includes(secret), false, "echoed");
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.probe || call.args.join(" ").includes(GITHUB)), false);
  assert.deepEqual(holders(h, ONE).sort(), [h.template(".config", "t3-sandbox", "env"), join(h.dockerRoot, "probe")].sort());
  assert.equal(readFileSync(h.template(".config", "t3-sandbox", "env"), "utf8"), "ONE_KEY=" + ONE + "\nEXTRA=extra-value\n");
  assert.equal(readFileSync(h.template(".config", "gh", "hosts.yml"), "utf8"), GITHUB);
  assert.match(result.output, /onecli 1\.2\.3/);
  assert.equal(hostCalls(h.hostRoot).some(call => call.startsWith("sudo ")), false, "the host setup is there already");

  // One login only: it is not asked for. Ctrl-C at a question changes nothing. An empty GitHub token is left out.
  const before = snapshot(h.template());
  const stopped = await terminal(h, [[/: $/, "two\r"], [/Key of two.*: $/, "half\x03"]]);
  assert.notEqual(stopped.code, 0);
  assert.deepEqual(snapshot(h.template()), before);
  const second = await terminal(h, [[/: $/, "two\r"], [/Key of two.*: $/, "wrong-secret-value\r"], [/GitHub.*: $/, "\r"]]);
  assert.equal(second.code, 1);
  assert.match(second.output, /check step.*the provider refused \[secret\]/);
  assert.deepEqual(snapshot(h.template()), before);
});

test("setup.mjs runs the host setup when it is missing, and without a terminal it names local-sandbox.setup", { skip: spawnSync("script", ["--version"]).status !== 0 }, async t => {
  const h = await machine(t);
  const piped = await collect(process.execPath, [join(plugin, "bin", "setup.mjs")], { env: h.env, input: "one\n" });
  assert.equal(piped.code, 1);
  assert.match(piped.stderr, /terminal.*local-sandbox\.setup/);
  assert.equal(dockerCalls(h.dockerRoot).length, 0);
  rmSync(join(h.hostRoot, "units.json"));
  const result = await terminal(h, [[/: $/, "2\r"], [/Key of two.*: $/, "good-two\r"], [/GitHub.*: $/, "\r"]]);
  assert.equal(result.code, 0, result.output);
  assert.ok(hostCalls(h.hostRoot).some(call => call.startsWith("sudo systemctl enable")));
  assert.equal(readFileSync(h.template(".twocli-login"), "utf8"), "good-two");
  writeFileSync(join(h.dockerRoot, "down"), "");
  const down = await terminal(h, []);
  assert.equal(down.code, 1);
  assert.match(down.output, /Docker: .* Run: sudo systemctl enable --now docker/);
});
