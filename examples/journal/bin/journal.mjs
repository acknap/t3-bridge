#!/usr/bin/env node
// The journal plugin's only executable. It serves both the `journal.show` command and the `run.finished` hook.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);
const journal = join(request.plugin.dataDir, "journal.tsv");
const reply = (response) => console.log(JSON.stringify(response));

if (request.type === "hook" && request.name === "run.finished") {
  const { threadId, outcome } = request.event;
  appendFileSync(journal, `${new Date().toISOString()}\t${threadId}\t${outcome}\n`);
  reply({ ok: true });
} else if (request.type === "command" && request.name === "journal.show") {
  const limit = Number.isInteger(request.input?.limit) && request.input.limit > 0 ? request.input.limit : 20;
  const lines = existsSync(journal) ? readFileSync(journal, "utf8").split("\n").filter(Boolean) : [];
  if (lines.length === 0) reply({ ok: true, output: "The journal is empty: no T3 run has finished since the journal plugin was enabled." });
  else reply({ ok: true, output: ["time\tthread\toutcome", ...lines.slice(-limit)].join("\n") });
} else {
  reply({ ok: false, error: { message: `journal does not handle ${request.type} "${request.name}"` } });
}
