#!/usr/bin/env node
// Command "{{id}}.hello" of the {{id}} plugin.
// t3-bridge writes one JSON request to stdin and reads one JSON response from stdout.
// Write diagnostics to stderr only.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));

const name = typeof request.input?.name === "string" && request.input.name !== "" ? request.input.name : "world";
process.stdout.write(JSON.stringify({ ok: true, output: `Hello, ${name}, from the {{id}} plugin.` }) + "\n");
