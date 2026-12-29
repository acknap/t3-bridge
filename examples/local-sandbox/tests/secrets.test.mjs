// Secrets for one sandbox: local-sandbox.secret-add, secrets and secret-remove, and their delivery by local-sandbox.start.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { containerDir, dockerCalls, engineCallCount, failDocker } from "./fakes.mjs";
import { collect, entries, harness, plugin, SOURCE, until } from "./harness.mjs";

const mode = path => statSync(path).mode & 0o777;
const TOKEN = "value-of-the-env-secret-4711", KEY = "-----BEGIN INVENTED KEY-----\nline-of-the-path-secret-0815\n\ttab and ümlaut\n-----END INVENTED KEY-----\n";

/** A fake machine with `h.file`, which writes a value to a file as request_secret delivers one, and the store's folder. */
async function machine(t) {
  const h = await harness(t);
  const folder = join(h.root, "given");
  mkdirSync(folder);
  h.store = join(h.data, "secrets");
  h.file = (name, value) => { const path = join(folder, name); writeFileSync(path, value, { mode: 0o600 }); return path; };
  h.ok = async (name, input) => {
    const response = await h.command("local-sandbox." + name, input);
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.output;
  };
  /** Stores `value` under `name` with the delivery `way`. */
  h.add = (name, value, way) => h.ok("secret-add", { name, file: h.file(name, value), ...way });
  /** The error of a refused command, which holds none of `values`. */
  h.refused = async (name, input, pattern, values = []) => {
    const response = await h.command("local-sandbox." + name, input);
    assert.equal(response.ok, false, JSON.stringify(input));
    assert.match(response.error.message, pattern);
    for (const value of values) assert.equal(JSON.stringify(response).includes(value), false, "the value is in " + JSON.stringify(response));
    return response.error.message;
  };
  return h;
}

// The store --------------------------------------------------------------------------------------------------------

test("secret-add stores a value from a file for each way of delivery, with files 0600 in a folder 0700, and prints no value", async t => {
  const h = await machine(t);
  const cases = [
    [{ env: "DEPLOY_TOKEN" }, TOKEN + "\n", TOKEN, { env: "DEPLOY_TOKEN" }],
    [{ path: ".ssh/id_ed25519" }, KEY, KEY, { path: ".ssh/id_ed25519" }],
    [{ github: true }, "invented-github-token\n", "invented-github-token", "github"],
  ];
  for (const [index, [way, given, kept, delivery]] of cases.entries()) {
    const name = "secret-" + index, file = h.file(name, given);
    const response = await h.command("local-sandbox.secret-add", { name, file, ...way });
    assert.deepEqual(response.output, { name, delivery, bytes: Buffer.byteLength(kept) }, JSON.stringify(response));
    assert.equal(JSON.stringify(response).includes(kept.trim().split("\n")[0]), false);
    assert.equal(readFileSync(file, "utf8"), given, "the file it was given is unchanged");
    assert.equal(entries(h.store).filter(entry => readFileSync(join(h.store, entry), "utf8") === kept).length, 1, name);
  }
  assert.equal(mode(h.store), 0o700);
  assert.equal(entries(h.store).length, 6, "a value file and a description file for each secret");
  for (const entry of entries(h.store)) assert.equal(mode(join(h.store, entry)), 0o600, entry);
});

test("a path value is stored byte for byte, a path is kept in its plain form, and the largest value is accepted", async t => {
  const h = await machine(t);
  const bytes = Buffer.from([0, 255, 10, 13, 10, 10]);
  assert.deepEqual(await h.add("bytes", bytes, { path: "./keys//blob" }), { name: "bytes", delivery: { path: "keys/blob" }, bytes: 6 });
  assert.ok(entries(h.store).some(entry => readFileSync(join(h.store, entry)).equals(bytes)));
  assert.equal((await h.add("large", "x".repeat(65536) + "\n", { env: "LARGE" })).bytes, 65536);
  assert.equal((await h.add("large-file", "x".repeat(65536), { path: "large" })).bytes, 65536);
});

test("secret-add refuses what the decisions exclude, with a message that holds no value, and stores nothing", async t => {
  const h = await machine(t);
  const good = { name: "good", file: h.file("good", TOKEN), env: "GOOD" };
  const refused = (input, pattern) => h.refused("secret-add", { ...good, ...input }, pattern, [TOKEN]);
  const none = { env: undefined };
  for (const name of [undefined, 7, "", "-a", "Upper", "under_score", "dot.dot", "../up", "a".repeat(33), "a\n"]) await refused({ name }, /^name must/);
  await refused({ file: undefined }, /^file must be the absolute path/);
  await refused({ file: "relative/file" }, /^file must be the absolute path/);
  await refused({ file: TOKEN }, /^file must be the absolute path/);
  await refused({ file: join(h.root, "none") }, /^file .*ENOENT/);
  await refused({ file: h.root }, /^file .*not a regular file/);
  await refused({ file: h.file("empty", "") }, /empty/);
  await refused({ file: h.file("newline", "\n") }, /empty/);
  await refused({ ...none, path: "empty", file: h.file("empty", "") }, /empty/);
  await refused({ file: h.file("large", TOKEN + "x".repeat(65536 - TOKEN.length + 1)) }, /64 KiB/);
  await refused({ ...none, path: "large", file: h.file("larger", TOKEN + "x".repeat(65536 - TOKEN.length) + "\n") }, /64 KiB/);
  await refused(none, /exactly one of/);
  await refused({ path: "a" }, /exactly one of/);
  await refused({ github: true }, /exactly one of/);
  await refused({ ...none, path: "a", github: true }, /exactly one of/);
  await refused({ ...none, github: "yes" }, /github must be true/);
  for (const env of ["PATH", "HOME", "T3_X", "T3CODE_X", "T3_BRIDGE_CALL_TOKEN", "T3_MCP_URL", "T3CODE_THREAD_ID"]) await refused({ env }, /^env .*not allowed/);
  for (const env of ["", 7, "lower", "Mixed", "1X", "A-B", "A B", "A=B", "A\n"]) await refused({ env }, /^env must/);
  for (const value of [TOKEN + "\n" + TOKEN, "\n" + TOKEN, TOKEN + "\n\n", TOKEN + "\r\n", TOKEN + "\0"]) await refused({ file: h.file("lines", value) }, /one line/);
  await refused({ ...none, github: true, file: h.file("lines", TOKEN + "\n" + TOKEN) }, /one line/);
  await refused({ ...none, github: true, file: h.file("words", TOKEN + " " + TOKEN) }, /one word/);
  for (const path of ["", 7, "/etc/passwd", "..", "../up", "a/../../b", "a/..", "a/", "a/.", ".", "~/.ssh/key", "a\nb"]) await refused({ ...none, path }, /^path must/);
  for (const path of [".config/t3-sandbox", ".config/t3-sandbox/env", "./.config//t3-sandbox/./env"]) await refused({ ...none, path }, /^path .*\.config\/t3-sandbox/);
  assert.deepEqual(entries(h.store), []);
  assert.deepEqual(await h.ok("secrets"), []);
});

test("a 21st secret is refused, a stored one is replaced also then, and a removal makes room", async t => {
  const h = await machine(t);
  for (let i = 1; i <= 20; i++) await h.add("s" + i, TOKEN, { env: "V" + i });
  const last = { name: "s21", file: h.file("s21", TOKEN), env: "V21" };
  await h.refused("secret-add", last, /20 secrets/, [TOKEN]);
  assert.equal((await h.ok("secrets")).length, 20);
  await h.add("s20", "new value", { env: "V20" });
  await h.ok("secret-remove", { name: "s1" });
  await h.ok("secret-add", last);
  assert.equal((await h.ok("secrets")).length, 20);
});

test("secrets lists name, delivery, size and time of each secret by name and no value; a second secret-add replaces, secret-remove deletes", async t => {
  const h = await machine(t);
  assert.deepEqual(await h.ok("secrets"), []);
  const before = Date.now() - 1000;
  await h.add("b", KEY, { path: ".ssh/key" });
  await h.add("a-b", "invented-github-token", { github: true });
  await h.add("a", TOKEN, { env: "OLD_NAME" });
  await h.add("a", "short", { env: "NEW_NAME" });
  const list = await h.ok("secrets");
  assert.deepEqual(list.map(({ stored, ...rest }) => rest), [
    { name: "a", delivery: { env: "NEW_NAME" }, bytes: 5 },
    { name: "a-b", delivery: "github", bytes: 21 },
    { name: "b", delivery: { path: ".ssh/key" }, bytes: Buffer.byteLength(KEY) },
  ]);
  for (const { stored } of list) {
    assert.match(stored, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(Date.parse(stored) >= before && Date.parse(stored) <= Date.now());
  }
  for (const value of ["short", "invented-github-token", "line-of-the-path-secret"]) assert.equal(JSON.stringify(list).includes(value), false);
  const kept = () => entries(h.store).map(entry => readFileSync(join(h.store, entry), "utf8"));
  assert.equal(kept().includes(TOKEN), false, "the replaced value is gone");
  assert.ok(kept().includes("short"));

  assert.deepEqual(await h.ok("secret-remove", { name: "a" }), { name: "a", removed: true });
  assert.equal(kept().includes("short"), false);
  assert.equal(entries(h.store).length, 4);
  assert.deepEqual((await h.ok("secrets")).map(({ name }) => name), ["a-b", "b"]);
  await h.refused("secret-remove", { name: "a" }, /secret a is not stored/);
  for (const name of [undefined, "../b", "B"]) await h.refused("secret-remove", { name }, /^name must/);
  assert.equal(entries(h.store).length, 4);
});

test("under plugin check the three commands do nothing with {}", async t => {
  const h = await machine(t);
  const home = join(h.root, "t3-bridge-check-x");
  mkdirSync(home);
  for (const name of ["secret-add", "secrets", "secret-remove"]) {
    const response = await h.command("local-sandbox." + name, {}, {}, { T3_BRIDGE_HOME: home, TMPDIR: h.root });
    assert.equal(response.ok, true, JSON.stringify(response));
  }
  assert.deepEqual(entries(home), []);
  assert.equal(existsSync(h.store), false);
  assert.equal(engineCallCount(h.dockerRoot), 0);
});

// start with secrets -----------------------------------------------------------------------------------------------

const creates = h => dockerCalls(h.dockerRoot).filter(call => call.args[0] === "create");
const startWith = (h, secrets, ...rest) => h.command("local-sandbox.start", { target: SOURCE, ...(secrets === undefined ? {} : { secrets }) }, ...rest);

test("start records the names of its secrets and list shows them; without secrets the list is empty", async t => {
  const h = await machine(t);
  await h.add("a", TOKEN, { env: "ONE" });
  await h.add("b", KEY, { path: ".ssh/key" });
  const id = (await startWith(h, ["a", "b"])).output.sandbox, plain = (await startWith(h)).output.sandbox;
  assert.deepEqual(h.record(id).secrets, ["a", "b"]);
  const listed = Object.fromEntries((await h.ok("list")).map(run => [run.sandbox, run.secrets]));
  assert.deepEqual(listed, { [id]: ["a", "b"], [plain]: [] });
  // The record of a sandbox that an earlier version started has no such field.
  const { secrets, ...earlier } = h.record(plain);
  writeFileSync(h.recordFile(plain), JSON.stringify(earlier));
  assert.deepEqual((await h.ok("list")).find(run => run.sandbox === plain).secrets, []);
});

test("start refuses a secret that is not stored, a wrong list and two secrets for one place before any container is created", async t => {
  const h = await machine(t);
  await h.add("one", TOKEN, { env: "ONE" });
  await h.add("also-one", TOKEN, { env: "ONE" });
  await h.add("key", KEY, { path: ".ssh/key" });
  await h.add("also-key", KEY, { path: ".ssh//key" });
  await h.add("git", TOKEN, { github: true });
  await h.add("gh-token", TOKEN, { env: "GH_TOKEN" });
  const refused = (secrets, pattern) => h.refused("start", { target: SOURCE, secrets }, pattern, [TOKEN, "line-of-the-path-secret"]);
  await refused(["one", "absent"], /secret absent is not stored/);
  for (const wrong of ["one", { one: true }, null, [7], ["One"], ["../runs"]]) await refused(wrong, /^secrets must be a list of names/);
  await refused(["one", "also-one"], /secrets one and also-one .*variable ONE/);
  await refused(["key", "one", "also-key"], /secrets key and also-key .*path \.ssh\/key/);
  await refused(["git", "gh-token"], /secrets git and gh-token .*variable GH_TOKEN/);
  await refused(["one", "one"], /secret one .*twice/);
  assert.deepEqual(creates(h), []);
  assert.deepEqual(entries(join(h.data, "runs")), []);
});

// Delivery -----------------------------------------------------------------------------------------------------------

const GITHUB = "invented-github-token-0042";
const VALUES = [TOKEN, KEY, GITHUB];
const homeOf = (h, id) => join(containerDir(h.dockerRoot, id), "home");
const envFile = (h, id) => join(homeOf(h, id), ".config", "t3-sandbox", "env");
/** What the fake engine read on the standard input of each `docker exec`. */
const inputs = h => entries(join(h.dockerRoot, "exec-input")).map(name => readFileSync(join(h.dockerRoot, "exec-input", name)));

/** Stores one secret of each way of delivery: deploy (env), key (path) and github. */
async function threeSecrets(h) {
  await h.add("deploy", TOKEN + "\n", { env: "DEPLOY_TOKEN" });
  await h.add("key", KEY, { path: ".ssh/keys/deploy" });
  await h.add("github", GITHUB + "\n", { github: true });
}

/** Whether `bytes` hold `value`, or its first or a middle line, or its base64 form. */
const holds = (bytes, value) => [value, ...value.trim().split("\n").filter(line => line.length > 12), Buffer.from(value).toString("base64")].some(form => bytes.includes(form));

/**
 * The files of the fake machine that hold a part of `value`: neither the store and the files that were given to
 * secret-add, nor what the engine read on standard input, nor the home folders of the sandboxes `having` it.
 */
function holders(h, value, having = []) {
  const allowed = [h.store, join(h.root, "given"), join(h.dockerRoot, "exec-input"), ...having.map(id => homeOf(h, id))];
  return readdirSync(h.root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    .filter(path => !allowed.some(folder => path.startsWith(folder + "/")) && holds(readFileSync(path), value));
}

/** Runs `script` in the sandbox as T3 runs the provider there; returns its standard output. */
async function asProvider(h, id, script) {
  const result = await collect(process.execPath, [join(plugin, "bin", "sandbox-provider.mjs"), "--run", script], { cwd: h.home, env: { ...h.env, T3_SANDBOX_RUN: id }, input: "" });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.toString("utf8");
}

test("a sandbox gets exactly the secrets it was named: a variable, a file and the GitHub setup; another sandbox gets none", async t => {
  const h = await machine(t);
  writeFileSync(join(h.data, "template", ".config", "t3-sandbox", "env"), "LOGIN=from the template\nDEPLOY_TOKEN=older");
  await threeSecrets(h);
  await h.add("other", "value-nobody-named", { env: "OTHER" });
  const given = await startWith(h, ["deploy", "key", "github"]), plain = await startWith(h);
  assert.equal(given.ok && plain.ok, true, JSON.stringify([given, plain]));
  const id = given.output.sandbox, without = plain.output.sandbox;

  assert.equal(readFileSync(envFile(h, id), "utf8"), "LOGIN=from the template\nDEPLOY_TOKEN=older\nDEPLOY_TOKEN=" + TOKEN + "\nGH_TOKEN=" + GITHUB + "\n");
  assert.equal(mode(envFile(h, id)), 0o600);
  const file = join(homeOf(h, id), ".ssh", "keys", "deploy");
  assert.equal(readFileSync(file, "utf8"), KEY);
  assert.equal(mode(file), 0o600);
  for (const folder of [".ssh", ".ssh/keys"]) assert.equal(mode(join(homeOf(h, id), folder)), 0o700, folder);
  assert.equal(await asProvider(h, id, 'printf "%s|%s|%s" "$LOGIN" "$DEPLOY_TOKEN" "$GH_TOKEN"'), ["from the template", TOKEN, GITHUB].join("|"));
  // git asks gh for the token; the identity is that of the token's account.
  assert.deepEqual(readFileSync(join(homeOf(h, id), "steps.log"), "utf8").trim().split("\n"), ["gh auth setup-git", "gh api user"]);
  assert.match(await asProvider(h, id, "git config --global --list"), /credential\.https:\/\/github\.com\.helper=!.*gh auth git-credential\nuser\.name=Sam Example\nuser\.email=42\+sam@users\.noreply\.github\.com/);

  assert.equal(readFileSync(envFile(h, without), "utf8"), "LOGIN=from the template\nDEPLOY_TOKEN=older");
  for (const path of [".ssh", ".gitconfig", "steps.log"]) assert.equal(existsSync(join(homeOf(h, without), path)), false, path);
  for (const value of [...VALUES, "value-nobody-named"]) assert.deepEqual(holders(h, value, [id]), [], "outside the sandbox that was given it");
  assert.equal(holds(readFileSync(envFile(h, id)), "value-nobody-named"), false);
});

test("a value reaches the sandbox on the standard input of docker exec only, and is in no argument, variable, record, log or output", async t => {
  const h = await machine(t);
  await threeSecrets(h);
  const outputs = [];
  for (const value of VALUES) {
    // The fake engine notes whether an argument, a variable for the container or one of its own holds this text.
    writeFileSync(join(h.dockerRoot, "probe"), value.trim().split("\n")[1] ?? value);
    outputs.push(await startWith(h, ["deploy", "key", "github"]));
  }
  rmSync(join(h.dockerRoot, "probe"));
  assert.ok(outputs.every(output => output.ok), JSON.stringify(outputs));
  const ids = outputs.map(output => output.output.sandbox);
  await asProvider(h, ids[0], "true");
  outputs.push(await h.command("local-sandbox.list"), await h.command("local-sandbox.secrets"));
  await until("the status file is written", () => existsSync(join(h.data, "page", "status.json")));
  const calls = dockerCalls(h.dockerRoot);
  assert.equal(calls.some(call => call.probe), false);
  for (const value of VALUES) {
    assert.equal(inputs(h).filter(input => input.includes(value)).length, 3, "once for each sandbox, as it is");
    for (const { args } of calls) assert.equal(args.some(arg => holds(arg, value)), false, args.join(" "));
    assert.equal(holds(JSON.stringify(outputs), value), false);
    assert.deepEqual(holders(h, value, ids), []);
  }
  for (const id of ids) for (const path of [h.recordFile(id), join(h.data, "leases", id + ".json"), join(h.data, "runs", id, "relay.log")]) assert.ok(existsSync(path), path);
});

test("a github secret keeps the Git identity a sandbox has, also one that a path secret brings, and asks GitHub for the missing part only", async t => {
  const h = await machine(t);
  await h.add("github", GITHUB, { github: true });
  await h.add("identity", "[user]\n\tname = Ada\n\temail = ada@example.com\n", { path: ".gitconfig" });
  const id = (await startWith(h, ["github", "identity"])).output.sandbox;
  assert.equal(readFileSync(join(homeOf(h, id), "steps.log"), "utf8"), "gh auth setup-git\n");
  assert.match(await asProvider(h, id, "git config --global --list"), /^user\.name=Ada\nuser\.email=ada@example\.com\ncredential\./);
  writeFileSync(join(h.data, "template", ".gitconfig"), "[user]\n\tname = Bea\n");
  const other = (await startWith(h, ["github"])).output.sandbox;
  assert.equal(await asProvider(h, other, "git config user.name; git config user.email"), "Bea\n42+sam@users.noreply.github.com\n");
});

test("a named secret wins over a variable of the same name that passEnv lets through", async t => {
  const h = await machine(t);
  await h.add("deploy", TOKEN, { env: "PASS_ME" });
  h.env.PASS_ME = "from this machine";
  const id = (await startWith(h, ["deploy"])).output.sandbox, plain = (await startWith(h)).output.sandbox;
  assert.equal(await asProvider(h, id, 'printf %s "$PASS_ME"'), TOKEN);
  assert.equal(await asProvider(h, plain, 'printf %s "$PASS_ME"'), "from this machine");
});

test("a delivery that fails makes start fail with the secret's name and no value, and leaves nothing of the sandbox", async t => {
  const h = await machine(t);
  await threeSecrets(h);
  await h.add("bad", "bad-invented-token", { github: true });
  await h.add("folder", KEY, { path: ".config" });
  const cases = [
    [["deploy"], /secret deploy .*exit status 1.*no space: \[secret\]/, { cmd: "exec", contains: " env DEPLOY_TOKEN", stderr: "no space: " + TOKEN }],
    [["deploy", "key"], /secret key .*exit status 1/, { cmd: "exec", contains: " path .ssh/keys/deploy" }],
    [["github"], /secret github .*exit status 4.*says no/, { cmd: "exec", contains: "gh auth setup-git", status: 4, stderr: "gh says no" }],
    [["bad"], /secret bad .*token \[secret\]: HTTP 401/],
    [["folder"], /secret folder .*\.config/],
  ];
  for (const [names, pattern, rule] of cases) {
    if (rule) failDocker(h.dockerRoot, [rule]);
    const message = await h.refused("start", { target: SOURCE, secrets: names }, pattern, [...VALUES, "bad-invented-token", "line-of-the-path-secret"]);
    assert.deepEqual(entries(join(h.dockerRoot, "containers")), [], message);
    assert.deepEqual(Object.keys(h.instances()), ["src"], message);
    for (const folder of ["runs", "leases", "locks"]) assert.deepEqual(entries(join(h.data, folder)), [], message + ": " + folder);
  }
  for (const value of VALUES) assert.deepEqual(holders(h, value), []);
  assert.equal((await h.ok("secrets")).length, 5, "the store is as it was");
});

test("a sandbox keeps a secret that was removed or replaced in the store, and stop leaves no copy outside the store", async t => {
  const h = await machine(t);
  await threeSecrets(h);
  const id = (await startWith(h, ["deploy", "key", "github"])).output.sandbox;
  await asProvider(h, id, "true");
  await h.ok("secret-remove", { name: "deploy" });
  await h.add("github", "a-newer-github-token", { github: true });
  assert.equal(await asProvider(h, id, 'printf "%s|%s" "$DEPLOY_TOKEN" "$GH_TOKEN"'), TOKEN + "|" + GITHUB);
  assert.deepEqual((await h.ok("list"))[0].secrets, ["deploy", "key", "github"]);
  assert.deepEqual(await h.ok("stop", { sandbox: id }), { sandbox: id, state: "deleted" });
  assert.equal(existsSync(containerDir(h.dockerRoot, id)), false);
  for (const value of VALUES) assert.deepEqual(holders(h, value), []);
  assert.deepEqual((await h.ok("secrets")).map(({ name }) => name), ["github", "key"]);
});
