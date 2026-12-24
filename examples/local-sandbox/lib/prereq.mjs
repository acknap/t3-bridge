// The four prerequisites of a sandbox. `host-setup.mjs check` prints a line for each: "<name>: ok", or what is missing
// and the exact command that fixes it. `start` fails with the first line that is not ok.
import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, dataDir, hostPath, quote } from "./common.mjs";
import { DEFAULT_IMAGE } from "./config.mjs";
import { NETWORK, SLICE } from "./container.mjs";
import { docker, inDockerGroup } from "./engine.mjs";

export const UNIT_DIR = "/etc/systemd/system";
export const TIMER = "t3-sandbox-reaper.timer";
export const SERVICE = "t3-sandbox-reaper.service";
export const FIREWALL = "t3-sandbox-firewall.service";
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

function checkTemplate(home) {
  try { if (readdirSync(templateDir(home)).length) return null; } catch {}
  return ["not prepared, so a sandbox would have no login", program("template.mjs")];
}

/** The prerequisites in order, as {name, ok, line}. What only Docker can tell is not asked while Docker is not usable. */
export function prerequisites(image, home) {
  const engine = checkDocker();
  const needsEngine = check => engine ? ["not known while Docker is not usable", engine[1]] : check();
  const found = [["Docker", engine], ["Host setup", needsEngine(checkSetup)], ["Image", needsEngine(() => checkImage(image))], ["Template", checkTemplate(home)]];
  return found.map(([name, problem]) => ({ name, ok: !problem, line: name + ": " + (problem ? problem[0] + ". Run: " + problem[1] : "ok") }));
}

/** Throws the line of the first prerequisite that is missing. */
export function requirePrerequisites(image, home) {
  const missing = prerequisites(image, home).find(item => !item.ok);
  if (missing) throw new Error(missing.line);
}
