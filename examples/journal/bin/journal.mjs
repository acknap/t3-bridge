#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

try {
  const request = JSON.parse(readFileSync(0, "utf8"));
  const dir = join(process.env.T3_BRIDGE_HOME, "data", "journal");
  const file = join(dir, "journal.tsv");
  let output;
  if (request.type === "hook" && request.name === "run.finished") {
    const { occurredAt, threadId, outcome } = request.event;
    if (![occurredAt, threadId, outcome].every(value => typeof value === "string" && value && !/[\t\r\n]/.test(value))) {
      throw new Error("Expected occurredAt, threadId and outcome");
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(file, [occurredAt, threadId, outcome].join("\t") + "\n", { mode: 0o600 });
  } else if (request.type === "command" && request.name === "journal.show") {
    try {
      output = readFileSync(file, "utf8").trimEnd().split("\n").slice(-20).join("\n");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      output = "";
    }
  } else {
    throw new Error("Unsupported journal invocation");
  }
  console.log(JSON.stringify({ ok: true, output }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: { message: error.message } }));
}
