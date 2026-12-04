#!/usr/bin/env node
let data = "";
process.stdin.on("data", (chunk) => (data += chunk));
process.stdin.on("end", () => {
  process.stderr.write("echo: diagnostics go to stderr\n");
  process.stdout.write(JSON.stringify({ ok: true, output: { request: JSON.parse(data), cwd: process.cwd() } }) + "\n");
});
