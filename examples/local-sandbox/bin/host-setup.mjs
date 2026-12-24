#!/usr/bin/env node
import { readConfig } from "../lib/config.mjs";
import { prerequisites } from "../lib/prereq.mjs";

function check() {
  const found = prerequisites(readConfig().image);
  for (const { line } of found) console.log(line);
  return found.every(item => item.ok) ? 0 : 1;
}

process.exitCode = process.argv[2] === "check" ? check() : 2;
