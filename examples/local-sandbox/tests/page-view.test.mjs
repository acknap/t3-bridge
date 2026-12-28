// The page itself: page/page.json and the function view() of page/page.html, which turns a message into markup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { plugin, readJson } from "./harness.mjs";

const html = () => readFileSync(join(plugin, "page", "page.html"), "utf8");
const NOW = Date.parse("2030-01-02T12:00:00Z");
const iso = ms => new Date(ms).toISOString();
const inMinutes = minutes => NOW / 1000 + minutes * 60;
const row = (id, minutes, thread, more = {}) => ({ sandbox: id, model: "model-" + id.at(-1), state: "active", created: iso(NOW - 30 * 60_000), deadline: inMinutes(minutes), thread, ...more });
const status = (sandboxes, more = {}) => ({
  version: 1, written: iso(NOW - 20_000), memory: { totalMiB: 11_719, availableMiB: 5837 }, disk: { totalMiB: 59_392, freeMiB: 8192 }, load1: 1.98, cpus: 6, sandboxes, ...more,
});

/** The markup view() makes of `file` at `now`, in a context without a document, and its text alone. */
function view(file, now = NOW, zone = "UTC") {
  const context = createContext({ Intl });
  const [, script] = html().match(/<script>([^]*?)<\/script>/);
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    runInContext(script, context);
    context.message = { version: 1, now, environment: { label: "Server" }, host: null, data: { "status.json": file } };
    const markup = runInContext("view(message, message.now)", context);
    return { markup, text: markup.replace(/<[^>]*>/g, "\n").replace(/\n+/g, "\n") };
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
}

test("page.json names the item, and page.html holds everything it needs", () => {
  assert.deepEqual(readJson(join(plugin, "page", "page.json")), { version: 1, label: "Sandboxes", icon: "box", data: ["status.json"] });
  const text = html();
  assert.ok(Buffer.byteLength(text) < 256 * 1024);
  assert.doesNotMatch(text, /\b(src|href|srcset|action)\s*=|@import|url\(|https?:|\bfetch\b|XMLHttpRequest|WebSocket|\beval\b|new Function|postMessage/);
  assert.equal(text.match(/<script/g).length, 1);
  const names = new Set([..."background foreground card muted-foreground border success warning destructive radius font-sans font-mono".split(" ")]);
  for (const [, name, rest] of text.matchAll(/var\(--([a-z-]+)(\s*,)?/g)) if (names.has(name)) assert.ok(rest, "--" + name + " has no fallback");
});

test("without a usable status the page says so", () => {
  for (const file of [null, undefined, [], "text", { version: 2 }, { version: 1 }]) assert.match(view(file).text, /No status yet/);
});

test("the four cards show the file's figures, and an empty list says that no sandbox is running", () => {
  const { text, markup } = view(status([]));
  assert.match(text, /Sandboxes\n0\n0 working · 0 idle\n/);
  assert.match(text, /Memory free\n5\.7\nof 11\.4 GiB\n/);
  assert.match(text, /Disk free\n8\.0\nof 58\.0 GiB\n/);
  assert.match(text, /Load\n1\.98\n6 cores\n/);
  assert.match(text, /No sandboxes are running/);
  assert.doesNotMatch(text, /older than/);
  assert.doesNotMatch(markup, /class="row"/);
  const none = view(status([], { memory: null, disk: null, load1: null })).text;
  assert.match(none, /Memory free\n–\n[^]*Disk free\n–\n[^]*Load\n–\n6 cores/);
  assert.doesNotMatch(none, /NaN|null|undefined/);
});

test("a status older than three minutes is marked, and its figures stay", () => {
  const { text } = view(status([row("sb_aaaaaaaaaa", 20, null)], { written: iso(NOW - 4 * 60_000) }));
  assert.match(text, /Status is older than 3 minutes/);
  assert.match(text, /sb_aaaaaaaaaa/);
  assert.doesNotMatch(view(status([], { written: iso(NOW - 3 * 60_000) })).text, /older than/);
});

test("a row shows the sandbox, its model, its thread, whether it works, and the time left in the colour of its urgency", () => {
  const { text, markup } = view(status([
    row("sb_aaaaaaaaaa", 20, { title: "Fix the parser", working: true }),
    row("sb_bbbbbbbbbb", 10, null),
  ]));
  assert.match(text, /Sandboxes\n2\n1 working · 1 idle\n/);
  assert.match(text, /sb_aaaaaaaaaa\nmodel-a\nFix the parser\nworking\n20:00\nuntil 12:20\n/);
  assert.match(text, /sb_bbbbbbbbbb\nmodel-b\nNo thread\nidle\n10:00\nuntil 12:10\n/);
  const colours = minutes => [...view(status([row("sb_aaaaaaaaaa", minutes, null)])).markup.matchAll(/class="(?:fut|left) (\w+)"/g)].map(found => found[1]);
  for (const [minutes, colour] of [[20, "ok"], [15, "ok"], [14.99, "warn"], [10, "warn"], [6, "warn"], [5.99, "late"], [5, "late"], [0, "late"]]) assert.deepEqual(colours(minutes), [colour, colour], minutes + " minutes");
  const [first, second] = [...markup.matchAll(/--c:([^"]+)"/g)].map(found => found[1]);
  assert.notEqual(first, second, "each name has its own colour");
});

test("the bar runs from creation to deadline in a window of one hour back and one hour ahead", () => {
  const bar = (created, minutes) => [...view(status([row("sb_aaaaaaaaaa", minutes, null, { created: iso(NOW - created * 60_000) })])).markup.matchAll(/class="(past|fut)[^"]*" style="left:([\d.]+)%;width:([\d.]+)%"/g)].map(found => found.slice(1));
  assert.deepEqual(bar(30, 30), [["past", "25", "25"], ["fut", "50", "25"]]);
  assert.deepEqual(bar(300, 90), [["past", "0", "50"], ["fut", "50", "50"]], "cut off at the ends of the window");
  assert.deepEqual(bar(30, -1), [["past", "25", "25"], ["fut", "50", "0"]]);
});

test("the time left counts down with the clock, in minutes and seconds, and the deadline is in local time", () => {
  const file = status([row("sb_aaaaaaaaaa", 61, null)]);
  assert.match(view(file).text, /\n61:00\nuntil 13:01\n/);
  assert.match(view(file, NOW + 1000).text, /\n60:59\n/);
  assert.match(view(file, NOW + 55_500).text, /\n60:04\n/);
  assert.match(view(file, NOW + 62 * 60_000).text, /\n0:00\n/);
  assert.match(view(file, NOW, "Asia/Tokyo").text, /until 22:01/);
});

test("what T3 did not tell is said, and a sandbox without a lease has no time left", () => {
  const { text } = view(status([row("sb_aaaaaaaaaa", 20, { title: null, working: null }), row("sb_bbbbbbbbbb", 0, null, { state: "ended", deadline: null })]));
  assert.match(text, /Sandboxes\n2\n0 working · 1 idle · 1 unknown\n/);
  assert.match(text, /Thread title unknown\nunknown\n/);
  assert.match(text, /No thread\nidle\n–\n/);
  assert.doesNotMatch(text, /NaN|null|undefined/);
});

test("text of the file is shown as text, and twenty sandboxes have twenty colours", () => {
  const { markup } = view(status([row("sb_aaaaaaaaaa", 20, { title: '<img src=x onerror="x">&\'', working: false }, { model: "<b>m</b>" })]));
  assert.doesNotMatch(markup, /<img|<b>m/);
  assert.ok(markup.includes("&lt;img src=x onerror=&quot;x&quot;&gt;&amp;&#39;"));
  assert.ok(markup.includes("&lt;b&gt;m&lt;/b&gt;"));
  const many = view(status(Array.from({ length: 20 }, (_, i) => row("sb_aaaaaaaa" + String(i).padStart(2, "0"), 20, null)))).markup;
  assert.equal(new Set([...many.matchAll(/--c:([^"]+)"/g)].map(found => found[1])).size, 20);
});
