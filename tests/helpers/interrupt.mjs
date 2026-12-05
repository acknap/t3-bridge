// Runs the t3-bridge CLI (dist/cli.js) and interrupts it at an exact point: right after the n-th call of one
// node:fs function whose first argument (the path) includes a given text, the process sends itself a real signal
// (SIGINT or SIGKILL), with its default action, as a user pressing Ctrl-C or a killed process would.
//
// Usage: T3B_INTERRUPT='{"fn":"renameSync","match":"ledger.json","nth":1,"signal":"SIGKILL"}' \
//          node tests/helpers/interrupt.mjs <t3-bridge arguments...>
//
// Sweep mode: with "fns" (a list of node:fs functions) instead of "fn", every call of any of them counts, on any
// path ("match" is optional), except an openSync that only reads. Kill points are then numbered 1, 2, ... over
// all calls that change the file system. With "trace" (a file path) and no "nth", nothing is interrupted and
// the calls that count are written to that file, one JSON array [function, path] per line, when the process exits.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const spec = JSON.parse(process.env.T3B_INTERRUPT ?? "null");
if (spec === null) throw new Error("T3B_INTERRUPT is not set");
const fs = createRequire(import.meta.url)("node:fs");
const appendFileSync = fs.appendFileSync;
const names = spec.fns ?? [spec.fn];
const trace = [];
let seen = 0;

/** True for an openSync that can change the file (create, truncate or write), false for one that only reads. */
function opensForWriting(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "number") return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)) !== 0;
  return flags !== "r" && flags !== "rs" && flags !== "sr";
}

for (const name of names) {
  const original = fs[name];
  if (typeof original !== "function") throw new Error(`node:fs has no function ${name}`);
  fs[name] = function (...args) {
    const result = original.apply(this, args);
    const path = typeof args[0] === "string" ? args[0] : typeof args[0] === "number" ? `fd:${args[0]}` : String(args[0]);
    const counts =
      (spec.match === undefined || (typeof args[0] === "string" && args[0].includes(spec.match))) &&
      (spec.fns === undefined || name !== "openSync" || opensForWriting(args[1]));
    if (counts) {
      ++seen;
      if (spec.trace !== undefined) trace.push(JSON.stringify([name, path]));
      if (seen === spec.nth) {
        process.kill(process.pid, spec.signal);
        for (;;); // the signal ends the process; nothing after this point runs
      }
    }
    return result;
  };
}
syncBuiltinESMExports(); // ES module imports of node:fs see the wrapped functions
if (spec.trace !== undefined) {
  process.on("exit", () => appendFileSync(spec.trace, trace.map((line) => `${line}\n`).join("")));
}

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
process.argv = [process.argv[0], cli, ...process.argv.slice(2)];
await import(cli);
