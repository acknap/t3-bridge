#!/usr/bin/env node
// A t3-bridge hook: called after each finished T3 run while "t3-bridge serve" is running.
// Request: { apiVersion, type: "hook", name: "run.finished", plugin, event: { threadId, projectId, runId, outcome, occurredAt, ... } }
import { appendFileSync } from "node:fs";
import { join } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const { plugin, event } = JSON.parse(raw);

// plugin.dataDir is a folder t3-bridge gives every plugin for its own files.
appendFileSync(join(plugin.dataDir, "runs.log"), `${event.occurredAt}\t${event.threadId}\t${event.outcome}\n`);
console.log(JSON.stringify({ ok: true }));
