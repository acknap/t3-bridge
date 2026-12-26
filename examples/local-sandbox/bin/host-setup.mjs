#!/usr/bin/env node
// host-setup.mjs install | check | uninstall [--password-file <file>]
//
// Prepares this machine for the sandboxes. Run it as the user that runs T3, without sudo: it calls sudo itself for the
// steps that need root. Without a terminal, sudo can read its password from the file of --password-file. Docker is not
// installed or removed here.
//   install    writes the units below, applies the firewall, creates the Docker network, enters the usage source in T3's
//              settings and builds the default image
//   check      prints one line for each prerequisite and one for the usage source: ok, or the command that fixes it
//              (lib/prereq.mjs)
//   uninstall  removes what install made
//
// The units, in /etc/systemd/system: t3-sandbox-reaper.timer and .service (bin/sandbox-reaper.mjs, every 60 s, as this
// user), t3-sandbox-usage.service (bin/sandbox-usage.mjs, always, as this user), t3-sandbox.slice (all sandboxes
// together), t3-sandbox-firewall.service (host/firewall.sh, as root, from a copy that root owns). What root runs is never
// a file this user can write.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, hostPath } from "../lib/common.mjs";
import { bridgeTargets } from "../lib/bridge.mjs";
import { DEFAULT_IMAGE, readConfig } from "../lib/config.mjs";
import { LABEL, NETWORK, SLICE } from "../lib/container.mjs";
import { docker, dockerOk } from "../lib/engine.mjs";
import { buildImage } from "../lib/image.mjs";
import { driverCommands, FIREWALL, FIREWALL_SCRIPT, hostPrerequisites, prerequisites, SERVICE, TIMER, UNIT_DIR, USAGE, usageSource } from "../lib/prereq.mjs";
import { removeUsageSource, setUsageSource } from "../lib/settings.mjs";
import { meminfo } from "../lib/status.mjs";

const plugin = dirname(dirname(fileURLToPath(import.meta.url)));
const BRIDGE = "br-t3sandbox";
/** systemd puts t3-sandbox.slice below t3.slice: only with the same weights there do they count against the rest of the machine. */
const PARENT = join(UNIT_DIR, "t3.slice.d", "t3-sandbox.conf");
const GIB = 2 ** 30;

/** Runs a command as root and shows its output here; throws for the step `what` when it fails. */
function root(what, ...args) {
  // Each sudo reads the password again, from the start of the file.
  const input = passwordFile === undefined ? "inherit" : openSync(passwordFile, "r");
  try {
    const result = spawnSync("sudo", [...(passwordFile === undefined ? [] : ["-S", "-p", ""]), ...args], { stdio: [input, "inherit", "inherit"] });
    if (result.status !== 0) throw new Error(what + " failed: " + (result.error?.message ?? "sudo ended with exit status " + result.status));
  } finally {
    if (input !== "inherit") closeSync(input);
  }
}

const escaped = text => text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
const word = path => '"' + escaped(path).replaceAll("$", "$$$$") + '"';

/** The slice's limits: the formula T3 uses for its own agents, in whole memory pages. */
function limits() {
  const total = meminfo().MemTotal;
  const pages = bytes => Math.floor(bytes / 4096) * 4096;
  return { high: pages(Math.max(total - 6 * GIB, total / 2)), max: pages(Math.max(total - 4 * GIB, total * 3 / 4)) };
}

/** The files install writes: [path, text, mode]. */
function files() {
  const reaper = join(plugin, "bin", "sandbox-reaper.mjs"), usage = join(plugin, "bin", "sandbox-usage.mjs");
  const { high, max } = limits();
  const environment = { PATH: process.env.PATH, HOME: process.env.HOME, T3_BRIDGE_HOME: bridgeHome(), ...(process.env.T3CODE_HOME ? { T3CODE_HOME: process.env.T3CODE_HOME } : {}) };
  const unit = (...lines) => lines.join("\n") + "\n";
  /** The lines of a service that run `program` as this user, with this environment. */
  const run = program => ["User=" + userInfo().username, ...Object.entries(environment).map(([name, value]) => 'Environment="' + escaped(name + "=" + value) + '"'),
    "ExecStart=" + word(process.execPath) + " " + word(program)];
  return [
    [FIREWALL_SCRIPT, readFileSync(join(plugin, "host", "firewall.sh"), "utf8"), "0755"],
    [join(UNIT_DIR, FIREWALL), unit("[Unit]", "Description=Firewall of the T3 sandboxes", "After=docker.service", "PartOf=docker.service", "",
      "[Service]", "Type=oneshot", "RemainAfterExit=yes", "ExecStart=" + FIREWALL_SCRIPT + " apply", "", "[Install]", "WantedBy=docker.service multi-user.target"), "0644"],
    [join(UNIT_DIR, SLICE), unit("[Unit]", "Description=All T3 sandboxes together", "", "[Slice]", "CPUWeight=10", "IOWeight=10", "MemoryHigh=" + high, "MemoryMax=" + max), "0644"],
    [PARENT, unit("[Slice]", "CPUWeight=10", "IOWeight=10"), "0644"],
    [join(UNIT_DIR, SERVICE), unit("[Unit]", "Description=Release T3 sandboxes whose lease has ended", "After=docker.service", "ConditionPathExists=" + escaped(reaper), "",
      "[Service]", "Type=oneshot", ...run(reaper), "TimeoutStartSec=600"), "0644"],
    [join(UNIT_DIR, TIMER), unit("[Unit]", "Description=Release T3 sandboxes whose lease has ended, every minute", "",
      "[Timer]", "OnCalendar=*-*-* *:*:00", "AccuracySec=1s", "", "[Install]", "WantedBy=timers.target"), "0644"],
    // With this pause between two starts, systemd never gives up on it, so it comes back once a taken port is free again.
    [join(UNIT_DIR, USAGE), unit("[Unit]", "Description=Usage source of the T3 sandboxes", "ConditionPathExists=" + escaped(usage), "",
      "[Service]", ...run(usage), "Restart=on-failure", "RestartSec=10", "", "[Install]", "WantedBy=multi-user.target"), "0644"],
  ];
}

async function install() {
  const { usagePort } = readConfig();
  const [engine] = hostPrerequisites(DEFAULT_IMAGE);
  if (!engine.ok) throw new Error(engine.line);
  const staging = mkdtempSync(join(tmpdir(), "t3-sandbox-setup-"));
  try {
    for (const [path, text, mode] of files()) {
      writeFileSync(join(staging, "file"), text);
      root("Writing " + path, "install", "-D", "-m", mode, join(staging, "file"), hostPath(path));
      console.log("Wrote " + path);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  root("Loading the units", "systemctl", "daemon-reload");
  root("Enabling the firewall", "systemctl", "enable", FIREWALL);
  root("Applying the firewall", "systemctl", "restart", FIREWALL);
  if (docker(["network", "inspect", NETWORK]).status !== 0) {
    dockerOk("Creating the Docker network", ["network", "create", "--driver", "bridge", "--ipv6=false",
      "--opt", "com.docker.network.bridge.name=" + BRIDGE, "--opt", "com.docker.network.bridge.enable_icc=false", NETWORK]);
  }
  root("Enabling the reaper", "systemctl", "enable", "--now", TIMER);
  root("Enabling the usage source", "systemctl", "enable", USAGE);
  root("Starting the usage source", "systemctl", "restart", USAGE);
  setUsageSource(usagePort);
  console.log("Building the image " + DEFAULT_IMAGE + "; this takes a few minutes");
  await buildImage("inherit");
  check();
  return 0;
}

/** Prints the lines of the prerequisites and of the usage source; 0 when all are ok, else 1. */
function check() {
  const { image, usagePort } = readConfig();
  const found = [...prerequisites(image, () => driverCommands(bridgeTargets())), usageSource(usagePort)];
  for (const { line } of found) console.log(line);
  return found.every(item => item.ok) ? 0 : 1;
}

function uninstall() {
  const left = docker(["ps", "-a", "--filter", "label=" + LABEL, "--format", '{{.Label "' + LABEL + '"}}']);
  const sandboxes = left.stdout.split("\n").filter(Boolean);
  if (left.status === 0 && sandboxes.length) {
    throw new Error("These sandboxes still exist: " + sandboxes.join(", ") + ". Stop each one first: t3-bridge call local-sandbox.stop '{\"sandbox\": \"<id>\"}'");
  }
  const present = path => existsSync(hostPath(path));
  const units = [TIMER, FIREWALL, USAGE].filter(name => present(join(UNIT_DIR, name)));
  if (units.length) root("Disabling the units", "systemctl", "disable", "--now", ...units);
  if (present(FIREWALL_SCRIPT)) root("Removing the firewall rules", hostPath(FIREWALL_SCRIPT), "remove");
  if (present(join(UNIT_DIR, SLICE))) root("Stopping the slice", "systemctl", "stop", SLICE);
  const paths = [...[TIMER, SERVICE, FIREWALL, SLICE, USAGE].map(name => join(UNIT_DIR, name)), PARENT, dirname(FIREWALL_SCRIPT)].filter(present);
  if (paths.length) {
    root("Removing the files", "rm", "-rf", ...paths.map(hostPath));
    if (present(dirname(PARENT))) root("Removing " + dirname(PARENT), "rmdir", "--ignore-fail-on-non-empty", hostPath(dirname(PARENT)));
    root("Loading the units", "systemctl", "daemon-reload");
  }
  removeUsageSource();
  if (left.status === 0) {
    if (docker(["network", "inspect", NETWORK]).status === 0) dockerOk("Removing the Docker network", ["network", "rm", NETWORK]);
    if (docker(["image", "inspect", DEFAULT_IMAGE]).status === 0) dockerOk("Removing the image", ["image", "rm", DEFAULT_IMAGE]);
  } else {
    console.error("Warning: Docker gave no answer, so its network " + NETWORK + " and the image " + DEFAULT_IMAGE + " are left as they are");
  }
  console.log("Removed. Docker, the template and the plugin's data are left as they are.");
  return 0;
}

const actions = { install, check, uninstall };
const [action, option, passwordFile, ...rest] = process.argv.slice(2);
try {
  const usable = option === undefined || (option === "--password-file" && passwordFile !== undefined && action !== "check" && !rest.length);
  if (!Object.hasOwn(actions, action) || !usable) {
    console.error("Usage: host-setup.mjs install | check | uninstall\ninstall and uninstall take --password-file <file>, which holds the password for sudo");
    process.exitCode = 2;
  } else if (process.getuid() === 0) {
    throw new Error("Run this as the user that runs T3, without sudo; it calls sudo itself");
  } else process.exitCode = await actions[action]();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
