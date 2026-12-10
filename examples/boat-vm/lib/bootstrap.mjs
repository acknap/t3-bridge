// What `start` sets up on a new VM: every skill folder and instruction file of the bridge's targets that exists on
// this machine is copied to the VM, without boat-vm's own skill and instruction block. A target under this machine's
// home folder goes to the same path under the VM user's home; any other target goes to the same absolute path.
// The folder T3 writes request_secret delivery files to is created at the same path on the VM. The plugin's
// vm/t3-bridge is installed as ~/.local/bin/t3-bridge (mode 0755, replacing what is there), so a worker can run
// `t3-bridge call` on the VM.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { remote } from "./boat.mjs";
import { PLUGIN_ID } from "./common.mjs";

export const quote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";

/** Where the target `path` of this machine goes on the VM, as a shell word: `"$HOME"/...` under the home folder. */
export function vmPath(path, home = homedir()) {
  const inside = relative(home, path);
  if (inside === "") return '"$HOME"';
  if (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside)) return '"$HOME"/' + quote(inside);
  return quote(path);
}

/** A shell command that creates `folder` (a shell word), with mode 0700, falling back to `sudo -n install -d`. */
export function makeFolder(folder) {
  return "mkdir -p " + folder + " 2>/dev/null || sudo -n install -d -m 700 -o \"$(id -u)\" -g \"$(id -g)\" " + folder;
}

const BLOCK = new RegExp("(?:\\n\\n)?<!-- BEGIN t3-bridge:" + PLUGIN_ID + " -->\\n[\\s\\S]*?<!-- END t3-bridge:" + PLUGIN_ID + " -->\\n?", "g");

/** An instruction file's text without boat-vm's own block; every other block and line is kept. */
export const withoutOwnBlock = text => text.replace(BLOCK, "");

function writeFile(target, bytes, mode) {
  return "printf '%s' " + quote(bytes.toString("base64")) + " | base64 -d > " + target + "\nchmod " + (mode & 0o111 ? "700" : "600") + " " + target + "\n";
}

/** Shell lines that recreate the host folder `source` under the VM folder `target` (a shell word); the top-level `skip` is left out. */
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
 * The copies for the VM: [{kind, source, destination}] for every target that exists here; `destination` is a shell
 * word. Absolute paths of this machine travel in the command, as the variables the setup script names.
 */
export function copies(targets) {
  const found = [];
  for (const [kind, key] of [["folder", "skillFolders"], ["file", "instructionFiles"]]) {
    for (const source of paths(targets, key)) if (present(source, kind)) found.push({ kind, source, destination: vmPath(source) });
  }
  return found;
}

const VM_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), "..", "vm", "t3-bridge");

/** Shell lines that install the VM's t3-bridge script as ~/.local/bin/t3-bridge, mode 0755, replacing any file there. */
function installBridge() {
  const bin = '"$HOME/.local/bin"';
  return makeFolder(bin) + "\n" +
    "printf '%s' " + quote(readFileSync(VM_BRIDGE).toString("base64")) + " | base64 -d > " + bin + "/.t3-bridge.new\n" +
    "chmod 755 " + bin + "/.t3-bridge.new\nmv -f " + bin + "/.t3-bridge.new " + bin + "/t3-bridge\n";
}

/** The setup script for the VM: the secrets folder ($secrets), the t3-bridge script, then each copy to its destination ($target<n>). */
export function setupScript(found) {
  let script = "set -eu\numask 077\n";
  script += makeFolder('"$secrets"') + '\nchmod 700 "$secrets"\n';
  script += installBridge();
  for (const [index, { kind, source }] of found.entries()) {
    const target = '"$target' + index + '"';
    if (kind === "folder") script += makeFolder(target) + "\n" + copyFolder(source, target, PLUGIN_ID);
    else script += makeFolder('"$(dirname ' + target + ')"') + "\n" + writeFile(target, Buffer.from(withoutOwnBlock(readFileSync(source, "utf8"))), 0o600);
  }
  return script;
}

export function copySetup(record, targets) {
  const found = copies(targets);
  const variables = found.map(({ destination }, index) => "target" + index + "=" + destination + "; ").join("");
  const names = found.map((_, index) => " target" + index).join("");
  // Absolute paths of this machine travel in the command, the file contents on standard input.
  remote(record.vm, ": boat-vm-setup; secrets=" + quote(record.secretsDir) + "; " + variables + "export secrets" + names + "; sh -s", { input: setupScript(found), what: "Copying the skills and instructions", timeout: 300_000 });
}
