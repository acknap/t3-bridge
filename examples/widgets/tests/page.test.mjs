import assert from "node:assert/strict";
import test from "node:test";
import { openPage, settle } from "./page.mjs";

const labels = document => [...document.querySelectorAll('[data-sidebar="menu-item"] button')].map(button => button.getAttribute("aria-label") ?? button.textContent);

test("Widgets is the next item after Usage, once, also after further changes and after the sidebar is rendered again", async () => {
  const { document } = openPage();
  await settle();
  const expected = ["Settings", "Usage", "Widgets", "Wrapped 2026"];
  assert.deepEqual(labels(document), expected);
  const usage = document.querySelector('[aria-label="Usage"]').closest("li");
  const item = usage.nextElementSibling;
  assert.equal(item.className, usage.className);
  assert.equal(item.querySelector("button").className, usage.querySelector("button").className);

  document.getElementById("root").append(document.createElement("section"));
  await settle();
  assert.deepEqual(labels(document), expected);

  // The app renders the footer anew: once with "Back" alone, then with its items again.
  const menu = document.querySelector("ul"), items = [...menu.children].filter(child => child !== item);
  for (const child of items) child.remove();
  await settle();
  assert.deepEqual(labels(document), []);
  for (const child of items) menu.append(child.cloneNode(true));
  await settle();
  assert.deepEqual(labels(document), expected);
});

test("the Usage item is found by its icon when the app runs in another language", async () => {
  const { document } = openPage({ prepare: document => document.querySelector('[aria-label="Usage"]').setAttribute("aria-label", "Nutzung") });
  await settle();
  assert.deepEqual(labels(document), ["Settings", "Nutzung", "Widgets", "Wrapped 2026"]);
});

test("the item opens a window titled Widgets, once, and its close button removes it", async () => {
  const page = openPage();
  await settle();
  assert.equal(page.dialog(), null);
  await page.open();
  await page.open();
  assert.equal(page.document.querySelectorAll('[role="dialog"]').length, 1);
  assert.equal(page.dialog().getAttribute("aria-label"), "Widgets");
  assert.equal(page.dialog().querySelector("h2").textContent, "Widgets");
  page.dialog().querySelector('button[aria-label="Close"]').click();
  assert.equal(page.dialog(), null);
  assert.equal(page.clock.timers.size, 0);
});

test("without a Usage item nothing is added and nothing throws", async t => {
  const rejections = [];
  const note = error => rejections.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  let before;
  const page = openPage({ fixture: "sidebar-without-usage", prepare: document => { before = document.toString(); } });
  assert.equal(page.document.toString(), before);
  page.document.getElementById("root").append(page.document.createElement("i"));
  await settle();
  page.document.querySelector("i").remove();
  await settle();
  assert.equal(page.document.toString(), before);
  assert.deepEqual(rejections, []);
});

test("a missing bridge and a bridge whose every method fails leave no error outside the script", async t => {
  const rejections = [];
  const note = error => rejections.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  const failing = how => new Proxy({}, { get: (_, name) => name === "preview" ? new Proxy({}, { get: () => how }) : how });
  const bridges = [undefined, {}, failing(() => { throw new Error("thrown"); }), failing(() => Promise.reject(new Error("rejected"))),
    new Proxy({}, { get() { throw new Error("no property"); } })];
  for (const desktopBridge of bridges) {
    const page = openPage({ desktopBridge });
    const socket = new page.window.WebSocket("wss://host.example/ws?frameParts=1");
    socket.receive({ _tag: "Chunk", requestId: 0, values: [{ type: "welcome", payload: { environment: { environmentId: "env-1", label: "one" } } }] });
    await settle();
    await page.open();
    await page.clock.pass(20_000);
    page.dialog().querySelector('button[aria-label="Close"]').click();
    await settle();
  }
  assert.deepEqual(rejections, []);
});
