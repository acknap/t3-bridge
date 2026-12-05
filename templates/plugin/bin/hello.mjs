#!/usr/bin/env node
// A t3-bridge command: read one JSON request from stdin, print one JSON response to stdout.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

const name = request.input?.name ?? "world";
console.log(JSON.stringify({ ok: true, output: `Hello, ${name}! (from plugin ${request.plugin.id})` }));
