#!/usr/bin/env node
import { readFileSync } from "node:fs";

const { plugin } = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify({ ok: true, output: plugin.config }));
