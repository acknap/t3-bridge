import assert from "node:assert/strict";
import test from "node:test";
import { connect, environment, openPage, settle } from "./page.mjs";

/** A desktop bridge that forwards ports as T3 Code does: one forward per environment and port, kept until stopped. */
function fakeBridge({ version = "0.1.18", forwards = [], forwardPort } = {}) {
  const calls = [];
  return {
    calls, forwards,
    getAppBranding: () => ({ baseName: "T3 Code", stageLabel: "Beta", displayName: "T3 Code (Beta)" }),
    getUpdateState: async () => ({ enabled: true, currentVersion: version }),
    preview: {
      listPortForwards: async () => [...forwards],
      forwardPort: forwardPort ?? (async (environmentId, remotePort) => {
        calls.push(["forward", environmentId, remotePort]);
        const known = forwards.find(forward => forward.environmentId === environmentId && forward.remotePort === remotePort);
        if (!known) forwards.push({ environmentId, remotePort, localPort: 40_000 + forwards.length });
        return known ?? forwards.at(-1);
      }),
      stopPortForward: async (environmentId, remotePort) => {
        calls.push(["stop", environmentId, remotePort]);
        forwards.splice(forwards.findIndex(forward => forward.environmentId === environmentId && forward.remotePort === remotePort), 1);
      },
    },
  };
}
const fakeFetch = (...answers) => {
  const asked = [];
  const fetch = async (url, options) => {
    asked.push([String(url), options.mode]);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return Object.assign(fetch, { asked });
};
const close = page => page.dialog().querySelector('button[aria-label="Close"]').click();

test("Port forward asks the app for the probe port of the environment and shows the HTTP status it answers with", async () => {
  for (const [probePort, status] of [[undefined, 200], [8080, 404]]) {
    const desktopBridge = fakeBridge(), fetch = fakeFetch({ status });
    const page = openPage({ desktopBridge, fetch, probePort });
    connect(page);
    await page.open();
    assert.deepEqual(desktopBridge.calls, [["forward", "env-1", probePort ?? 3773]]);
    assert.deepEqual(fetch.asked, [["http://127.0.0.1:40000/", "cors"]]);
    assert.equal(page.rows()[0]["Port forward"], "OK, HTTP " + status);
  }
});

test("Port forward shows why it failed: refused by the app, no answer, an answer the page may not read, no reply in time", async () => {
  const row = async options => {
    const page = openPage(options);
    connect(page);
    await page.open();
    await page.clock.pass(9_000);
    return page.rows()[0]["Port forward"];
  };
  const refused = () => Promise.reject(new Error("Error invoking remote method 'desktop:port-forward-start': LoopbackTunnelSameMachineError: This environment runs on this computer."));
  assert.equal(await row({ desktopBridge: fakeBridge({ forwardPort: refused }) }), "This environment runs on this computer.");
  assert.match(await row({ desktopBridge: fakeBridge(), fetch: fakeFetch(new TypeError("Failed to fetch")) }), /^no HTTP answer.*Failed to fetch/);
  assert.match(await row({ desktopBridge: fakeBridge(), fetch: fakeFetch(new TypeError("Failed to fetch"), { status: 0, type: "opaque" }) }), /^the port answered, but.*CORS/);
  assert.equal(await row({ desktopBridge: fakeBridge({ forwardPort: () => new Promise(() => {}) }) }), "timed out");
  assert.match(await row({ desktopBridge: undefined }), /desktop app/);
});

test("closing the window stops the forward the script started, also one that is still starting, and no other", async () => {
  const own = fakeBridge(), fetch = fakeFetch({ status: 200 });
  const page = openPage({ desktopBridge: own, fetch });
  connect(page);
  await page.open();
  await page.clock.pass(10_000);
  close(page);
  await settle();
  assert.deepEqual(own.calls.filter(([what]) => what === "stop"), [["stop", "env-1", 3773]]);

  const users = fakeBridge({ forwards: [{ environmentId: "env-1", remotePort: 3773, localPort: 3773 }] });
  const second = openPage({ desktopBridge: users, fetch });
  connect(second);
  await second.open();
  close(second);
  await settle();
  assert.equal(second.window.desktopBridge.forwards.length, 1);
  assert.deepEqual(users.calls.filter(([what]) => what === "stop"), []);

  let started;
  const slow = fakeBridge({ forwardPort: () => new Promise(resolve => { started = resolve; }) });
  const third = openPage({ desktopBridge: slow, fetch });
  connect(third);
  await third.open();
  close(third);
  await settle();
  assert.deepEqual(slow.calls, []);
  started({ environmentId: "env-1", remotePort: 3773, localPort: 40_000 });
  await settle();
  assert.deepEqual(slow.calls, [["stop", "env-1", 3773]]);
});

test("the window shows the three versions, and the notice only when the app is not the one of the install", async () => {
  const notice = "T3 Code was updated. Run the install command again.";
  for (const [version, updated] of [["0.1.18", false], ["0.1.19", true]]) {
    const page = openPage({ desktopBridge: fakeBridge({ version }), appVersion: "0.1.18" });
    await settle();
    await page.open();
    const shown = Object.fromEntries([...page.dialog().querySelectorAll("[data-widgets-versions] dt")].map(name => [name.textContent, name.nextElementSibling.textContent]));
    assert.deepEqual(shown, { "App version": version, "Script version": "0.1.0", "App version at install": "0.1.18" });
    assert.equal([...page.dialog().querySelectorAll("p")].some(({ textContent }) => textContent === notice), updated);
  }
});

test("the rows are refreshed when the window opens and every 10 seconds, and no longer once it is closed", async () => {
  const page = openPage({ desktopBridge: fakeBridge(), fetch: fakeFetch({ status: 200 }) });
  const socket = connect(page);
  await page.clock.pass(30_000);
  assert.equal(socket.sent.length, 0);
  await page.open();
  assert.equal(socket.sent.length, 2);
  await page.clock.pass(9_999);
  assert.equal(socket.sent.length, 2);
  await page.clock.pass(1);
  assert.equal(socket.sent.length, 4);
  await page.clock.pass(10_000);
  assert.equal(socket.sent.length, 6);
  close(page);
  await page.clock.pass(60_000);
  assert.equal(socket.sent.length, 6);
  assert.equal(page.clock.timers.size, 0);
});

test("each connected environment has its own pair of rows, told apart by name and id; a closed connection has none", async () => {
  const desktopBridge = fakeBridge();
  const page = openPage({ desktopBridge, fetch: fakeFetch({ status: 200 }) });
  const first = connect(page, "env-1", "Server");
  connect(page, "env-2", "Server");
  first.close();
  connect(page, "env-1", "Server");
  const unnamed = connect(page, null, null, "wss://other.example/ws?frameParts=1");
  await page.open();
  assert.deepEqual(page.rows().map(({ heading }) => heading), ["Server (env-2)", "Server (env-1)", "other.example"]);
  for (const row of page.rows()) assert.deepEqual(Object.keys(row), ["heading", "File read", "Port forward"]);
  assert.deepEqual(desktopBridge.calls, [["forward", "env-2", 3773], ["forward", "env-1", 3773]]);
  assert.match(page.rows()[2]["Port forward"], /has not named its environment/);
  unnamed.receive(environment("env-3", "Third"));
  await page.clock.pass(10_000);
  assert.deepEqual(page.rows().map(({ heading }) => heading), ["Server (env-2)", "Server (env-1)", "Third (env-3)"]);
});
