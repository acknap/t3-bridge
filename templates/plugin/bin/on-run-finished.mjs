#!/usr/bin/env node
// A t3-bridge hook: called with { event: { threadId, outcome, ... } } when a T3 turn ends.
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

const { threadId, outcome } = request.event ?? {};
appendFileSync(join(request.plugin.dataDir, "runs.log"), `${new Date().toISOString()} ${threadId} ${outcome}\n`);
console.log(JSON.stringify({ ok: true }));
