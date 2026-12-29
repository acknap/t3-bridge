// What `start` puts into a new sandbox: the template, as its home folder, then every skill folder and instruction file of
// the bridge's targets that exists on this machine, without this plugin's own skill and instruction block, and the
// plugin's sandbox/t3-bridge as ~/.local/bin/t3-bridge, so a worker can run `t3-bridge call`. A target under this
// machine's home folder goes to the same path under the sandbox's home; any other goes to the same absolute path, written
// by the container's root, so the worker can read it. Of this machine only the secrets
// that `start` was asked for follow (lib/secrets.mjs).
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { PLUGIN_ID, quote } from "./common.mjs";
import { containerName, HOME, program, USER } from "./container.mjs";
import { dockerOk, dockerSpawn } from "./engine.mjs";

const BEGIN = "<!-- BEGIN t3-bridge:" + PLUGIN_ID + " -->";
const END = "\n<!-- END t3-bridge:" + PLUGIN_ID + " -->";

/**
 * `text` (LF line breaks) without its first block of this plugin, as the bridge's `disable` leaves it: the block goes with
 * its END line's line break and the empty line the bridge wrote before it, and a line break joins the text before
 * and after it when neither side has one there.
 */
function withoutFirstBlock(text) {
  const marker = text.indexOf(BEGIN + "\n");
  if (marker < 0) return text;
  const close = text.indexOf(END, marker + BEGIN.length);
  if (close < 0) return text;
  const stop = close + END.length + (text[close + END.length] === "\n" ? 1 : 0);
  const before = text.slice(0, marker >= 2 && text.slice(marker - 2, marker) === "\n\n" ? marker - 2 : marker);
  const after = text.slice(stop);
  return before + (before && after && !before.endsWith("\n") && !after.startsWith("\n") ? "\n" : "") + after;
}

/**
 * An instruction file's text without this plugin's own block; every other block and line is kept. A file whose block
 * lines end in CRLF is handled with LF line breaks and written back with CRLF.
 */
export const withoutOwnBlock = text => {
  const crlf = text.includes(BEGIN + "\r\n");
  const lf = crlf ? text.replaceAll("\r\n", "\n") : text;
  let result = lf;
  for (let next = withoutFirstBlock(result); next !== result; next = withoutFirstBlock(result)) result = next;
  if (result === lf) return text;
  return crlf ? result.replaceAll("\n", "\r\n") : result;
};

function writeFile(target, bytes, mode) {
  return "printf '%s' " + quote(bytes.toString("base64")) + " | base64 -d > " + target + (mode & 0o111 ? "\nchmod a+x " + target : "") + "\n";
}

/** Shell lines that recreate the host folder `source` under the sandbox folder `target` (a shell word); the top-level `skip` is left out. */
function copyFolder(source, target, skip, depth = 0) {
  if (depth > 16) return "";
  let script = "";
  for (const name of readdirSync(source).sort()) {
    if (depth === 0 && name === skip) continue;
    const from = join(source, name);
    let stat;
    try { stat = statSync(from); } catch { continue; }
    const to = target + "/" + quote(name);
    if (stat.isDirectory()) script += "mkdir -p " + to + "\n" + copyFolder(from, to, skip, depth + 1);
    else if (stat.isFile()) script += writeFile(to, readFileSync(from), stat.mode);
  }
  return script;
}

/** Whether `path` is a folder (kind "folder") or a file (kind "file") on this machine. */
function present(path, kind) {
  try {
    const stat = statSync(path);
    return kind === "folder" ? stat.isDirectory() : stat.isFile();
  } catch {
    return false;
  }
}

/** The bridge's target paths of one kind: absolute paths, each once. */
function paths(targets, key) {
  const value = targets?.[key] ?? [];
  if (!Array.isArray(value) || !value.every(path => typeof path === "string" && isAbsolute(path) && !/[\0\n]/.test(path))) {
    throw new Error("The request's targets." + key + " must be a list of absolute paths");
  }
  return [...new Set(value)];
}

/**
 * The copies for the sandbox, for every target that exists here: `own` go below the sandbox's home, as [kind, source,
 * path below the home]; `outside` go to the same absolute path, as [kind, source, path].
 */
export function copies(targets, home = homedir()) {
  const own = [], outside = [];
  for (const [kind, key] of [["folder", "skillFolders"], ["file", "instructionFiles"]]) {
    for (const source of paths(targets, key).filter(path => present(path, kind))) {
      const below = relative(home, source);
      if (below === "" || below === ".." || below.startsWith("../") || isAbsolute(below)) outside.push([kind, source, source]);
      else own.push([kind, source, below]);
    }
  }
  return { own, outside };
}

/** The shell script that writes `found` to the folders and files its arguments name, in order. */
function copyScript(found) {
  let script = "set -eu\n";
  for (const [kind, source] of found) {
    if (kind === "folder") script += 'mkdir -p "$1"\n' + copyFolder(source, '"$1"', PLUGIN_ID);
    else script += 'mkdir -p "$(dirname "$1")"\n' + writeFile('"$1"', Buffer.from(withoutOwnBlock(readFileSync(source, "utf8"))), 0o600);
    script += "shift\n";
  }
  return script;
}

function installBridge() {
  return 'mkdir -p "$HOME/.local/bin"\nprintf \'%s\' ' + quote(Buffer.from(program("t3-bridge")).toString("base64")) + ' | base64 -d > "$HOME/.local/bin/.t3-bridge.new"\n' +
    'chmod 755 "$HOME/.local/bin/.t3-bridge.new"\nmv -f "$HOME/.local/bin/.t3-bridge.new" "$HOME/.local/bin/t3-bridge"\n';
}

export function copySetup(record, targets) {
  const { own, outside } = copies(targets);
  const run = (user, umask, script, destinations) => dockerOk("Copying the skills and instructions",
    ["exec", "-i", "-u", user, containerName(record.sandbox), "sh", "-c", "umask " + umask + "; exec sh -s -- \"$@\"", "sh -s", ...destinations], { input: script, timeout: 300_000 });
  run(USER, "077", copyScript(own) + installBridge(), own.map(([, , below]) => HOME + "/" + below));
  if (outside.length) run("0", "022", copyScript(outside), outside.map(([, , path]) => path));
}

/** Runs `from` and `to` with the first one's output as the second one's input; throws for `what` unless both succeed. */
export async function pipe(what, from, to) {
  const errors = [];
  const ended = child => new Promise(resolve => {
    child.stderr.on("data", data => errors.push(data));
    child.on("error", error => resolve(error.message));
    child.on("close", (code, signal) => resolve(code === 0 ? null : "exit status " + (code ?? signal)));
  });
  const results = [ended(from), ended(to)];
  to.stdin.on("error", () => from.stdout.destroy());
  from.stdout.pipe(to.stdin);
  const failure = (await Promise.all(results)).find(Boolean);
  if (failure) throw new Error(what + " failed: " + (Buffer.concat(errors).toString("utf8").trim().split("\n").slice(-3).join(" / ").slice(0, 400) || failure));
}

/** Copies the folder `template` of this machine into the home folder of `container`, as the sandbox's user. */
export function copyTemplate(container, template) {
  return pipe("Copying the template",
    spawn("tar", ["-C", template, "-cf", "-", "."], { stdio: ["ignore", "pipe", "pipe"] }),
    dockerSpawn(["exec", "-i", "-u", USER, container, "tar", "-C", HOME, "-xpf", "-"], { stdio: ["pipe", "ignore", "pipe"] }));
}
