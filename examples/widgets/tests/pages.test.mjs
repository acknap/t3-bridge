import assert from "node:assert/strict";
import test from "node:test";
import { connect, contents, data, environment, exit, failed, folder, host, ledger, ledgerPath, openPage, openServed, pageJson, plugins, serve, settle, threePlugins } from "./page.mjs";

const json = id => folder(id) + "/page/page.json", html = id => folder(id) + "/page/page.html";
const own = page => page.labels().filter(label => !["Settings", "Usage", "Wrapped 2026"].includes(label));

test("only the ledger, the page files, the data they name and the server's own figures are asked for", async () => {
  const { page, socket, asked } = await openServed(threePlugins());
  assert.deepEqual(asked, [ledgerPath, json("alpha"), json("beta"), html("alpha")]);
  await page.open("Alpha page");
  assert.deepEqual(asked.slice(4).sort(), [ledgerPath, json("alpha"), json("beta"), html("alpha"), data("alpha", "status.json"), "server.getHostResources"].sort());
  for (const { id, ...request } of socket.sent) {
    assert.equal(typeof id, "string"); // the app numbers its requests, so an id that is text cannot be one of them
    assert.deepEqual(request, request.tag === "server.getHostResources" ? { _tag: "Request", tag: request.tag, payload: {}, headers: [] }
      : { _tag: "Request", tag: "projects.readFile", payload: { cwd: "~/.t3-bridge", relativePath: request.payload.relativePath, allowMissing: true }, headers: [] });
  }
});

test("of an enabled plugin with a page, an enabled one without and a disabled one with, exactly the first gives a page", async () => {
  const { page } = await openServed(threePlugins());
  assert.deepEqual(own(page), ["Alpha page"]);
  await page.open("Alpha page");
  const [part] = page.parts();
  page.load(part.frame);
  assert.deepEqual(part.frame.posted.at(-1).data.data, { "status.json": { count: 1 } });
  await page.openDetails();
  assert.match(page.rows()[json("beta")], /missing/);
  assert.match(page.rows()[json("alpha")], /^\d\d:\d\d:\d\d OK$/);
});

test("every page.json that breaks the rules, and a page.html that is too long, gives no item and a reason", async () => {
  const cases = {
    "not JSON": ["{", /JSON/],
    "not an object": ["[]", /version/],
    "null": ["null", /version/],
    "another version": [pageJson("Beta", { version: 2 }), /version/],
    "no label": [pageJson(undefined), /label/],
    "an empty label": [pageJson(""), /label/],
    "a label of 25 characters": [pageJson("x".repeat(25)), /label/],
    "a label that is no text": [pageJson(7), /label/],
    "no data": [pageJson("Beta", { data: undefined }), /data/],
    "9 data names": [pageJson("Beta", { data: Array.from({ length: 9 }, (_, index) => index + ".json") }), /8/],
    ...Object.fromEntries(["../ledger.json", "a/../../b.json", "/etc/hosts", "~/.ssh/config", "", 5].map(name => ["the data name " + name, [pageJson("Beta", { data: [name] }), /data/]])),
  };
  const tooLong = "x".repeat(256 * 1024 + 1);
  const pages = { "too long": [tooLong, /256 KiB/], "too long in bytes": ["é".repeat(128 * 1024 + 1), /256 KiB/], truncated: [{ ...contents(html("beta"), "x"), truncated: true }, /256 KiB/] };
  const files = plugins({ alpha: "Alpha page", beta: "Beta" });
  for (const [path, all] of [[json("beta"), cases], [html("beta"), pages]]) {
    for (const [name, [file, reason]] of Object.entries(all)) {
      const { page, asked } = await openServed({ ...files, [path]: file });
      assert.deepEqual(own(page), ["Alpha page"], name);
      await page.open("Alpha page");
      await page.openDetails();
      assert.match(page.rows()[path], reason, name);
      assert.ok(!asked.some(path => path.includes("data/beta") || /\.\.|\.ssh|etc/.test(path)), name);
    }
  }
  const { page } = await openServed({ ...files, [json("beta")]: pageJson("x".repeat(24), { data: Array.from({ length: 8 }, (_, index) => "deep/" + index + ".json") }), [html("beta")]: "x".repeat(256 * 1024) });
  assert.deepEqual(own(page), ["Alpha page", "x".repeat(24)]);
});

test("a ledger entry whose id or folder could lead elsewhere is not read", async () => {
  const { asked } = await openServed({ [ledgerPath]: JSON.stringify({ version: 1, plugins: { "../x": { dir: "/a", status: "enabled" }, one: { dir: "relative", status: "enabled" }, two: { status: "enabled" }, three: null } }) });
  assert.deepEqual(asked, [ledgerPath]);
});

test("a data file that is missing, longer than 1 MiB, not JSON or not readable gives null and a reason, and the page is still shown", async () => {
  const path = data("alpha", "status.json");
  for (const [file, reason] of [
    [undefined, /missing/], [{ ...contents(path, "{}"), truncated: true }, /1 MiB/], ["{", /JSON/],
    [id => [failed(id, { _tag: "Fail", error: { message: "Permission denied" } })], /Permission denied/], [id => [failed(id, { _tag: "Die", defect: "boom" })], /boom/],
  ]) {
    const { page } = await openServed({ ...threePlugins(), [path]: file });
    await page.open("Alpha page");
    const [{ frame }] = page.parts();
    page.load(frame);
    assert.deepEqual(frame.posted.at(-1).data.data, { "status.json": null });
    await page.openDetails();
    assert.match(page.rows()[path], reason);
  }
});

test("a missing ledger gives no page and no error; replies that arrive in parts are put together and kept from the app", async () => {
  const none = await openServed({});
  assert.deepEqual(own(none.page), []);
  assert.deepEqual(none.asked, [ledgerPath]);

  const long = "<p>" + "long ".repeat(200) + "</p>";
  const { page, socket } = await openServed({ ...threePlugins(), [html("alpha")]: id => {
    const whole = JSON.stringify(exit(id, contents(html("alpha"), long)));
    return ["\u001e" + whole.slice(0, 90), "\u001e" + whole.slice(90, 700), whole.slice(700)];
  } });
  await page.open("Alpha page");
  assert.ok(page.parts()[0].frame.getAttribute("srcdoc").includes("long long"));
  assert.equal(socket.app.length, 1); // the server's welcome
});

test("the ledger and page.json are read again every 60 seconds, and everything every 10 seconds while a window is open", async () => {
  const { page, asked } = await openServed(threePlugins());
  const background = [ledgerPath, json("alpha"), json("beta")];
  asked.length = 0;
  await page.clock.pass(59_999);
  assert.deepEqual(asked, []);
  await page.clock.pass(1);
  assert.deepEqual(asked, background);
  await page.open("Alpha page");
  const everything = [...background, html("alpha"), data("alpha", "status.json"), "server.getHostResources"].sort();
  for (let round = 0; round < 3; round++) {
    asked.length = 0;
    await page.clock.pass(10_000);
    assert.deepEqual([...asked].sort(), everything);
  }
  page.close();
  asked.length = 0;
  await page.clock.pass(59_999);
  assert.deepEqual(asked, []);
  await page.clock.pass(1);
  assert.deepEqual(asked, background);
});

test("a page.html that was refused is read again, so that a repaired one gets its item", async () => {
  const { page, files } = await openServed({ ...threePlugins(), [html("alpha")]: "x".repeat(300_000) });
  assert.deepEqual(own(page), []);
  files[html("alpha")] = "<p>repaired</p>";
  await page.clock.pass(60_000);
  assert.deepEqual(own(page), ["Alpha page"]);
});

test("a server that does not answer in time keeps its items, and the reason is shown", async () => {
  const { page, files } = await openServed(threePlugins());
  await page.open("Alpha page");
  const silent = () => [];
  files[ledgerPath] = silent;
  await page.clock.pass(20_000);
  assert.deepEqual(own(page), ["Alpha page"]);
  await page.openDetails();
  assert.match(page.rows()[ledgerPath], /timed out/);
  files[ledgerPath] = ledger({ alpha: "enabled" });
  files[json("alpha")] = silent;
  await page.clock.pass(20_000);
  assert.deepEqual(own(page), ["Alpha page"]);
  assert.match(page.rows()[json("alpha")], /timed out/);
});

test("an item goes with its connection and comes back with the next one of the same server", async () => {
  const { page, socket } = await openServed(threePlugins());
  socket.close();
  await settle();
  assert.deepEqual(own(page), []);
  const next = connect(page, null);
  serve(next, threePlugins(), { figures: host() });
  next.receive(environment("env-1", "Server"));
  await settle();
  assert.deepEqual(own(page), ["Alpha page"]);
});

test("only the app's own connections to servers are used", async () => {
  const page = openPage();
  const other = new page.window.WebSocket("wss://host.example/helper/ws?device=1");
  other.receive(environment("env-1", "Server"));
  await page.clock.pass(60_000);
  assert.deepEqual(other.sent, []);
});
