// Puts one secret, which comes on standard input, into the sandbox: `env <NAME>` adds a line to the file of variables
// ~/.config/t3-sandbox/env, which sandbox/run.sh reads, where a later line wins; `path <path>` writes the file <path>
// below the home folder. The file has mode 0600, a folder made for it 0700. A message here never holds the value.
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
process.umask(0o077);
const [, way, target] = process.argv;
try {
  let content = readFileSync(0);
  const path = join(process.env.HOME, way === "env" ? ".config/t3-sandbox/env" : target);
  if (way === "env") {
    let lines = Buffer.alloc(0);
    try { lines = readFileSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const end = lines.length && lines.at(-1) !== 10 ? "\n" : "";
    content = Buffer.concat([lines, Buffer.from(end + target + "="), content, Buffer.from("\n")]);
  }
  mkdirSync(dirname(path), { recursive: true });
  // A new file, so that neither the mode nor a link of the template's file stays.
  writeFileSync(path + ".t3-new", content, { mode: 0o600, flag: "wx" });
  renameSync(path + ".t3-new", path);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
