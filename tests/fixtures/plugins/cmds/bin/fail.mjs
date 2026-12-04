#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(JSON.stringify({ ok: false, error: { message: "boom" } }) + "\n"));
