import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { browserScript } from "../desktop/t3-panels.mjs";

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

/** Runs the installed script, exactly as it is written to t3-panels.js, on a fixture page. */
export function openPage({ fixture = "sidebar", desktopBridge, fetch = () => Promise.reject(new TypeError("Failed to fetch")), clock = fakeClock(), WebSocket = FakeSocket, probePort = 3773, appVersion = "0.1.18", prepare = () => {} } = {}) {
  const { document, MutationObserver } = parseHTML(readFileSync(new URL("fixtures/" + fixture + ".html", import.meta.url), "utf8"));
  prepare(document);
  const window = {
    document, MutationObserver, desktopBridge, fetch, WebSocket, URL, AbortController,
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    addEventListener() {}, removeEventListener() {},
  };
  runInNewContext(browserScript({ probePort, appVersion }), { window });
  const item = () => document.querySelector('button[aria-label="Panels"]');
  return {
    window, document, clock, item,
    dialog: () => document.querySelector('[role="dialog"]'),
    open: async () => { item().click(); await settle(); },
    /** The rows of each environment, as the window shows them: {heading, "File read", "Port forward"}. */
    rows: () => [...document.querySelectorAll("[data-panels-environment]")].map(section => ({
      heading: section.querySelector("h3").textContent,
      ...Object.fromEntries([...section.querySelectorAll("dt")].map(name => [name.textContent, name.nextElementSibling.textContent])),
    })),
  };
}
