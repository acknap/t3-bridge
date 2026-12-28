import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { build, findApp, parseArguments } from "../desktop/t3-widgets.mjs";
import { app, put, temporary, tree } from "./harness.mjs";

const command = resolve("examples/widgets/desktop/t3-widgets.mjs");
// Shaped like the index.html of the v0.1.18 client: an inline script first, then the app's module, then one in the body.
const index = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <script>
      (() => { document.documentElement.dataset.boot = "é"; })();
    </script>
    <script type="module" crossorigin src="/assets/index-DUCFexyl.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-a1.css">
  </head>
  <body>
    <div id="root"></div>
    <script>void 0;</script>
  </body>
</html>
`;
const client = { "index.html": index, "assets/index-DUCFexyl.js": "one", "assets/old-1.js": "old", "assets/f.woff2": "font" };

/** Runs the command with a home folder of its own, on a machine where no app is installed. */
function run(home, ...args) {
  return spawnSync(process.execPath, [command, ...args], {
    // Without a PATH no scheduler of this computer can be called.
    encoding: "utf8", env: { ...process.env, PATH: "", HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), ProgramFiles: join(home, "programs") },
  });
}

test("a first install writes the client, the script and a record, into a missing and into an empty folder", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  mkdirSync(join(root, "empty"));
  for (const out of [join(root, "missing", "folder"), join(root, "empty")]) {
    const result = run(root, "install", "--app", path, "--out", out);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(out));
    assert.match(result.stdout, /View → Use Custom Frontend…/);
    const written = tree(out);
    assert.deepEqual(Object.keys(written).sort(), [...Object.keys(client), "t3-widgets.js", ".t3-widgets.json"].sort());
    for (const name of Object.keys(client)) if (name !== "index.html") assert.equal(written[name].toString(), client[name]);
    const record = JSON.parse(written[".t3-widgets.json"]);
    assert.equal(record.appVersion, "0.1.18");
    assert.deepEqual(record.files, Object.keys(written).filter(name => name !== ".t3-widgets.json").sort());
  }
});

test("without --out the folder is t3-widgets-frontend in the home folder", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  assert.equal(run(root, "install", "--app", path).status, 0);
  assert.ok(tree(join(root, "t3-widgets-frontend"))["index.html"]);
});

test("a second install replaces the files, writes index.html after every other file, and only then deletes the stale one", async t => {
  const root = temporary(t);
  const out = join(root, "out");
  const first = await app(root, client);
  build({ app: first.app, out });
  writeFileSync(join(out, "added-by-hand.txt"), "kept");
  const { "assets/old-1.js": _, ...kept } = client;
  const second = await app(root, { ...kept, "assets/index-DUCFexyl.js": "two", "assets/new-2.js": "new" }, { version: "0.1.19" });
  const steps = [];
  build({ app: second.app, out }, {
    write: (path, content) => { steps.push("write " + path.slice(out.length + 1).replaceAll("\\", "/")); writeFileSync(path, content); },
    remove: path => { steps.push("remove " + path.slice(out.length + 1).replaceAll("\\", "/")); rmSync(path, { force: true }); },
  });
  assert.deepEqual(steps.slice(-2), ["write index.html", "remove assets/old-1.js"]);
  assert.equal(steps.filter(step => step === "write index.html").length, 1);
  const written = tree(out);
  assert.equal(written["assets/index-DUCFexyl.js"].toString(), "two");
  assert.equal(written["assets/new-2.js"].toString(), "new");
  assert.equal(written["assets/old-1.js"], undefined);
  assert.equal(written["added-by-hand.txt"].toString(), "kept");
  assert.equal(JSON.parse(written[".t3-widgets.json"]).appVersion, "0.1.19");
  assert.equal(written["index.html"].toString().split("t3-widgets.js").length, 2);
});

test("a non-empty folder without .t3-widgets.json is refused and stays as it was", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  const out = join(root, "foreign");
  put(out, { "index.html": "someone's page", "deep/file.txt": "x" });
  const before = tree(out);
  const result = run(root, "install", "--app", path, "--out", out);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(out));
  assert.deepEqual(tree(out), before);
});

test("without an installed app, and with an --app that holds none, the command fails and names --app", async t => {
  const root = temporary(t);
  for (const args of [[], ["--app", root]]) {
    const result = run(root, "install", "--out", join(root, "out"), ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--app/);
    assert.throws(() => tree(join(root, "out")));
  }
});

test("the app is searched at the installers' default places, on Windows and on macOS", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  const windows = { LOCALAPPDATA: join(root, "local"), ProgramFiles: join(root, "programs") };
  for (const place of [join(windows.LOCALAPPDATA, "Programs", "t3code"), join(windows.ProgramFiles, "t3code")]) {
    mkdirSync(dirname(place), { recursive: true });
    renameSync(path, place);
    assert.equal(findApp(undefined, { platform: "win32", env: windows, home: root }), join(place, "resources", "server.asar"));
    renameSync(place, path);
  }
  const bundle = join(root, "Applications", "T3 Code (Beta).app", "Contents", "Resources");
  put(bundle, { "app.asar": "" });
  assert.equal(findApp(undefined, { platform: "darwin", env: {}, home: root }), join(bundle, "app.asar"));
  assert.equal(findApp(join(root, "Applications", "T3 Code (Beta).app"), { platform: "linux", env: {}, home: root }), join(bundle, "app.asar"));
  assert.throws(() => findApp(undefined, { platform: "linux", env: {}, home: root }), /--app/);
});

test("a wrong command or option is refused with a message, --probe-port among them", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  for (const [args, message] of [
    [["install", "--other"], /--other/], [["install", "--out"], /--out/], [["install", "stray"], /stray/], [["remove"], /Unknown command: remove/], [[], /install/],
    [["install", "--app", path, "--out", join(root, "out"), "--probe-port", "8080"], /Unknown option: --probe-port/],
  ]) {
    assert.throws(() => parseArguments(args), message, args.join(" "));
    const result = run(root, ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
  assert.throws(() => tree(join(root, "out")));
});

test("the script names no plugin and forwards no port", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, client);
  build({ app: path, out: join(root, "out") });
  assert.doesNotMatch(readFileSync(join(root, "out", "t3-widgets.js"), "utf8"), /local-sandbox|forwardPort|probePort/);
});

test("index.html gains exactly one line: a plain script tag in the head before the app's first script", async t => {
  const root = temporary(t);
  for (const [name, source] of Object.entries({ lf: index, crlf: index.replaceAll("\n", "\r\n") })) {
    const { app: path } = await app(root, { ...client, "index.html": source });
    const out = join(root, name);
    build({ app: path, out });
    build({ app: path, out });
    const end = name === "lf" ? "\n" : "\r\n";
    const before = source.split(end), after = readFileSync(join(out, "index.html"), "utf8").split(end);
    const at = after.findIndex(line => line.includes("t3-widgets.js"));
    assert.equal(after[at].trim(), '<script src="/t3-widgets.js"></script>');
    assert.equal(at, before.findIndex(line => line.includes("<script")));
    assert.deepEqual(after.toSpliced(at, 1), before);
  }
});

test("an index.html without a head is refused and nothing is written", async t => {
  const root = temporary(t);
  const { app: path } = await app(root, { ...client, "index.html": "<!doctype html><body><script>1</script></body>" });
  const result = run(root, "install", "--app", path, "--out", join(root, "out"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /index\.html.*<head>/);
  assert.throws(() => tree(join(root, "out")));
});
