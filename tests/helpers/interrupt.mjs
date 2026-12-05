// Runs the t3-bridge CLI (dist/cli.js) and interrupts it at an exact point: right after the n-th call of one
// node:fs function whose first argument (the path) includes a given text, the process sends itself a real signal
// (SIGINT or SIGKILL), with its default action, as a user pressing Ctrl-C or a killed process would.
//
// Usage: T3B_INTERRUPT='{"fn":"renameSync","match":"ledger.json","nth":1,"signal":"SIGKILL"}' \
//          node tests/helpers/interrupt.mjs <t3-bridge arguments...>
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const spec = JSON.parse(process.env.T3B_INTERRUPT ?? "null");
if (spec === null) throw new Error("T3B_INTERRUPT is not set");
const fs = createRequire(import.meta.url)("node:fs");
const original = fs[spec.fn];
if (typeof original !== "function") throw new Error(`node:fs has no function ${spec.fn}`);
let seen = 0;
fs[spec.fn] = function (...args) {
  const result = original.apply(this, args);
  if (typeof args[0] === "string" && args[0].includes(spec.match) && ++seen === spec.nth) {
    process.kill(process.pid, spec.signal);
    for (;;); // the signal ends the process; nothing after this point runs
  }
  return result;
};
syncBuiltinESMExports(); // ES module imports of node:fs see the wrapped function

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
process.argv = [process.argv[0], cli, ...process.argv.slice(2)];
await import(cli);
