import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ID_PATTERN } from "./manifest.ts";

export const TEMPLATE_DIR = fileURLToPath(new URL("../templates/plugin/", import.meta.url));

/** Creates `<dir>/<id>` from the plugin template and returns its path. */
export function newPlugin(id: string, dir: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`id must match ${ID_PATTERN.source}, got ${JSON.stringify(id)}`);
  const dest = join(resolve(dir), id);
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  mkdirSync(resolve(dir), { recursive: true });
  copyTemplate(TEMPLATE_DIR, dest, id);
  return dest;
}

function copyTemplate(from: string, to: string, id: string): void {
  mkdirSync(to);
  for (const name of readdirSync(from).sort()) {
    const source = join(from, name);
    const target = join(to, name.replaceAll("__id__", id));
    const stat = statSync(source);
    if (stat.isDirectory()) copyTemplate(source, target, id);
    else {
      writeFileSync(target, readFileSync(source, "utf8").replaceAll("{{id}}", id), { flag: "wx" });
      // Package managers may drop the execute bit of template files; executables keep their mode here.
      if ((stat.mode & 0o111) !== 0 || /\.(mjs|js|sh)$/.test(name)) chmodSync(target, 0o755);
    }
  }
}
