#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write("journal is empty\n"));
