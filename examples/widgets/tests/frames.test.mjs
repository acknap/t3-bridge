import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { browserScript } from "../desktop/t3-widgets.mjs";
import { connect, data, environment, folder, host, ledger, ledgerPath, openServed, pageJson, plugins, serve, settle, threePlugins } from "./page.mjs";

const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src 'none'; form-action 'none'; base-uri 'none'";
const html = folder("alpha") + "/page/page.html";
const outerOf = frame => parseHTML(frame.getAttribute("srcdoc")).document;
const innerOf = frame => outerOf(frame).querySelector("iframe").getAttribute("srcdoc");
const attributes = element => Object.fromEntries([...element.attributes].map(({ name, value }) => [name, value]));

test("the window is titled with the label and has one part per connected server that has the page, under its name", async () => {
  const { page } = await openServed(threePlugins(), { label: "First" });
  for (const [id, label, files] of [["env-2", "Second", threePlugins()], ["env-3", "Third", {}]]) {
    const socket = connect(page, null);
    serve(socket, files);
    socket.receive(environment(id, label));
  }
  await settle();
  assert.equal(page.dialog(), null);
  await page.open("Alpha page");
  await page.open("Alpha page");
  assert.equal(page.document.querySelectorAll('[role="dialog"]').length, 1);
  assert.equal(page.dialog().getAttribute("aria-label"), "Alpha page");
  assert.equal(page.dialog().querySelector("h2").textContent, "Alpha page");
  assert.deepEqual(page.parts().map(({ name }) => name), ["First", "Second"]);
  page.close();
  assert.equal(page.dialog(), null);
});

test("opening another item shows its page in place of the first", async () => {
  const { page } = await openServed(plugins({ alpha: "Alpha page", beta: "Beta page" }));
  await page.open("Alpha page");
  await page.open("Beta page");
  assert.equal(page.document.querySelectorAll('[role="dialog"]').length, 1);
  assert.equal(page.dialog().getAttribute("aria-label"), "Beta page");
  assert.ok(innerOf(page.parts()[0].frame).endsWith("<p>beta</p>"));
});

test("a page sits in two nested frames, each with exactly sandbox=allow-scripts, the outer one with the decided policy", async () => {
  const { page } = await openServed(threePlugins());
  await page.open("Alpha page");
  const [{ frame }] = page.parts();
  assert.equal(frame.getAttribute("sandbox"), "allow-scripts");
  assert.deepEqual(Object.keys(attributes(frame)).filter(name => !["style", "title"].includes(name)).sort(), ["sandbox", "srcdoc"]);
  const outer = outerOf(frame);
  const metas = [...outer.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')];
  assert.deepEqual(metas.map(meta => meta.getAttribute("content")), [policy]);
  // The policy holds only for what comes after it.
  assert.ok(frame.getAttribute("srcdoc").indexOf(policy) < frame.getAttribute("srcdoc").search(/<(style|script|iframe|body)/));
  const inner = [...outer.querySelectorAll("iframe")];
  assert.equal(inner.length, 1);
  assert.deepEqual(Object.keys(attributes(inner[0])).sort(), ["sandbox", "srcdoc"]);
  assert.equal(inner[0].getAttribute("sandbox"), "allow-scripts");
});

test("a page text that tries to close the frame early stays inside the inner frame, unchanged", async () => {
  for (const text of [`"></iframe><script>parent.postMessage('x','*')</script>`, "<script>1</script>", `&quot;&amp;<!-- ' " > </body></html>`, "<!doctype html><html><head><title>A & B</title></head><body>ü</body></html>"]) {
    const { page } = await openServed({ ...threePlugins(), [html]: text });
    await page.open("Alpha page");
    const [{ frame }] = page.parts();
    assert.ok(innerOf(frame).endsWith("</style>" + text), text);
    const outer = outerOf(frame);
    assert.equal(outer.querySelectorAll("iframe").length, 1);
    assert.equal(outer.querySelectorAll("script").length, 1); // the relay
    assert.equal(page.document.querySelectorAll("iframe").length, 1);
  }
});

test("no text from the server becomes markup of the app's page", async () => {
  const mark = "<b>x</b>", path = data("alpha", "a<b>.json");
  const { page } = await openServed({
    [ledgerPath]: ledger({ alpha: "enabled" }), [folder("alpha") + "/page/page.json"]: pageJson(mark, { data: ["a<b>.json"] }), [html]: mark,
    [path]: id => [{ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: mark } }] } }],
  }, { label: mark });
  await page.open(mark);
  await page.openDetails();
  assert.equal(page.parts()[0].name, mark);
  assert.ok(page.rows()[path].endsWith(mark));
  assert.equal(page.document.querySelector("b"), null);
  assert.doesNotMatch(browserScript({ appVersion: "0.1.18" }), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|\beval\b|new Function/);
});

test("the page gets one message when it has loaded and one after each read, and the script listens to none", async () => {
  const { page, files } = await openServed(threePlugins());
  await page.open("Alpha page");
  const [{ frame }] = page.parts();
  assert.deepEqual(frame.posted, []);
  const before = Date.now();
  page.load(frame);
  assert.equal(frame.posted.length, 1);
  const [{ data: message, target }] = frame.posted;
  assert.equal(target, "*"); // a sandboxed document has no origin that could be named
  assert.deepEqual(Object.keys(message), ["version", "now", "environment", "host", "data"]);
  assert.ok(message.now >= before && message.now <= Date.now());
  assert.deepEqual({ ...message, now: 0 }, { version: 1, now: 0, environment: { label: "Server" }, host: host(), data: { "status.json": { count: 1 } } });
  files[data("alpha", "status.json")] = '{"count":2}';
  files["server.getHostResources"] = id => [{ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "no figures" }] } }];
  await page.clock.pass(10_000);
  assert.equal(frame.posted.length, 2);
  assert.deepEqual(frame.posted[1].data.data, { "status.json": { count: 2 } });
  assert.equal(frame.posted[1].data.host, null);
  // The frame stays in place: a browser would load it anew if it were taken out or moved.
  assert.equal(page.parts()[0].frame, frame);
  assert.ok(!page.listeners.includes("message"));
});

test("a page is not shown before its data has been read, and is shown without what could not be read", async () => {
  const { page } = await openServed({ ...threePlugins(), [data("alpha", "status.json")]: () => [] });
  await page.open("Alpha page");
  assert.equal(page.parts()[0].frame, undefined);
  assert.match(page.parts()[0].text, /Loading/);
  await page.clock.pass(8_000);
  const [{ frame }] = page.parts();
  page.load(frame);
  assert.deepEqual(frame.posted[0].data.data, { "status.json": null });
});

test("the outer frame hands on only what comes from its own parent", async () => {
  const { page } = await openServed(threePlugins());
  await page.open("Alpha page");
  const outer = outerOf(page.parts()[0].frame);
  const handed = [];
  const inner = { postMessage: (...values) => handed.push(values) }, parent = {};
  let listen;
  new Function("parent", "document", "addEventListener", outer.querySelector("script").textContent)(parent, { querySelector: () => ({ contentWindow: inner }) }, (type, listener) => { assert.equal(type, "message"); listen = listener; });
  listen({ source: inner, data: "from the page" });
  listen({ source: null, data: "from nobody" });
  listen({ source: parent, data: "from the app" });
  assert.deepEqual(handed, [["from the app", "*"]]);
});

test("the page starts with the app's colours and fonts, and its frame is built again when one changes", async () => {
  const { page } = await openServed(threePlugins());
  await page.open("Alpha page");
  const [{ frame }] = page.parts();
  const document = innerOf(frame);
  assert.match(document, /^<!doctype html><style>:root\{/);
  const style = /<style>([^<]*)<\/style>/.exec(document)[1];
  for (const rule of ["--background:#000;", "--foreground:oklch(97% 0 none);", "--radius:.5rem;", '--font-sans:"Inter Variable", sans-serif;', "color-scheme:dark;"]) assert.ok(style.includes(rule), rule);
  assert.doesNotMatch(style, /--not-passed-on|--card/);

  await page.clock.pass(10_000);
  assert.equal(page.parts()[0].frame, frame);
  page.theme["--background"] = "#fff";
  page.theme["--card"] = '"</style><script>"';
  page.document.documentElement.setAttribute("class", "light");
  await settle();
  const [{ frame: next }] = page.parts();
  assert.notEqual(next, frame);
  assert.ok(innerOf(next).includes("--background:#fff;"));
  assert.ok(!innerOf(next).includes("</style><script>"));
  page.load(next);
  assert.equal(next.posted.length, 1);

  page.theme["--background"] = "#eee"; // a change that no attribute of the page shows
  await page.clock.pass(10_000);
  assert.ok(innerOf(page.parts()[0].frame).includes("--background:#eee;"));
});

test("all the decided variables are passed on", async () => {
  const names = ["background", "foreground", "card", "card-foreground", "popover", "popover-foreground", "primary", "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground", "accent", "accent-foreground", "border", "input", "ring", "destructive", "success", "warning", "info", "radius", "font-sans", "font-mono"].map(name => "--" + name);
  const { page } = await openServed(threePlugins(), { theme: Object.fromEntries(names.map((name, index) => [name, " " + index + "px"])) });
  await page.open("Alpha page");
  const document = innerOf(page.parts()[0].frame);
  names.forEach((name, index) => assert.ok(document.includes(name + ":" + index + "px;"), name));
});

test("a new page.html replaces the frame, a page that is gone leaves a note, and a closed window reads nothing more", async () => {
  const { page, files, asked } = await openServed(threePlugins());
  await page.open("Alpha page");
  const [{ frame }] = page.parts();
  files[html] = "<p>new</p>";
  await page.clock.pass(10_000);
  assert.notEqual(page.parts()[0].frame, frame);
  assert.ok(innerOf(page.parts()[0].frame).endsWith("<p>new</p>"));
  files[ledgerPath] = ledger({ alpha: "disabled" });
  await page.clock.pass(10_000);
  assert.deepEqual(page.parts(), []);
  assert.match(page.dialog().textContent, /No connected server has this page/);
  page.close();
  asked.length = 0;
  await page.clock.pass(59_999);
  assert.deepEqual(asked, []);
});

test("Details is closed by default and shows the versions and, for each file read, the time and the result", async () => {
  const notice = "T3 Code was updated. The background task will rebuild this folder.";
  for (const [version, updated] of [["0.1.18", false], ["0.1.19", true]]) {
    const { page } = await openServed(threePlugins(), { desktopBridge: { getUpdateState: async () => ({ enabled: true, currentVersion: version }) } });
    await page.open("Alpha page");
    assert.ok(!page.details().hasAttribute("open"));
    assert.equal(page.details().querySelector("iframe"), null);
    await page.openDetails();
    const { "App version": app, "Script version": script, "App version at install": installed, ...files } = page.rows();
    assert.deepEqual([app, script, installed], [version, "0.2.0", "0.1.18"]);
    assert.deepEqual(Object.keys(files).sort(), [ledgerPath, folder("alpha") + "/page/page.json", folder("beta") + "/page/page.json", html, data("alpha", "status.json"), "server.getHostResources"].sort());
    for (const [path, result] of Object.entries(files)) assert.match(result, path.includes("beta") ? /^\d\d:\d\d:\d\d missing$/ : /^\d\d:\d\d:\d\d OK$/);
    assert.equal([...page.details().querySelectorAll("p")].some(({ textContent, style }) => textContent === notice), updated);
  }
});

test("the isolation check is a page of the script's own in the same two frames, once per opening of Details", async () => {
  const { page } = await openServed(threePlugins());
  await page.open("Alpha page");
  await page.openDetails();
  const [{ frame }] = page.parts(), check = page.details().querySelector("iframe");
  const shell = frame => frame.getAttribute("srcdoc").replace(/srcdoc="[^"]*"/, "");
  assert.equal(check.getAttribute("sandbox"), "allow-scripts");
  assert.equal(shell(check), shell(frame));
  assert.ok(innerOf(check).includes("https://example.invalid/"));
  assert.deepEqual(new Set(innerOf(check).match(/https?:\/\/[^/"'\s]+/g)), new Set(["https://example.invalid"]));
  await page.clock.pass(10_000);
  assert.equal(page.details().querySelector("iframe"), check);
  page.details().removeAttribute("open");
  page.details().dispatchEvent(new page.document.defaultView.Event("toggle"));
  assert.equal(page.details().querySelector("iframe"), null);
});

test("a read of one server sends no message to the page of another", async () => {
  const { page, files } = await openServed(threePlugins());
  const socket = connect(page, null), other = threePlugins();
  serve(socket, other);
  socket.receive(environment("env-2", "Other"));
  await settle();
  await page.open("Alpha page");
  const [one, two] = page.parts().map(({ frame }) => frame);
  page.load(one);
  page.load(two);
  files[ledgerPath] = () => []; // the first server does not answer before its time is up
  await page.clock.pass(10_000);
  assert.deepEqual([one.posted.length, two.posted.length], [1, 2]);
});
