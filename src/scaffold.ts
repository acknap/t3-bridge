import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BridgeError, PACKAGE_ROOT } from "./home.ts";

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const TEMPLATE = join(PACKAGE_ROOT, "templates", "plugin");

function copyTemplate(from: string, to: string, id: string): string[] {
  const written: string[] = [];
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const name = entry.name.replaceAll("__ID__", id);
    const source = join(from, entry.name);
    const target = join(to, name);
    if (entry.isDirectory()) {
      written.push(...copyTemplate(source, target, id));
      continue;
    }
    writeFileSync(target, readFileSync(source, "utf8").replaceAll("__ID__", id));
    chmodSync(target, statSync(source).mode & 0o777);
    written.push(target);
  }
  return written;
}

/** Create a working plugin with one skill, one command and one hook. */
export function newPlugin(id: string, parent: string): { dir: string; files: string[] } {
  if (!ID_RE.test(id)) throw new BridgeError(`"${id}" is not a valid plugin id: use lowercase letters, digits and hyphens`);
  const dir = resolve(parent, id);
  if (existsSync(dir)) throw new BridgeError(`${dir} already exists`);
  return { dir, files: copyTemplate(TEMPLATE, dir, id) };
}
