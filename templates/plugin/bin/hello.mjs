#!/usr/bin/env node
// A t3-bridge command: read one JSON request from stdin, print one JSON response on stdout.
// Request: { apiVersion, type: "command", name, plugin: { id, dir, dataDir, config }, cwd, input }
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);

const name = typeof request.input?.name === "string" && request.input.name !== "" ? request.input.name : "world";
console.log(JSON.stringify({ ok: true, output: `Hello, ${name}! (from the ${request.plugin.id} plugin)` }));
