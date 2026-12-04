#!/usr/bin/env node
// Hook of the {{id}} plugin for the moment "run.finished".
// Hooks react only: they receive one JSON request on stdin and answer one JSON response on stdout.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));

process.stderr.write(`{{id}}: received ${request.name}\n`);
process.stdout.write(JSON.stringify({ ok: true }) + "\n");
