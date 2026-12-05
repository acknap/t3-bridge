import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Scheduler } from "../src/schedule.ts";
import { ROOT, cli, readLines, recordRequest, sandbox, tempDir, writePlugin } from "./helpers.ts";

test("a */1 schedule fires once per minute boundary, and once after a long sleep (criterion 5)", () => {
  const start = new Date(2026, 11, 5, 10, 0, 30);
  const scheduler = new Scheduler([{ pluginId: "p", cron: "*/1 * * * *", run: "bin/x" }], start);
  assert.equal(scheduler.due(new Date(2026, 11, 5, 10, 0, 59)).length, 0);
  const first = scheduler.due(new Date(2026, 11, 5, 10, 1, 0));
  assert.equal(first.length, 1);
  assert.equal(first[0]!.scheduledAt.getTime(), new Date(2026, 11, 5, 10, 1, 0).getTime());
  assert.equal(scheduler.due(new Date(2026, 11, 5, 10, 1, 30)).length, 0);
  assert.equal(scheduler.due(new Date(2026, 11, 5, 10, 2, 0)).length, 1);
  assert.equal(scheduler.due(new Date(2026, 11, 5, 10, 9, 10)).length, 1, "missed minutes fire once");
  assert.equal(scheduler.due(new Date(2026, 11, 5, 10, 9, 50)).length, 0);
});

test("serve runs a schedule hook with the documented request", async () => {
  const { env } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  const log = join(tempDir(), "schedule.jsonl");
  const dir = writePlugin(tempDir(), { id: "ticker", schedule: [{ cron: "* * * * * *", script: recordRequest(log) }] });
  assert.equal(cli(["enable", dir], { env }).status, 0);
  const { serve } = await import("../src/serve.ts");
  const controller = new AbortController();
  const running = serve({ env, signal: controller.signal, log: () => {}, tickMs: 100 });
  const deadline = Date.now() + 8000;
  while (readLines(log).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  await running;
  const [request] = readLines(log) as Record<string, any>[];
  assert.equal(request?.type, "hook");
  assert.equal(request?.name, "schedule");
  assert.equal(request?.event.cron, "* * * * * *");
  assert.ok(request?.event.scheduledAt);
});

test("run --plugin starts a T3 thread with the entry skill and the task as the first message (criterion 7 at unit level)", () => {
  const { env } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  const argsLog = join(tempDir(), "t3-args.json");
  const fakeT3 = join(tempDir(), "t3");
  writeFileSync(fakeT3, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(fakeT3, 0o755);
  const dir = writePlugin(tempDir(), { id: "starter", activation: "manual", skills: ["starter-rules"], entrySkill: "starter-rules" });
  assert.equal(cli(["enable", dir], { env }).status, 0);
  const project = tempDir();
  const result = cli(
    ["run", "--plugin", "starter", "--project", project, "--provider", "my-agent", "--model", "m-1", "--option", "effort=high", "--wait", "Fix the bug"],
    { env: { ...env, T3_BRIDGE_T3_BIN: fakeT3 } },
  );
  assert.equal(result.status, 0, result.stderr);
  const args = JSON.parse(readFileSync(argsLog, "utf8")) as string[];
  assert.deepEqual(args.slice(0, 2), ["thread", "start"]);
  assert.deepEqual(args.slice(2, 9), ["--provider", "my-agent", "--model", "m-1", "--option", "effort=high", "--wait"]);
  assert.equal(args[9], project);
  assert.match(args[10]!, /Marker rule: reply with MARKER-starter-rules\./);
  assert.match(args[10]!, /---\n\nFix the bug$/);
  assert.doesNotMatch(args[10]!, /^---\nname:/, "front matter is not sent");

  const half = cli(["run", "--plugin", "starter", "--provider", "x", "task"], { env: { ...env, T3_BRIDGE_T3_BIN: fakeT3 } });
  assert.equal(half.status, 1);
  assert.match(half.stderr, /--provider and --model go together/);
  assert.equal(cli(["run", "--plugin", "nobody", "task"], { env }).status, 1);
});

test("plugin new creates a plugin that passes plugin check; broken plugins fail with the problem named (criterion 1)", () => {
  const { env } = sandbox();
  const parent = tempDir();
  const created = cli(["plugin", "new", "hello-world", "--dir", parent], { env });
  assert.equal(created.status, 0, created.stderr);
  const dir = join(parent, "hello-world");
  const check = cli(["plugin", "check", dir], { env });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  assert.match(check.stdout, /commands\.hello-world\.hello: ok/);
  assert.match(check.stdout, /hooks\.run\.finished: ok/);
  assert.match(check.stdout, /OK: /);
  assert.equal(cli(["plugin", "new", "hello-world", "--dir", parent], { env }).status, 1, "refuses to overwrite");
  assert.equal(cli(["plugin", "new", "Bad Id", "--dir", parent], { env }).status, 1);

  const example = cli(["plugin", "check", join(ROOT, "examples", "journal")], { env });
  assert.equal(example.status, 0, example.stdout + example.stderr);

  const cases: [string, (m: Record<string, any>, d: string) => void, RegExp][] = [
    ["missing field", (m) => delete m.description, /description: is required/],
    ["unsupported apiVersion", (m) => (m.apiVersion = 9), /apiVersion: unsupported value 9/],
    ["missing declared file", (m) => (m.hooks["run.finished"] = "bin/gone.mjs"), /hooks\.run\.finished: file "bin\/gone\.mjs" does not exist/],
    ["invalid JSON output", (_m, d) => writeFileSync(join(d, "bin", "hello.mjs"), 'console.log("hello")'), /commands\.broken\.hello: plugin "broken": .*printed invalid JSON/],
  ];
  for (const [label, edit, expected] of cases) {
    const brokenParent = tempDir();
    assert.equal(cli(["plugin", "new", "broken", "--dir", brokenParent], { env }).status, 0);
    const brokenDir = join(brokenParent, "broken");
    const manifest = JSON.parse(readFileSync(join(brokenDir, "plugin.json"), "utf8"));
    edit(manifest, brokenDir);
    writeFileSync(join(brokenDir, "plugin.json"), JSON.stringify(manifest));
    const result = cli(["plugin", "check", brokenDir], { env });
    assert.equal(result.status, 1, `${label} should fail`);
    assert.match(result.stdout, expected, `${label}: ${result.stdout}`);
  }
});

test("plugin check never touches the user's real plugin data", () => {
  const { env, bridgeHome } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  assert.equal(cli(["plugin", "check", join(ROOT, "examples", "journal")], { env }).status, 0);
  assert.throws(() => readFileSync(join(bridgeHome, "data", "journal", "journal.tsv")));
});

test("the journal example appends on run.finished and shows the latest lines", () => {
  const { env, bridgeHome } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  assert.equal(cli(["enable", "journal"], { env }).status, 0, "the bundled example is found by id");
  assert.match(cli(["call", "journal.show"], { env }).stdout, /The journal is empty/);
  const script = join(ROOT, "examples", "journal", "bin", "journal.mjs");
  for (let i = 1; i <= 3; i++) {
    const request = {
      apiVersion: 1,
      type: "hook",
      name: "run.finished",
      plugin: { id: "journal", dir: "", dataDir: join(bridgeHome, "data", "journal"), config: {} },
      event: { threadId: `t-${i}`, outcome: "completed" },
    };
    const run = spawnSync(process.execPath, [script], { input: JSON.stringify(request), encoding: "utf8" });
    assert.deepEqual(JSON.parse(run.stdout), { ok: true });
  }
  const shown = cli(["call", "journal.show", '{"limit": 2}'], { env });
  assert.equal(shown.status, 0);
  assert.deepEqual(shown.stdout.trim().split("\n").slice(1).map((l) => l.split("\t")[1]), ["t-2", "t-3"]);
});

test("no agent or vendor names in src/ or examples/ (criterion 8)", () => {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts", "lint-names.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
