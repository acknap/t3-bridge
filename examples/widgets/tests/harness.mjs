import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createPackageWithOptions } from "@electron/asar";

export const inner = "apps/server/dist/client/";

export function temporary(t) {
  const folder = mkdtempSync(join(tmpdir(), "widgets-test-"));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
}

export function put(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Every file under a folder: its path with "/" and its bytes. */
export function tree(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort()
    .map(path => [relative(root, path).replaceAll("\\", "/"), readFileSync(path)]));
}

/** An unpacked Windows app whose server.asar holds `client` under the inner path. */
export async function app(root, client, { version = "0.1.18", unpack = "*.woff2" } = {}) {
  const source = join(root, "source");
  rmSync(source, { recursive: true, force: true });
  put(source, { "package.json": JSON.stringify({ name: "t3code-server", version }), "apps/server/dist/bin.mjs": "server" });
  put(join(source, inner), client);
  const archive = join(root, "app", "resources", "server.asar");
  rmSync(join(root, "app"), { recursive: true, force: true });
  mkdirSync(dirname(archive), { recursive: true });
  await createPackageWithOptions(source, archive, { unpack });
  return { app: join(root, "app"), archive };
}
