import assert from "node:assert/strict";
import test from "node:test";
import { connect, contents, environment, exit, ledger, ledgerPath, openPage, settle } from "./page.mjs";

test("replies to the app pass unchanged, replies to the script do not reach the app, whole or in parts", async () => {
  const page = openPage();
  const socket = connect(page);
  await settle();
  const [{ id }] = socket.sent;
  socket.app.length = 0;
  const own = JSON.stringify(exit(id, contents(ledgerPath, ledger({ alpha: "enabled" }))));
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
  await settle();
  assert.equal(socket.sent.length, 1);
  socket.receive(own.slice(150));
  socket.receive(theirs[0]);
  await settle();
  assert.deepEqual(socket.app, [...theirs, theirs[0]]);
  assert.equal(socket.sent.length, 2); // the ledger was understood: the next request is for alpha's page.json
});

test("a request without a reply in time is given up, its late reply still does not reach the app, and the next round asks again", async () => {
  const page = openPage();
  const socket = connect(page);
  await page.clock.pass(59_999);
  assert.equal(socket.sent.length, 1);
  socket.app.length = 0;
  socket.receive(exit(socket.sent[0].id, contents(ledgerPath, ledger({ alpha: "enabled" }))));
  await settle();
  assert.deepEqual(socket.app, []);
  assert.equal(socket.sent.length, 1);
  await page.clock.pass(1);
  assert.equal(socket.sent.length, 2);
  assert.notEqual(socket.sent[0].id, socket.sent[1].id);
});

test("WebSocket stays what it was for the app", async () => {
  const page = openPage();
  const native = Object.getPrototypeOf(new page.window.WebSocket("wss://host.example/helper/ws?device=1"));
  const socket = connect(page);
  assert.ok(socket instanceof page.window.WebSocket);
  assert.equal(Object.getPrototypeOf(socket), native);
  assert.equal(page.window.WebSocket.OPEN, 1);
  assert.deepEqual(socket.app.map(data => JSON.parse(data)), [environment("env-1", "Server")]);
});
