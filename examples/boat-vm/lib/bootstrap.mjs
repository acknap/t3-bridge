// What `start` sets up on a new VM: the provider CLI's login is checked, and the host's skill folder and instruction
// file for the driver are copied to the same paths on the VM, without boat-vm's own skill and instruction block.
// The folder T3 writes request_secret delivery files to is created at the same path on the VM.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { remote } from "./boat.mjs";
import { PLUGIN_ID } from "./common.mjs";

export const quote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";

/** A path of providers.json on this machine. */
export const hostPath = path => path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
/** The same path as a shell word on the VM: `~/` is the VM user's home. */
export const vmPath = path => path.startsWith("~/") ? '"$HOME"/' + quote(path.slice(2)) : quote(path);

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

const exists = path => { try { lstatSync(path); return true; } catch { return false; } };

/** The setup script for the VM: the secrets folder (named by $secrets, set by the command), the skills and the instruction file. */
export function setupScript(record, provider) {
  let script = "set -eu\numask 077\n";
  script += makeFolder('"$secrets"') + '\nchmod 700 "$secrets"\n';
  const skills = hostPath(provider.skillFolder);
  if (exists(skills)) {
    script += "dest=" + vmPath(provider.skillFolder) + "\n" + makeFolder('"$dest"') + "\n" + copyFolder(skills, '"$dest"', PLUGIN_ID);
  }
  const instructions = hostPath(provider.instructionFile);
  if (exists(instructions)) {
    script += "file=" + vmPath(provider.instructionFile) + "\n" + makeFolder('"$(dirname "$file")"') + "\n";
    script += writeFile('"$file"', Buffer.from(withoutOwnBlock(readFileSync(instructions, "utf8"))), 0o600);
  }
  return script;
}

export function checkLogin(record, provider) {
  try {
    remote(record.vm, ': boat-vm-login-check; export PATH="$HOME/.local/bin:$PATH"; ' + provider.loginCheck, { what: "The login check", timeout: 120_000 });
  } catch (error) {
    throw new Error("The " + provider.cli + " CLI on " + record.vm + " is not logged in: its loginCheck from providers.json failed (" + error.message + "). Check that the Boat environment " + record.environment + " supplies its login");
  }
}

export function copySetup(record, provider) {
  // Absolute paths of this machine travel in the command, the file contents on standard input.
  remote(record.vm, ": boat-vm-setup; secrets=" + quote(record.secretsDir) + "; export secrets; sh -s", { input: setupScript(record, provider), what: "Copying the skills and instructions", timeout: 300_000 });
}
