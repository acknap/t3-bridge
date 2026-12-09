#!/usr/bin/env node
// The plugin.disabled hook.
import { readFileSync } from "node:fs";

readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ ok: true }) + "\n", () => process.exit(0));
