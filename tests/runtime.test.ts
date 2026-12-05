import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { pollOnce, T3Events } from "../src/events.ts";
import { dispatch } from "../src/hooks.ts";
import { enabledPlugins } from "../src/plugins.ts";
import { type Clock, nextRun, startSchedules } from "../src/schedule.ts";
import { cli, makeEnv, makePlugin, recordingScript } from "./helpers.ts";

test("schedule fires each entry at its cron times (criterion 5)", async () => {
  const { env, dir } = makeEnv();
  const log = join(dir, "ticks.jsonl");
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "ticker", schedule: [{ cron: "*/1 * * * *", script: recordingScript(log) }] })], env);

  assert.equal(nextRun("*/5 * * * *", new Date("2026-01-01T10:02:30Z")).toISOString(), "2026-01-01T10:05:00.000Z");

  // A fake clock: timers fire when the test advances time.
  let now = Date.parse("2026-01-01T10:00:30Z");
  const timers: Array<{ at: number; callback: () => void; handle: number }> = [];
  let nextHandle = 0;
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const handle = nextHandle++;
      timers.push({ at: now + ms, callback, handle });
      return handle;
    },
    clearTimeout: (handle) => {
      const index = timers.findIndex((timer) => timer.handle === handle);
      if (index !== -1) timers.splice(index, 1);
    },
  };
  const stop = startSchedules(enabledPlugins(env), env, clock);
  const advanceTo = (time: number) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const due = timers[0];
      if (!due || due.at > time) break;
      timers.shift();
      now = due.at;
      due.callback();
    }
    now = time;
  };
  advanceTo(Date.parse("2026-01-01T10:03:10Z"));
  stop();
  assert.equal(timers.length, 0, "stop clears the timers");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const fired = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).event.scheduledFor).sort();
  assert.deepEqual(fired, ["2026-01-01T10:01:00.000Z", "2026-01-01T10:02:00.000Z", "2026-01-01T10:03:00.000Z"]);
});

/** A fake T3: `t3 auth session issue` prints a token; /mcp answers events/poll like T3 0.1.13. */
async function fakeT3(dir: string, options: { firstStatus?: number } = {}) {
  const bin = join(dir, "fake-t3");
  const calls = join(dir, "t3-calls.log");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${JSON.stringify(calls)}\necho token-$(wc -l < ${JSON.stringify(calls)} | tr -d ' ')\n`);
  chmodSync(bin, 0o755);
  const requests: Array<{ headers: Record<string, unknown>; body: any }> = [];
  let served = 0;
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", () => {
      const body = JSON.parse(text);
      requests.push({ headers: request.headers, body });
      served++;
      if (served === 1 && options.firstStatus) {
        response.writeHead(options.firstStatus).end("expired");
        return;
      }
      const name = body.params.name;
      const events =
        body.params.cursor === null && name === "thread.run_settled"
          ? [{ eventId: "e1", timestamp: "2026-01-01T00:00:01Z", data: { type: name, id: "m1", threadId: "thread:1", projectId: "project:1", runId: "run:1", outcome: "completed", occurredAt: "2026-01-01T00:00:01Z" } }]
          : [];
      const result = { events, cursor: `${name}.1`, truncated: false, hasMore: false, nextPollMs: 1000 };
      // Answer as an event stream, the way a Streamable HTTP server may.
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { bin, calls, requests, url, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("events: polls T3, delivers run.finished to hooks, keeps the cursor, re-issues the token on 401 (criteria 5, 6)", async () => {
  const { env, dir } = makeEnv();
  const t3 = await fakeT3(dir, { firstStatus: 401 });
  env.T3_BRIDGE_T3_BIN = t3.bin;
  const log = join(dir, "finished.jsonl");
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "watch", hooks: { "run.finished": recordingScript(log) } })], env);

  const client = new T3Events({ url: t3.url, t3Bin: t3.bin });
  await pollOnce(client, (moment, event) => dispatch(moment, event, env), env);
  await pollOnce(client, (moment, event) => dispatch(moment, event, env), env);
  await t3.close();

  const delivered = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(delivered.length, 1, "the same event is not delivered twice");
  assert.equal(delivered[0].name, "run.finished");
  assert.deepEqual(delivered[0].event, {
    eventId: "e1",
    occurredAt: "2026-01-01T00:00:01Z",
    threadId: "thread:1",
    projectId: "project:1",
    runId: "run:1",
    outcome: "completed",
  });
  assert.deepEqual(JSON.parse(readFileSync(join(env.T3_BRIDGE_HOME!, "cursor.json"), "utf8")), {
    "thread.run_settled": "thread.run_settled.1",
    "thread.needs_input": "thread.needs_input.1",
  });
  const issued = readFileSync(t3.calls, "utf8").trim().split("\n");
  assert.equal(issued.length, 2, "a 401 makes t3-bridge issue a new token once");
  assert.match(issued[0]!, /^auth session issue --token-only --ttl 30d/);
  const last = t3.requests.at(-1)!;
  assert.equal(last.headers.authorization, "Bearer token-2");
  assert.equal(last.headers["mcp-method"], "events/poll");
  assert.equal(last.headers["mcp-protocol-version"], "2026-07-28");
  assert.deepEqual(last.body.params._meta["io.modelcontextprotocol/clientCapabilities"], {
    extensions: { "io.modelcontextprotocol/events": {} },
  });
});

test("run --plugin starts a T3 thread whose first message holds the entry skill (criterion 7)", () => {
  const { env, dir } = makeEnv();
  const args = join(dir, "args.json");
  const bin = join(dir, "fake-t3.mjs");
  writeFileSync(bin, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(args)}, JSON.stringify(process.argv.slice(2)));\n`.replace("require(\"node:fs\")", "(await import(\"node:fs\"))"));
  chmodSync(bin, 0o755);
  env.T3_BRIDGE_T3_BIN = bin;
  cli(["install"], env);
  cli(["enable", makePlugin(dir, { id: "m", skills: ["m-skill"], activation: "manual", entrySkill: "m-skill" })], env);
  const result = cli(["run", "--plugin", "m", "--project", "/work/app", "--provider", "codex-x", "--model", "m1", "--option", "effort=high", "--wait", "fix the bug"], env);
  assert.equal(result.code, 0, result.stderr);
  const argv = JSON.parse(readFileSync(args, "utf8"));
  assert.deepEqual(argv.slice(0, 9), ["thread", "start", "--provider", "codex-x", "--model", "m1", "--option", "effort=high", "--wait"]);
  assert.equal(argv[9], "/work/app");
  assert.match(argv[10], /Skill m-skill of m\.[\s\S]*---\n\nfix the bug$/);
});
