import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BridgeError, packageRoot } from "./home.ts";

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** Replaces __ID__ inside every file of the folder. */
function substitute(dir: string, id: string): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      substitute(path, id);
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (text.includes("__ID__")) writeFileSync(path, text.replaceAll("__ID__", id));
  }
}

/** Creates a working plugin from templates/plugin in <parent>/<id>. */
export function newPlugin(id: string, parent: string): string {
  if (!ID.test(id)) throw new BridgeError(`plugin id must match ${ID}: ${id}`);
  const target = resolve(parent, id);
  if (existsSync(target)) throw new BridgeError(`${target} already exists`);
  cpSync(join(packageRoot(), "templates", "plugin"), target, { recursive: true });
  // The skill folder is named after the plugin, so two scaffolded plugins never clash.
  renameSync(join(target, "skills", "__ID__"), join(target, "skills", id));
  substitute(target, id);
  for (const file of readdirSync(join(target, "bin"))) chmodSync(join(target, "bin", file), 0o755);
  return target;
}
