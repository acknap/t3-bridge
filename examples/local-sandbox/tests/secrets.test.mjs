// Secrets for one sandbox: local-sandbox.secret-add, secrets and secret-remove, and their delivery by local-sandbox.start.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { dockerCalls, engineCallCount } from "./fakes.mjs";
import { entries, harness, SOURCE } from "./harness.mjs";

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
