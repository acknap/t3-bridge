// The four prerequisites of a sandbox. `host-setup.mjs check` prints a line for each: "<name>: ok", or what is missing
// and the exact command that fixes it. `start` fails with the first line that is not ok, except that it builds a missing
// default image itself and asks for the command of its own driver in the template. The usage source has a line of its own
// that `start` never looks at: a sandbox does not need it.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, dataDir, hostPath, isObject, quote } from "./common.mjs";
import { DEFAULT_IMAGE } from "./config.mjs";
import { NETWORK, SLICE } from "./container.mjs";
import { docker, inDockerGroup } from "./engine.mjs";
import { hasUsageSource } from "./settings.mjs";

export const UNIT_DIR = "/etc/systemd/system";
export const TIMER = "t3-sandbox-reaper.timer";
export const SERVICE = "t3-sandbox-reaper.service";
export const FIREWALL = "t3-sandbox-firewall.service";
export const USAGE = "t3-sandbox-usage.service";
export const FIREWALL_SCRIPT = "/usr/local/lib/t3-sandbox/firewall.sh";
export const SETUP_FILES = [...[TIMER, SERVICE, SLICE, FIREWALL].map(name => join(UNIT_DIR, name)), FIREWALL_SCRIPT];

export const templateDir = (home = bridgeHome()) => join(dataDir(home), "template");

const word = path => /^[\w./-]+$/.test(path) ? path : quote(path);
const program = name => word(join(dirname(dirname(fileURLToPath(import.meta.url))), "bin", name));
const INSTALL = () => program("host-setup.mjs") + " install";

function checkDocker() {
  const { status, missing, stderr } = docker(["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 });
  if (status === 0) return null;
  const join_ = "sudo usermod -aG docker " + userInfo().username;
  if (missing) return ["it is not installed", "curl -fsSL https://get.docker.com | sudo sh && " + join_];
  if (/permission denied/i.test(stderr) && !inDockerGroup()) return ["this user may not use it", join_];
  return ["its daemon does not answer", "sudo systemctl enable --now docker"];
}

function checkSetup() {
  const absent = SETUP_FILES.filter(path => !existsSync(hostPath(path)));
  if (absent.length) return ["not installed (" + absent[0] + " is missing)", INSTALL()];
  for (const [verb, state] of [["is-enabled", "enabled"], ["is-active", "active"]]) {
    const answers = (spawnSync("systemctl", [verb, TIMER, FIREWALL], { encoding: "utf8", timeout: 20_000 }).stdout ?? "").trim().split("\n");
    if (answers[0] !== state) return [TIMER + " is not " + state, INSTALL()];
    if (answers[1] !== state) return [FIREWALL + " is not " + state, INSTALL()];
  }
  if (docker(["network", "inspect", NETWORK], { timeout: 30_000 }).status !== 0) return ["the Docker network " + NETWORK + " is missing", INSTALL()];
  return null;
}

const checkImage = image => docker(["image", "inspect", "--format", "{{.Id}}", image], { timeout: 30_000 }).status === 0 ? null
  : [image + " is missing", image === DEFAULT_IMAGE ? INSTALL() : "docker pull " + image];

/** The folders of the template that are on the PATH of a sandbox. */
const COMMAND_FOLDERS = [".local/bin", ".npm-global/bin"];

/** Whether the template holds `command`; a link counts, since its target may be a path of the sandbox. */
export const holdsCommand = (command, home) => COMMAND_FOLDERS.some(folder => {
  try { return Boolean(lstatSync(join(templateDir(home), folder, command))); }
  catch { return false; }
});

function checkTemplate(commands) {
  const absent = ["it holds no provider's command and login", program("setup.mjs")];
  if (!COMMAND_FOLDERS.some(folder => { try { return readdirSync(join(templateDir(), folder)).length; } catch { return false; } })) return absent;
  let names;
  try { names = commands(); }
  catch (error) { return ["not known, because t3-bridge did not name the providers' commands (" + error.message + ")", "t3-bridge call local-sandbox.logins"]; }
  return names.some(name => holdsCommand(name)) ? null : absent;
}

const item = (name, problem) => ({ name, ok: !problem, line: name + ": " + (problem ? problem[0] + ". Run: " + problem[1] : "ok") });

/** The prerequisites of the machine in order, as {name, ok, line}. What only Docker can tell is not asked while Docker is not usable. */
export function hostPrerequisites(image) {
  const engine = checkDocker();
  const needsEngine = check => engine ? ["not known while Docker is not usable", engine[1]] : check();
  return [item("Docker", engine), item("Host setup", needsEngine(checkSetup)), item("Image", needsEngine(() => checkImage(image)))];
}

/** All four prerequisites; `commands` returns the commands of T3's drivers, and is called only when the template holds any. */
export function prerequisites(image, commands) {
  return [...hostPrerequisites(image), item("Template", checkTemplate(commands))];
}

function checkUsage(port) {
  if (!existsSync(hostPath(join(UNIT_DIR, USAGE)))) return USAGE + " is not installed";
  for (const [verb, state] of [["is-enabled", "enabled"], ["is-active", "active"]]) {
    const answer = (spawnSync("systemctl", [verb, USAGE], { encoding: "utf8", timeout: 20_000 }).stdout ?? "").trim();
    if (answer !== state) return USAGE + " is not " + state + (state === "active" ? " (journalctl -u " + USAGE + " says why)" : "");
  }
  try { return hasUsageSource(port) ? null : "T3's settings do not name it on port " + port; }
  catch (error) { return error.message; }
}

/** The state of the usage source on `port`, as {name, ok, line}. No sandbox needs it, so it is not a prerequisite. */
export function usageSource(port) {
  const problem = checkUsage(port);
  return item("Usage source", problem && [problem, INSTALL()]);
}

/** The commands of the drivers in the bridge's targets. */
export const driverCommands = targets => Object.values(isObject(targets?.providerCommands) ? targets.providerCommands : {});

/** Throws the line of the first prerequisite of the machine that is missing. A missing default image is no error: then it returns true, and the caller builds it. */
export function requireHost(image) {
  const missing = hostPrerequisites(image).find(item => !item.ok);
  if (missing?.name === "Image" && image === DEFAULT_IMAGE) return true;
  if (missing) throw new Error(missing.line);
  return false;
}

/** Throws unless the template holds `command`, which `start` would run for `driver`. */
export function requireCommand(command, driver, targets) {
  if (holdsCommand(command)) return;
  const known = targets?.providerCommands?.[driver] === command && isObject(targets.providerSetup?.[driver]);
  throw new Error("Template: it holds no " + command + " command for T3 driver " + driver + (known
    ? ". Run: t3-bridge call local-sandbox.setup '{\"driver\": \"" + driver + "\", \"login\": \"<id>\", \"secretFile\": \"<path>\"}' (t3-bridge call local-sandbox.logins lists the logins), or in a terminal: " + program("setup.mjs")
    : ", and local-sandbox.setup has no data to install it. Run: " + program("template.mjs") + " and install and log in to it there"));
}
