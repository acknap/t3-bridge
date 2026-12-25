// Stores a login in the template container. Its input is JSON: {"env": {NAME: value}, "remove": [NAME], "files": {path:
// content}}. The variables become lines of ~/.config/t3-sandbox/env, which sandbox/run.sh reads: a line of the same name
// is replaced, those of `remove` go, the others stay. A file's content is a string, or an object whose keys are set in
// that JSON file.
const { chmodSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
process.umask(0o077);
const { env, remove, files } = JSON.parse(readFileSync(0, "utf8"));
const home = process.env.HOME;
const read = path => { try { return readFileSync(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; } };
const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); chmodSync(path, 0o600); };
const names = [...Object.keys(env), ...remove];
const path = join(home, ".config/t3-sandbox/env");
const kept = read(path).split("\n").filter(line => line !== "" && !names.includes(line.split("=")[0]));
const lines = [...kept, ...Object.entries(env).map(([name, value]) => name + "=" + value)];
if (names.length) write(path, lines.map(line => line + "\n").join(""));
for (const [name, content] of Object.entries(files)) {
  const target = join(home, name.slice(2));
  write(target, typeof content === "string" ? content : JSON.stringify({ ...JSON.parse(read(target) || "{}"), ...content }, null, 2) + "\n");
}
