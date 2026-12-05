import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, makeEnv, makePlugin, ROOT } from "./helpers.ts";

test("plugin check passes the bundled example (criterion 1)", () => {
  const { env } = makeEnv();
  const result = cli(["plugin", "check", join(ROOT, "examples", "journal")], env);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^ok:/);
});

test("plugin new creates a plugin that passes check and works (criterion 1)", () => {
  const { env, dir } = makeEnv();
  const created = cli(["plugin", "new", "hello-world", "--dir", dir], env);
  assert.equal(created.code, 0, created.stderr);
  const plugin = join(dir, "hello-world");
  const manifest = JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8"));
  assert.equal(manifest.id, "hello-world");
  assert.equal(Object.keys(manifest.commands).length, 1);
  assert.equal(Object.keys(manifest.hooks).length, 1);
  assert.deepEqual(readdirSync(join(plugin, "skills")), ["hello-world"]);
  assert.equal(cli(["plugin", "check", plugin], env).code, 0);
  cli(["install"], env);
  cli(["enable", plugin], env);
  assert.match(cli(["call", "hello-world.hello", '{"name":"Ann"}'], env).stdout, /Hello, Ann!/);
  assert.equal(cli(["plugin", "new", "hello-world", "--dir", dir], env).code, 2, "refuses to overwrite");
});

test("plugin check names the problem for broken plugins (criterion 1)", () => {
  const { env, dir } = makeEnv();
  const cases: Array<[string, (plugin: string) => void, RegExp]> = [
    ["missing-id", (p) => edit(p, (m) => delete m.id), /missing field "id"/],
    ["api-two", (p) => edit(p, (m) => (m.apiVersion = 2)), /unsupported "apiVersion" 2/],
    ["unknown-key", (p) => edit(p, (m) => (m.colour = "red")), /unknown field "colour"/],
    ["missing-file", (p) => edit(p, (m) => (m.commands = { "x.y": { run: "bin/nope.sh", description: "d" } })), /"commands\.x\.y\.run" points to a file that does not exist: bin\/nope\.sh/],
    ["no-entry", (p) => edit(p, (m) => (m.activation = "always")), /missing field "entrySkill"/],
    ["bad-json", () => {}, /command bad-json\.x \(bin\/s0\.mjs\): .*did not print a JSON response/],
    ["bad-cron", () => {}, /invalid cron expression "every day"/],
    ["bad-skill", (p) => writeFileSync(join(p, "skills", "s1", "SKILL.md"), "no front matter\n"), /must start with front matter/],
  ];
  for (const [id, mutate, expected] of cases) {
    const plugin = makePlugin(dir, {
      id,
      skills: ["s1", "s2"],
      ...(id === "bad-json" ? { commands: { "bad-json.x": `console.log("hello")` } } : {}),
      ...(id === "bad-cron" ? { schedule: [{ cron: "every day", script: "" }] } : {}),
    });
    mutate(plugin);
    const result = cli(["plugin", "check", plugin], env);
    assert.notEqual(result.code, 0, id);
    assert.match(result.stderr, expected, id);
  }
});

function edit(plugin: string, change: (manifest: any) => void) {
  const file = join(plugin, "plugin.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  change(manifest);
  writeFileSync(file, JSON.stringify(manifest));
}

test("plugin check does not touch the user's t3-bridge home", () => {
  const { env, home } = makeEnv();
  cli(["plugin", "check", join(ROOT, "examples", "journal")], env);
  assert.deepEqual(readdirSync(home), []);
});

test("the journal example records runs and shows them", () => {
  const { env } = makeEnv();
  cli(["install"], env);
  assert.equal(cli(["enable", "journal"], env).code, 0, "enables the bundled example by id");
  assert.match(cli(["call", "journal.show"], env).stdout, /The journal is empty/);
  for (const outcome of ["completed", "failed"]) {
    const event = JSON.stringify({ threadId: `thread:${outcome}`, outcome, occurredAt: "2026-01-01T00:00:00Z" });
    assert.equal(cli(["emit", "run.finished", event], env).code, 0);
  }
  const shown = cli(["call", "journal.show", '{"lines":1}'], env).stdout;
  assert.equal(shown, "2026-01-01T00:00:00Z\tthread:failed\tfailed\n");
  assert.equal(cli(["call", "journal.show", '{"lines":0}'], env).code, 2);
});

test("no agent or vendor names in src or examples (criterion 8)", () => {
  const pattern = /claude|codex|anthropic|openai|gemini|antigravity|grok|opencode/i;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (pattern.test(readFileSync(path, "utf8")) || pattern.test(entry)) offenders.push(path);
    }
  };
  walk(join(ROOT, "src"));
  walk(join(ROOT, "examples"));
  assert.deepEqual(offenders, []);
});
