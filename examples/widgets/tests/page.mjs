import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { browserScript } from "../desktop/t3-widgets.mjs";

export const settle = () => new Promise(resolve => setTimeout(resolve, 5));

/** Timers that move only when a test calls `pass`. */
export function fakeClock() {
  let now = 0, next = 1;
  const timers = new Map();
  const add = (run, delay, every) => { timers.set(next, { run, at: now + delay, every }); return next++; };
  return {
    timers,
    setTimeout: (run, delay) => add(run, delay),
    setInterval: (run, delay) => add(run, delay, delay),
    clear: id => timers.delete(id),
    async pass(milliseconds) {
      await settle(); // work that is under way sets its timers first
      const end = now + milliseconds;
      for (;;) {
        const [id, timer] = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)[0] ?? [];
        if (!timer) break;
        now = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.run();
        await settle();
      }
      now = end;
    },
  };
}

/** A socket like the browser's, whose server side is `sent` and `receive`. */
export class FakeSocket extends EventTarget {
  static OPEN = 1;
  static last;
  readyState = 1;
  sent = [];
  constructor(url) { super(); this.url = String(url); FakeSocket.last = this; }
  send(data) { this.sent.push(JSON.parse(data)); }
  receive(data) { this.dispatchEvent(new MessageEvent("message", { data: typeof data === "string" ? data : JSON.stringify(data) })); }
  close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
}

/** The names decision 10 passes to a page, as far as the fixture app defines them; `colors` changes them during a test. */
export const colors = () => ({ "--background": "#000", "--foreground": "oklch(97% 0 none)", "--radius": ".5rem", "--font-sans": '"Inter Variable", sans-serif', "--not-passed-on": "1px" });

/** Runs the installed script, exactly as it is written to t3-widgets.js, on a fixture page. */
export function openPage({ fixture = "sidebar", desktopBridge, clock = fakeClock(), WebSocket = FakeSocket, appVersion = "0.1.18", prepare = () => {}, theme = colors(), scheme = "dark" } = {}) {
  const { document, MutationObserver } = parseHTML(readFileSync(new URL("fixtures/" + fixture + ".html", import.meta.url), "utf8"));
  prepare(document);
  // The DOM library loads no frames: a frame gets a window that only notes what is posted to it.
  const createElement = document.createElement.bind(document);
  document.createElement = (name, ...more) => {
    const made = createElement(name, ...more);
    if (name === "iframe") {
      made.posted = [];
      made.contentWindow = { postMessage: (data, target) => made.posted.push(structuredClone({ data, target })) };
    }
    return made;
  };
  const listeners = [];
  const window = {
    document, MutationObserver, desktopBridge, WebSocket, URL,
    getComputedStyle: () => ({ colorScheme: scheme, getPropertyValue: name => theme[name] ?? "" }),
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    addEventListener: type => listeners.push(type), removeEventListener() {},
  };
  runInNewContext(browserScript({ appVersion }), { window });
  const all = (selector, inside = document) => [...inside.querySelectorAll(selector)];
  const button = label => all('[data-sidebar="menu-item"] button').find(button => button.getAttribute("aria-label") === label);
  const page = {
    window, document, clock, listeners, theme, button,
    /** The labels of the sidebar's items, in their order. */
    labels: () => all('[data-sidebar="menu-item"] button').map(button => button.getAttribute("aria-label") ?? button.textContent),
    dialog: () => document.querySelector('[role="dialog"]'),
    open: async label => { button(label).click(); await settle(); },
    close: () => page.dialog().querySelector('button[aria-label="Close"]').click(),
    /** The parts of the window, one per environment: its name, its frame or undefined, and all its text. */
    parts: () => all("[data-widgets-environment]").map(part => ({ name: part.querySelector("h3").textContent, frame: part.querySelector("iframe") ?? undefined, text: part.textContent })),
    /** Tells the script that a frame has loaded, as the browser does. */
    load: frame => { frame.dispatchEvent(new document.defaultView.Event("load")); },
    details: () => page.dialog().querySelector("details"),
    async openDetails() {
      page.details().setAttribute("open", "");
      page.details().dispatchEvent(new document.defaultView.Event("toggle"));
      await settle();
    },
    /** The rows of `Details`: the versions and, for each file read, its result, by path. */
    rows: () => Object.fromEntries(all("dt", page.details()).map(name => [name.textContent, name.nextElementSibling.textContent])),
  };
  return page;
}

export const environment = (environmentId, label) => ({ _tag: "Chunk", requestId: 2, values: [{ version: 1, sequence: 1, type: "welcome", payload: { environment: { environmentId, label, platform: { os: "linux", arch: "x64" }, serverVersion: "0.1.18" }, cwd: "/work" } }] });

/** Connects a socket as the app does and lets the server name its environment. */
export function connect(page, id = "env-1", label = "Server", url = "wss://host.example/ws?clientSurface=desktop&frameParts=1&ackWindow=4") {
  const socket = new page.window.WebSocket(url);
  socket.app = [];
  socket.addEventListener("message", event => socket.app.push(event.data));
  if (id) socket.receive(environment(id, label));
  return socket;
}

export const exit = (requestId, value) => ({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });
/** What the server 0.1.18 answered to server.getHostResources (0.1.15 answers with the same fields), with other figures on request. */
export const host = figures => ({
  sampledAt: 1798405323300, cpuUtilization: 0.5403225806451613, cpuCount: 6, availableMemoryBytes: 6269415424, totalMemoryBytes: 12244230144,
  diskFreeBytes: 10345467904, diskTotalBytes: 62269743104, disks: [{ mount: "/", freeBytes: 10345467904, totalBytes: 62269743104, isT3Storage: true }],
  ...figures,
});

export const failed = (requestId, cause) => ({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [cause] } });
/** What the servers 0.1.15 and 0.1.18 answered to projects.readFile: for a file, and with allowMissing for one that is not there. */
export const contents = (relativePath, text) => ({ relativePath, contents: text, byteLength: Buffer.byteLength(text), truncated: false });
export const missing = relativePath => ({ relativePath, contents: "", byteLength: 0, truncated: false, exists: false });

export const ledgerPath = "~/.t3-bridge/ledger.json";
export const folder = id => "/home/user/.t3-bridge/plugins/" + id;
export const data = (id, name) => "~/.t3-bridge/data/" + id + "/page/" + name;
export const ledger = statuses => JSON.stringify({ version: 1, plugins: Object.fromEntries(Object.entries(statuses).map(([id, status]) => [id, { dir: folder(id), status, revision: "r" }])) });
export const pageJson = (label, more) => JSON.stringify({ version: 1, label, icon: "box", data: [], ...more });

/** The three plugins of the acceptance criterion: alpha is enabled and has a page, beta has none, gamma is disabled. */
export const threePlugins = () => ({
  [ledgerPath]: ledger({ alpha: "enabled", beta: "enabled", gamma: "disabled" }),
  [folder("alpha") + "/page/page.json"]: pageJson("Alpha page", { icon: "chart", data: ["status.json"] }),
  [folder("alpha") + "/page/page.html"]: "<p>alpha</p>",
  [data("alpha", "status.json")]: '{"count":1}',
  [folder("gamma") + "/page/page.json"]: pageJson("Gamma"),
  [folder("gamma") + "/page/page.html"]: "<p>gamma</p>",
});
/** One enabled plugin per entry of `labels`, each with a page. */
export const plugins = labels => ({
  [ledgerPath]: ledger(Object.fromEntries(Object.keys(labels).map(id => [id, "enabled"]))),
  ...Object.fromEntries(Object.entries(labels).flatMap(([id, label]) => [[folder(id) + "/page/page.json", pageJson(label)], [folder(id) + "/page/page.html", "<p>" + id + "</p>"]])),
});

/**
 * Answers the script's requests on a socket from `files` (path to text, or to a whole reply value, or to a function of the
 * request id giving the frames to send), which a test may change as it goes. Returns the paths asked for so far.
 */
export function serve(socket, files, { figures = host() } = {}) {
  const asked = [];
  const send = socket.send.bind(socket);
  socket.send = text => {
    send(text);
    const { id, tag, payload } = JSON.parse(text);
    const path = tag === "projects.readFile" ? payload.relativePath : tag;
    asked.push(path);
    const file = files[path];
    queueMicrotask(() => {
      if (typeof file === "function") { for (const frame of file(id)) socket.receive(frame); return; }
      if (tag === "projects.readFile") socket.receive(exit(id, file === undefined ? missing(path) : typeof file === "string" ? contents(path, file) : file));
      else if (tag === "server.getHostResources") socket.receive(exit(id, figures));
    });
  };
  return asked;
}
/** A page of the app with one connected server that holds `files`. */
export async function openServed(files, options = {}) {
  const page = openPage(options);
  const socket = connect(page, null);
  const asked = serve(socket, files, options);
  socket.receive(environment("env-1", options.label ?? "Server"));
  await settle();
  return { page, socket, asked, files };
}
