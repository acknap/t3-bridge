#!/usr/bin/env node
// write-status.mjs [--out <folder>]
//
// Writes the status file of the page (lib/page.mjs), once. `start`, `stop` and the relay of a sandbox begin it in the
// background. With --out it writes the file into that folder, which must exist or be creatable, and changes nothing in
// the bridge home.
import { writeStatus } from "../lib/page.mjs";

process.umask(0o077);
const [option, folder, ...rest] = process.argv.slice(2);
if (option !== undefined && (option !== "--out" || !folder || rest.length)) {
  console.error("Usage: write-status.mjs [--out <folder>]");
  process.exitCode = 2;
} else {
  try {
    await writeStatus(undefined, folder);
  } catch (error) {
    console.error("The status file was not written: " + error.message);
    process.exitCode = 1;
  }
}
