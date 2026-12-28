import assert from "node:assert/strict";
import test from "node:test";
import { connect, environment, folder, ledger, ledgerPath, openPage, openServed, pageJson, plugins, serve, settle } from "./page.mjs";

const two = () => plugins({ beta: "Beta page", alpha: "Alpha page" });
const collect = t => {
  const rejections = [];
  const note = error => rejections.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  return rejections;
};

test("one item per page follows Usage, in the order of the plugin ids, once, also after the sidebar is rendered again", async () => {
  const { page } = await openServed(two());
  const { document } = page;
  const expected = ["Settings", "Usage", "Alpha page", "Beta page", "Wrapped 2026"];
  assert.deepEqual(page.labels(), expected);
  const usage = document.querySelector('[aria-label="Usage"]').closest("li");
  const item = usage.nextElementSibling;
  assert.equal(item.className, usage.className);
  assert.equal(item.querySelector("button").className, usage.querySelector("button").className);

  document.getElementById("root").append(document.createElement("section"));
  await settle();
  assert.deepEqual(page.labels(), expected);

  // The app renders the footer anew: once with "Back" alone, then with its items again.
  const menu = document.querySelector("ul"), own = [item, item.nextElementSibling], items = [...menu.children].filter(child => !own.includes(child));
  for (const child of items) child.remove();
  await settle();
  assert.deepEqual(page.labels(), []);
  for (const child of items) menu.append(child.cloneNode(true));
  await settle();
  assert.deepEqual(page.labels(), expected);
});

test("the Usage item is found by its icon when the app runs in another language", async () => {
  const { page } = await openServed(two(), { prepare: document => document.querySelector('[aria-label="Usage"]').setAttribute("aria-label", "Nutzung") });
  assert.deepEqual(page.labels(), ["Settings", "Nutzung", "Alpha page", "Beta page", "Wrapped 2026"]);
});

test("a label with markup is shown as that text and creates no element", async () => {
  const { page } = await openServed(plugins({ alpha: "<b>x</b>" }));
  assert.deepEqual(page.labels(), ["Settings", "Usage", "<b>x</b>", "Wrapped 2026"]);
  assert.equal(page.button("<b>x</b>").getAttribute("title"), "<b>x</b>");
  await page.open("<b>x</b>");
  assert.equal(page.dialog().querySelector("h2").textContent, "<b>x</b>");
  assert.equal(page.document.querySelector("b"), null);
});

test("the icon is the one page.json names, and the box for any other name", async () => {
  const drawing = async icon => {
    const { page } = await openServed({ ...plugins({ alpha: "Alpha" }), [folder("alpha") + "/page/page.json"]: pageJson("Alpha", { icon }) });
    return page.button("Alpha").querySelector("svg").innerHTML;
  };
  const known = await Promise.all(["box", "chart", "clock", "list", "server"].map(drawing));
  assert.equal(new Set(known).size, 5);
  for (const other of ["star", undefined, "constructor", 5]) assert.equal(await drawing(other), known[0]);
});

test("an item goes when its plugin is no longer enabled, and changes with its label; without a page nothing is added", async () => {
  const { page, files } = await openServed(two());
  files[ledgerPath] = ledger({ alpha: "disabled", beta: "enabled" });
  files[folder("beta") + "/page/page.json"] = pageJson("Renamed", { icon: "list" });
  await page.clock.pass(60_000);
  assert.deepEqual(page.labels(), ["Settings", "Usage", "Renamed", "Wrapped 2026"]);
  files[ledgerPath] = ledger({});
  await page.clock.pass(60_000);
  assert.deepEqual(page.labels(), ["Settings", "Usage", "Wrapped 2026"]);
});

test("the same plugin on two connected servers gives one item", async () => {
  const { page } = await openServed(plugins({ alpha: "Alpha page" }));
  const second = connect(page, null);
  serve(second, plugins({ alpha: "Alpha page", beta: "Beta page" }));
  second.receive(environment("env-2", "Other"));
  await settle();
  assert.deepEqual(page.labels(), ["Settings", "Usage", "Alpha page", "Beta page", "Wrapped 2026"]);
});

test("without a Usage item nothing is added and nothing throws", async t => {
  const rejections = collect(t);
  let before;
  const { page } = await openServed(two(), { fixture: "sidebar-without-usage", prepare: document => { before = document.toString(); } });
  assert.equal(page.document.toString(), before);
  page.document.getElementById("root").append(page.document.createElement("i"));
  await settle();
  page.document.querySelector("i").remove();
  await settle();
  assert.equal(page.document.toString(), before);
  assert.deepEqual(rejections, []);
});

test("a missing or failing bridge, a failing socket and replies in no known form leave no error outside the script", async t => {
  const rejections = collect(t);
  const failing = how => new Proxy({}, { get: () => how });
  const bridges = [undefined, {}, failing(() => { throw new Error("thrown"); }), failing(() => Promise.reject(new Error("rejected"))), new Proxy({}, { get() { throw new Error("no property"); } })];
  for (const desktopBridge of bridges) {
    const { page } = await openServed(two(), { desktopBridge });
    await page.open("Alpha page");
    await page.openDetails();
    assert.equal(page.rows()["App version"], "unknown");
    await page.clock.pass(20_000);
    page.close();
    await settle();
  }
  for (const file of [null, 5, {}, { contents: 5 }, id => [JSON.stringify({ _tag: "Exit", requestId: id, exit: {} })], id => ['{"requestId":"' + id + '", broken']]) {
    const { page } = await openServed({ ...two(), [folder("alpha") + "/page/page.json"]: file });
    await page.clock.pass(20_000);
    assert.deepEqual(page.labels(), ["Settings", "Usage", "Beta page", "Wrapped 2026"]);
  }
  for (const text of ["[]", "null", '{"plugins":[]}', '{"plugins":{"a":5}}', "no JSON"]) assert.deepEqual((await openServed({ [ledgerPath]: text })).page.labels(), ["Settings", "Usage", "Wrapped 2026"]);
  const page = openPage();
  const socket = connect(page, null);
  socket.send = () => { throw new Error("closing"); };
  socket.receive(environment("env-1", "Server"));
  await page.clock.pass(60_000);
  assert.deepEqual(rejections, []);
});
