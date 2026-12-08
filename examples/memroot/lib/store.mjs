// Files under $T3_BRIDGE_HOME/data/memroot: client.json (the registered OAuth client),
// tokens.json (access and refresh tokens), bindings.json (the project of each repository) and
// settings.json (the global default project).
// The folder is private to the user (0700) and every file is written 0600.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function openStore(bridgeHome) {
  if (!bridgeHome) throw new Error("T3_BRIDGE_HOME is not set; run memroot commands through t3-bridge call");
  const dir = join(bridgeHome, "data", "memroot");
  const file = name => join(dir, name + ".json");
  return {
    dir,
    read(name) {
      try { return JSON.parse(readFileSync(file(name), "utf8")); }
      catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw new Error(file(name) + ": " + error.message);
      }
    },
    write(name, value) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const temporary = file(name) + "." + process.pid + ".tmp";
      writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, file(name));
    },
    remove(name) {
      rmSync(file(name), { force: true });
    },
  };
}
