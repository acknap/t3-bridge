import assert from "node:assert/strict";
import test from "node:test";
import { connect, exit, host, openPage, settle } from "./page.mjs";

const failed = (requestId, cause) => ({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [cause] } });
const row = page => page.rows()[0]["Server figures"];

/** Opens the window on one connection, answers its request, and returns the row. */
async function ask(reply) {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  socket.receive(reply(socket.sent[0].id));
  await settle();
  return row(page);
}

test("the script sends its request in the client's wire format, with an id the app cannot have", async () => {
  const page = openPage();
  const socket = connect(page);
  assert.deepEqual(socket.sent, []);
  await page.open();
  assert.deepEqual(socket.sent.map(({ id, ...request }) => request), [{ _tag: "Request", tag: "server.getHostResources", payload: {}, headers: [] }]);
  // The app numbers its requests, so an id that is text cannot be one of them.
  assert.equal(typeof socket.sent[0].id, "string");
});

test("a reply gives OK, a failure its text", async () => {
  assert.equal(await ask(id => exit(id, host())), "OK");
  assert.equal(await ask(id => failed(id, { _tag: "Fail", error: { message: "The scope is missing." } })), "The scope is missing.");
  assert.equal(await ask(id => failed(id, { _tag: "Die", defect: "boom" })), "boom");
});

test("replies to the app pass unchanged, replies to the script do not reach the app, whole or in parts", async () => {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  const [{ id }] = socket.sent;
  socket.app.length = 0;
  const own = JSON.stringify(exit(id, host()));
  const theirs = [
    JSON.stringify(exit(7, { providers: [] })),
    "\u001e" + '{"_tag":"Chunk","requestId":1,"values":["a long ',
    '\u001eanswer that quotes "requestId":"' + id + '" ',
    'in the middle"]}',
    JSON.stringify({ _tag: "Chunk", requestId: 1, values: ['{"requestId":"' + id + '"}'] }),
  ];
  for (const frame of theirs) socket.receive(frame);
  // The server cuts a long reply: every part but the last starts with a record separator.
  socket.receive("\u001e" + own.slice(0, 90));
  socket.receive("\u001e" + own.slice(90, 150));
  assert.equal(row(page), "…");
  socket.receive(own.slice(150));
  socket.receive(theirs[0]);
  await settle();
  assert.deepEqual(socket.app, [...theirs, theirs[0]]);
  assert.equal(row(page), "OK");
});

test("without a reply in time the row says timed out, a late reply still does not reach the app, and the next refresh asks again", async () => {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  await page.clock.pass(9_999);
  assert.equal(row(page), "timed out");
  assert.equal(socket.sent.length, 1);
  socket.app.length = 0;
  socket.receive(exit(socket.sent[0].id, host()));
  assert.deepEqual(socket.app, []);
  await page.clock.pass(1);
  assert.equal(socket.sent.length, 2);
  assert.notEqual(socket.sent[0].id, socket.sent[1].id);
  socket.receive(exit(socket.sent[1].id, host()));
  await settle();
  assert.equal(row(page), "OK");
});

test("only the app's own connections to environments are used, and WebSocket stays what it was for the app", async () => {
  const page = openPage();
  const native = Object.getPrototypeOf(new page.window.WebSocket("wss://host.example/helper/ws?device=1"));
  const other = new page.window.WebSocket("wss://host.example/helper/ws?device=1");
  const socket = connect(page);
  assert.ok(socket instanceof page.window.WebSocket);
  assert.equal(Object.getPrototypeOf(socket), native);
  assert.equal(page.window.WebSocket.OPEN, 1);
  await page.open();
  assert.deepEqual(other.sent, []);
  assert.equal(page.rows().length, 1);
});
