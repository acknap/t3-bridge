#!/usr/bin/env node
// One executable serves both parts of the plugin:
//   hook    run.finished  -> append "<time>\t<thread id>\t<outcome>" to journal.tsv
//   command journal.show  -> print the last lines of journal.tsv
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const file = join(request.plugin.dataDir, "journal.tsv");

const reply = (value) => console.log(JSON.stringify(value));

if (request.type === "hook" && request.name === "run.finished") {
  const event = request.event ?? {};
  const time = event.occurredAt ?? new Date().toISOString();
  appendFileSync(file, `${time}\t${event.threadId ?? "unknown"}\t${event.outcome ?? "unknown"}\n`);
  reply({ ok: true });
} else if (request.type === "command" && request.name === "journal.show") {
  const count = Number(request.input?.lines ?? 20);
  if (!Number.isInteger(count) || count < 1) {
    reply({ ok: false, error: { message: `"lines" must be a positive whole number, got ${request.input?.lines}` } });
  } else {
    const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    reply({ ok: true, output: lines.length === 0 ? "The journal is empty." : lines.slice(-count).join("\n") });
  }
} else {
  reply({ ok: false, error: { message: `journal does not handle ${request.type} "${request.name}"` } });
}
