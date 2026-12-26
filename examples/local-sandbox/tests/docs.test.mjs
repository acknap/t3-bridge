import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { plugin, readJson } from "./harness.mjs";

const read = (...path) => readFileSync(join(plugin, ...path), "utf8");

test("the README begins with the two commands of the first use, names every config key and command, and says for each driver what was verified", () => {
  const readme = read("README.md");
  assert.deepEqual(readme.match(/(?:^ {4}\S.*\n)+/m)[0].trim().split(/\n\s*/), [
    "t3-bridge enable local-sandbox",
    "~/.t3-bridge/plugins/local-sandbox/bin/setup.mjs",
  ]);
  const manifest = readJson(join(plugin, "plugin.json"));
  for (const [key, { default: value }] of Object.entries(manifest.config)) {
    assert.ok(readme.includes("| `" + key + "` |"), key);
    if (value !== "") assert.ok(readme.includes("`" + value + "`"), key + "'s default");
  }
  for (const name of Object.keys(manifest.commands)) assert.ok(readme.includes("| `" + name + "` |"), name);
  assert.match(readme, /bin\/template\.mjs/);
  const { url } = readJson("config/targets.default.json").githubToken;
  assert.ok(readme.includes(url), "the page that creates a GitHub token");
  for (const permission of ["`Contents`", "`Pull requests`", "`Metadata`", "`Workflows`"]) assert.ok(readme.includes(permission), permission);
  assert.match(readme, /every worker can read (the|this) token/i);
  assert.match(readme, /responsible for.*terms of the provider/);
  // The table names each driver by its place in providerCommands: the name lint forbids some of the ids.
  const drivers = Object.values(readJson("config/targets.default.json").providerCommands);
  const rows = [...readme.matchAll(/^\| (\d+) \|.*\| (verified live|setup verified with a rejected test key) \|/gm)];
  assert.deepEqual(rows.map(([, number]) => Number(number)), drivers.map((_, index) => index + 1));
  assert.equal(drivers[rows.length - 1], "agy");
});

test("the skill gives the steps of a delegation, and no text of the plugin names another plugin", () => {
  const skill = read("skills", "local-sandbox", "SKILL.md");
  const places = ["local-sandbox.status", "local-sandbox.start '", "isolation `shared`", "clones the repository", "local-sandbox.stop '"].map(text => skill.indexOf(text, skill.indexOf("## 1.")));
  assert.ok(places.every((at, index) => at > (places[index - 1] ?? 0)), String(places));
  const first = skill.slice(skill.indexOf("## The first setup"));
  const steps = ["host-setup.mjs install", "call local-sandbox.logins", "ask the user which", "Before you open any card", "`hint`", "do not write in the chat", "its own `request_secret` card", "`url`", "cancelled", "call local-sandbox.setup '", "Repeat `local-sandbox.start`"].reduce((found, text) => [...found, first.indexOf(text, found.at(-1) ?? 0)], []);
  assert.ok(steps.every((at, index) => at > (steps[index - 1] ?? 0)), String(steps));
  assert.match(first, /Never put two secrets in one card/);
  assert.match(first, /Never copy a login of this machine/);
  assert.match(first, /--password-file/);
  assert.match(skill, /only the T3 tools `request_secret` and `send_to_user`/);
  assert.match(skill, /nothing is kept for a finished sandbox/);
  assert.match(skill, /no sandbox of that id exists on this machine.*no longer listed/);
  const readme = read("README.md");
  assert.match(readme, /Nothing is kept for a finished sandbox/);
  assert.match(readme, /`No sandbox <id> exists on this machine`.*no longer listed/);
  const others = readdirSync("examples").filter(name => name !== "local-sandbox");
  const row = readFileSync("README.md", "utf8").split("\n").find(line => line.includes("(examples/local-sandbox)"));
  assert.ok(row?.startsWith("| **[local-sandbox](examples/local-sandbox)** | "), "the root README's table row");
  const texts = readdirSync(plugin, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  for (const path of texts) for (const other of others) assert.equal(readFileSync(path, "utf8").includes(other), false, path + " names " + other);
  for (const other of others) assert.equal(row.includes(other), false);
});

test("the README describes the usage source: its service, its entry, what T3 shows without a sandbox and how fresh it is; the skill says it does not block start", () => {
  const readme = read("README.md");
  const section = title => { const at = readme.indexOf("\n## " + title + "\n"); assert.ok(at >= 0, title); return readme.slice(at, readme.indexOf("\n## ", at + 1)); };
  assert.match(section("Host setup"), /^\| .*`t3-sandbox-usage\.service`/m);
  assert.match(section("The usage source"), /Usage → Limits/);
  assert.match(section("What it changes"), /`usageLimitSources`/);
  const limits = section("Limits");
  for (const text of ["No accounts reported", "background-activity profile", "`performance`", "`balanced`", "run `host-setup.mjs install` again"]) assert.ok(limits.includes(text), text);
  assert.match(section("Remove it"), /usage source/);
  assert.match(read("skills", "local-sandbox", "SKILL.md"), /`Usage source` line.*does not (block|prevent) `local-sandbox\.start`/);
});
