import assert from "node:assert/strict";
import test from "node:test";
import { connect, entries, exit, host, openPage, settle } from "./page.mjs";

const runs = "~/.t3-bridge/data/local-sandbox/runs";
const listing = entries("sb_abcdefghij.json", "sb_0123456789.json", "sb_short.json", "notes.txt", "sb_abcdefghij/", "sb_folder1234.json/");
const failed = (requestId, error) => ({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error }] } });
// Recorded from the servers 0.1.15 and 0.1.18, which answer alike; only the home folder is replaced.
const missing = id => failed(id, {
  _tag: "ProjectListEntriesError", cwd: runs, failure: "workspace_root_not_found", normalizedCwd: "/home/user/.t3-bridge/data/local-sandbox/runs",
  message: "Failed to list workspace entries in '" + runs + "'.",
  cause: { name: "WorkspaceRootNotExistsError", message: "Workspace root does not exist: /home/user/.t3-bridge/data/local-sandbox/runs" },
});

/** Opens the window on one connection, answers its two requests, and returns the row. */
async function ask(listReply, hostReply) {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  const [list, figures] = socket.sent;
  socket.receive(listReply(list.id));
  socket.receive(hostReply(figures.id));
  await settle();
  return page.rows()[0]["File read"];
}

test("the script sends two requests in the client's wire format: the runs folder's listing and the server's own figures", async () => {
  const page = openPage();
  const socket = connect(page);
  assert.deepEqual(socket.sent, []);
  await page.open();
  assert.deepEqual(socket.sent.map(({ id, ...request }) => request), [
    { _tag: "Request", tag: "projects.listEntries", payload: { cwd: runs, directoryPath: "" }, headers: [] },
    { _tag: "Request", tag: "server.getHostResources", payload: {}, headers: [] },
  ]);
  // The app numbers its requests, so an id that is text cannot be one of them.
  for (const { id } of socket.sent) assert.equal(typeof id, "string");
  assert.notEqual(socket.sent[0].id, socket.sent[1].id);
});

test("a listing gives the number of sandbox records, the server's figures its CPU use and its free memory", async () => {
  assert.equal(await ask(id => exit(id, listing), id => exit(id, host())), "OK, 2 sandbox records, CPU 54%, 5.8 GiB memory free");
  assert.equal(await ask(id => exit(id, entries("sb_abcdefghij.json")), id => exit(id, host({ cpuUtilization: 0, availableMemoryBytes: 0 }))), "OK, 1 sandbox record, CPU 0%, 0.0 GiB memory free");
});

test("a reply without the CPU use or the free memory gives an error text, not OK", async () => {
  // T3 Code itself answers with a CPU use of null when it could not measure it.
  for (const value of [host({ cpuUtilization: null }), host({ availableMemoryBytes: undefined }), {}, null]) {
    assert.equal(await ask(id => exit(id, listing), id => exit(id, value)), "the server did not report its CPU use and free memory");
  }
});

test("a missing folder gives t3-bridge not found; any other failure gives its text", async () => {
  const figures = id => exit(id, host());
  assert.equal(await ask(missing, figures), "t3-bridge not found");
  assert.equal(await ask(missing, id => failed(id, { message: "no figures" })), "t3-bridge not found");
  assert.equal(await ask(id => failed(id, { _tag: "EnvironmentAuthorizationError", message: "The scope filesystem:read is missing." }), figures), "The scope filesystem:read is missing.");
  assert.equal(await ask(id => ({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] } }), figures), "boom");
  assert.equal(await ask(id => exit(id, listing), id => failed(id, { message: "no figures" })), "no figures");
});

test("replies to the app pass unchanged, replies to the script do not reach the app, whole or in parts", async () => {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  const [list, figures] = socket.sent;
  socket.app.length = 0;
  const own = JSON.stringify(exit(list.id, listing));
  const theirs = [
    JSON.stringify(exit(7, { providers: [] })),
    "\u001e" + '{"_tag":"Chunk","requestId":1,"values":["a long ',
    '\u001eanswer that quotes "requestId":"' + figures.id + '" ',
    'in the middle"]}',
    JSON.stringify({ _tag: "Chunk", requestId: 1, values: ['{"requestId":"' + figures.id + '"}'] }),
  ];
  for (const frame of theirs) socket.receive(frame);
  // The server cuts a long reply: every part but the last starts with a record separator.
  socket.receive("\u001e" + own.slice(0, 90));
  socket.receive("\u001e" + own.slice(90, 150));
  socket.receive(own.slice(150));
  socket.receive(theirs[0]);
  socket.receive(exit(figures.id, host()));
  await settle();
  assert.deepEqual(socket.app, [...theirs, theirs[0]]);
  assert.match(page.rows()[0]["File read"], /^OK, 2 sandbox records, CPU 54%/);
});

test("without a reply in time the row says timed out, a late reply still does not reach the app, and the next refresh asks again", async () => {
  const page = openPage();
  const socket = connect(page);
  await page.open();
  const [list] = socket.sent;
  await page.clock.pass(9_999);
  assert.equal(page.rows()[0]["File read"], "timed out");
  assert.equal(socket.sent.length, 2);
  socket.app.length = 0;
  socket.receive(exit(list.id, listing));
  assert.deepEqual(socket.app, []);
  await page.clock.pass(1);
  assert.equal(socket.sent.length, 4);
  assert.equal(new Set(socket.sent.map(({ id }) => id)).size, 4);
  socket.receive(exit(socket.sent[2].id, listing));
  socket.receive(exit(socket.sent[3].id, host()));
  await settle();
  assert.match(page.rows()[0]["File read"], /^OK\b/);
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
