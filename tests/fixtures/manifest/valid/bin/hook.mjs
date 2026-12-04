#!/usr/bin/env node
let data = "";
process.stdin.on("data", (chunk) => (data += chunk));
process.stdin.on("end", () => {
  const request = JSON.parse(data);
  process.stdout.write(JSON.stringify({ ok: true, output: request.input ?? null }) + "\n");
});
