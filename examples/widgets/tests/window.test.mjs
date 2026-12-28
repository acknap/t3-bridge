import assert from "node:assert/strict";
import test from "node:test";
import { connect, environment, openPage, settle } from "./page.mjs";

const bridge = (version = "0.1.18") => ({ getUpdateState: async () => ({ enabled: true, currentVersion: version }) });
const close = page => page.dialog().querySelector('button[aria-label="Close"]').click();

test("the window shows the three versions, and the notice only when the app is not the one of the install", async () => {
  const notice = "T3 Code was updated. Run the install command again.";
  for (const [version, updated] of [["0.1.18", false], ["0.1.19", true]]) {
    const page = openPage({ desktopBridge: bridge(version), appVersion: "0.1.18" });
    await settle();
    await page.open();
    const shown = Object.fromEntries([...page.dialog().querySelectorAll("[data-widgets-versions] dt")].map(name => [name.textContent, name.nextElementSibling.textContent]));
    assert.deepEqual(shown, { "App version": version, "Script version": "0.1.0", "App version at install": "0.1.18" });
    assert.equal([...page.dialog().querySelectorAll("p")].some(({ textContent }) => textContent === notice), updated);
  }
});

test("the server is asked when the window opens and every 10 seconds, no longer once it is closed, and never for a listing", async () => {
  const page = openPage({ desktopBridge: bridge() });
  const socket = connect(page);
  await page.clock.pass(30_000);
  assert.equal(socket.sent.length, 0);
  await page.open();
  assert.equal(socket.sent.length, 1);
  await page.clock.pass(10_000);
  assert.equal(socket.sent.length, 2);
  close(page);
  await page.clock.pass(60_000);
  assert.deepEqual(socket.sent.map(({ tag }) => tag), ["server.getHostResources", "server.getHostResources"]);
  assert.equal(page.clock.timers.size, 0);
});

test("each connected environment has its own part, told apart by name and id; a closed connection has none", async () => {
  const page = openPage({ desktopBridge: bridge() });
  const first = connect(page, "env-1", "Server");
  connect(page, "env-2", "Server");
  first.close();
  connect(page, "env-1", "Server");
  const unnamed = connect(page, null, null, "wss://other.example/ws?frameParts=1");
  await page.open();
  assert.deepEqual(page.rows().map(({ heading }) => heading), ["Server (env-2)", "Server (env-1)", "other.example"]);
  unnamed.receive(environment("env-3", "Third"));
  await page.clock.pass(10_000);
  assert.deepEqual(page.rows().map(({ heading }) => heading), ["Server (env-2)", "Server (env-1)", "Third (env-3)"]);
});
