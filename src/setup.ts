/**
 * `t3-bridge setup`: makes the agents of a T3 background service find the t3-bridge command.
 *
 * Linux: the systemd user unit t3code.service gets the command's folder first on its PATH through an environment file
 * and a drop-in, computed as the commands in docs/background-service.md compute it. macOS: T3 0.1.14 writes the launch
 * agent's PATH itself, so the folder goes on the PATH of the login shell, which T3 reads when the service starts.
 * Either change reaches agents when the service restarts, which interrupts running chats: setup asks first, and never
 * restarts from inside a T3 chat, where the restart would stop the agent that runs it.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { userInfo } from "node:os";
import { inspect } from "./files.js";
import { serviceCheck } from "./service.js";

export interface SetupOptions {
  platform: NodeJS.Platform;
  /** The folder of the t3-bridge command. */
  directory: string;
  /** The environment setup runs in; its PATH finds systemctl, launchctl and the other tools. */
  env: NodeJS.ProcessEnv;
  /** "ask" asks before restarting the service, "yes" restarts without asking, "no" never restarts. */
  restart: "ask" | "yes" | "no";
  ask: (question: string) => boolean;
  log: (line: string) => void;
}

const unit = "t3code.service";
const label = "com.t3tools.t3code.service";

function run(options: SetupOptions, command: string, args: string[]) {
  const result = spawnSync(command, args, { env: options.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function must(options: SetupOptions, command: string, args: string[]) {
  const result = run(options, command, args);
  if (!result.ok) throw new Error([command, ...args].join(" ") + " failed: " + result.stderr.trim());
}

/** Whether `ancestor` is this process or one of its parents. */
function descendsFrom(options: SetupOptions, ancestor: number) {
  let pid = process.pid;
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    if (pid === ancestor) return true;
    const parent = Number(run(options, "ps", ["-o", "ppid=", "-p", String(pid)]).stdout.trim());
    if (!Number.isInteger(parent) || parent === pid) return false;
    pid = parent;
  }
  return false;
}

/** T3 gives the agents of a chat T3CODE_THREAD_ID; a T3 server that is a parent of this process is just as telling. */
function insideT3(options: SetupOptions, servicePid: number) {
  return Boolean(options.env.T3CODE_THREAD_ID?.trim()) || (servicePid > 0 && descendsFrom(options, servicePid));
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** The PATH of the systemd user unit, read as the commands in docs/background-service.md read it. */
function systemdPath(options: SetupOptions, pid: number) {
  const show = (property: string) => run(options, "systemctl", ["--user", "show", "--property", property, "--value", unit]).stdout.replace(/\n$/, "");
  if (pid > 0) {
    try {
      const environ = readFileSync("/proc/" + pid + "/environ", "utf8").split("\0");
      return environ.find(entry => entry.startsWith("PATH="))?.slice(5) ?? "";
    } catch { /* fall back to the unit's settings, as for a service that is not running */ }
  }
  // systemd quotes each assignment as the shell does; the shell reads it, and the last PATH= wins.
  const assigned = run(options, "/bin/sh", ["-c",
    'p=; eval "set -- $1"; for a in "$@"; do case "$a" in PATH=*) p="${a#PATH=}" ;; esac; done; printf "%s" "$p"',
    "t3-bridge-setup", show("Environment")]).stdout;
  if (assigned) return assigned;
  const manager = run(options, "systemctl", ["--user", "show-environment"]).stdout.split("\n");
  return manager.find(line => line.startsWith("PATH="))?.slice(5) ?? "";
}

/** Says whether agents find the command now: the check line that `install` prints. */
function finalCheck(options: SetupOptions) {
  const check = serviceCheck(options.directory, options.platform);
  if (!check) return;
  const result = run(options, "/bin/sh", ["-c", check]);
  for (const line of (result.stdout + result.stderr).trim().split("\n")) if (line) options.log(line);
}

/** Restarts the service, or says how and where to, and then reports what agents find. */
function restartService(options: SetupOptions, name: string, restart: string[], inside: boolean) {
  const later = (reason: string) => {
    options.log(reason + " Agents find t3-bridge once " + name + " restarts. Restart it from a terminal outside T3 when no chat is working:");
    options.log("  " + restart.join(" "));
    options.log("Then check that agents find t3-bridge:");
    options.log("  " + serviceCheck(options.directory, options.platform));
  };
  if (inside) {
    later("setup runs inside a T3 chat, so it does not restart " + name + ": the restart would stop every running chat, this one included.");
    return;
  }
  if (options.restart === "no") return later("Not restarting " + name + " (--no-restart).");
  if (options.restart === "ask" && !options.ask("Restart " + name + " now? This interrupts running chats. [y/N] ")) {
    return later("Not restarted.");
  }
  options.log("Restarting " + name + ".");
  must(options, restart[0], restart.slice(1));
  finalCheck(options);
}

function setupSystemd(options: SetupOptions) {
  const home = options.env.HOME ?? userInfo().homedir;
  const show = (property: string) => run(options, "systemctl", ["--user", "show", "--property", property, "--value", unit]);
  if (show("LoadState").stdout.trim() !== "loaded") {
    options.log("No T3 background service found: the systemd user unit " + unit + " is not loaded. Nothing was changed.");
    options.log("If T3 runs in a terminal (t3 serve), its agents find t3-bridge when the PATH of that terminal has " + options.directory + ".");
    return;
  }
  const mainPid = () => Number(show("MainPID").stdout.trim()) || 0;
  let pid = mainPid();
  const inside = insideT3(options, pid);
  if (pid === 0 && !inside) {
    options.log(unit + " is not running; starting it to read its PATH.");
    run(options, "systemctl", ["--user", "start", unit]);
    pid = mainPid();
  }
  const current = systemdPath(options, pid);
  const entries = current === "" ? [] : current.split(":");
  if (pid > 0 && entries.includes(options.directory)) {
    options.log(unit + " already has " + options.directory + " on its PATH. Nothing to change.");
    finalCheck(options);
    return;
  }
  const path = [options.directory, ...entries.filter(entry => entry !== options.directory)].join(":");
  const dropins = join(home, ".config", "systemd", "user", unit + ".d");
  const envFile = join(dropins, "t3-bridge-path.env");
  const dropin = join(dropins, "zzzz-t3-bridge-path.conf");
  const older = join(dropins, "t3-bridge-path.conf");
  const removeOlder = inspect(older) !== undefined;
  options.log("setup changes " + unit + " so that its agents find t3-bridge:");
  options.log("  writes " + envFile + " with PATH=" + path);
  options.log("  writes " + dropin + ", which loads that file after every other PATH setting of the unit");
  if (removeOlder) options.log("  removes " + older + ", written by earlier versions");
  options.log("  reloads the systemd user units (systemctl --user daemon-reload)");
  mkdirSync(dropins, { recursive: true });
  writeFileSync(envFile, 'PATH="' + path.replace(/[\\"$`]/g, "\\$&") + '"\n');
  writeFileSync(dropin, "[Service]\nEnvironmentFile=" + envFile.replaceAll("%", "%%") + "\n");
  if (removeOlder) unlinkSync(older);
  must(options, "systemctl", ["--user", "daemon-reload"]);
  restartService(options, unit, ["systemctl", "--user", "restart", unit], inside);
}

/** The login shell T3 reads its PATH from: the account's shell, else $SHELL, else zsh, the macOS default. */
function loginShell(options: SetupOptions) {
  const user = options.env.USER ?? userInfo().username;
  const record = run(options, "dscl", [".", "-read", "/Users/" + user, "UserShell"]).stdout.match(/^UserShell:\s*(\S+)/m);
  return record?.[1] ?? options.env.SHELL ?? "/bin/zsh";
}

/** The startup file a login shell reads, or undefined for a shell setup does not know. */
function startupFile(shell: string, home: string) {
  const name = basename(shell);
  if (name === "zsh") return join(home, ".zprofile");
  if (name === "bash") {
    const files = [".bash_profile", ".bash_login", ".profile"].map(file => join(home, file));
    return files.find(file => inspect(file)) ?? files[0];
  }
  if (name === "sh" || name === "dash" || name === "ksh") return join(home, ".profile");
}

function setupLaunchd(options: SetupOptions) {
  const home = options.env.HOME ?? userInfo().homedir;
  const plist = join(home, "Library", "LaunchAgents", label + ".plist");
  const name = "the T3 launch agent " + label;
  if (!inspect(plist)) {
    options.log("No T3 background service found: " + plist + " does not exist. Nothing was changed.");
    options.log("If T3 runs in a terminal (t3 serve), its agents find t3-bridge when the PATH of that terminal has " + options.directory + ".");
    return;
  }
  const target = "gui/" + process.getuid!() + "/" + label;
  const job = run(options, "launchctl", ["print", target]);
  const pid = job.ok ? Number(job.stdout.match(/^\s*pid = (\d+)$/m)?.[1] ?? 0) : 0;
  const inside = insideT3(options, pid);
  const tools = { ...options, env: { ...options.env, PATH: (options.env.PATH ?? "") + ":/usr/libexec" } };
  const agentPath = run(tools, "PlistBuddy", ["-c", "Print :EnvironmentVariables:PATH", plist]).stdout.replace(/\n$/, "");
  if (agentPath.split(":").includes(options.directory)) {
    options.log(name + " already has " + options.directory + " on its PATH. Nothing to change.");
    finalCheck(options);
    return;
  }
  const shell = loginShell(options);
  const found = run({ ...options, env: { HOME: home, USER: options.env.USER, LOGNAME: options.env.LOGNAME } },
    shell, ["-ilc", "command -v t3-bridge"]).stdout.trim();
  if (found === join(options.directory, "t3-bridge")) {
    options.log("Your login shell already finds t3-bridge in " + options.directory + ". Nothing to change.");
    finalCheck(options);
    return;
  }
  const file = startupFile(shell, home);
  if (!file) {
    options.log("setup cannot add " + options.directory + " to the PATH of " + shell + ", your login shell. Nothing was changed.");
    options.log("Add it to that shell's login PATH yourself, then restart the service: see docs/background-service.md.");
    return;
  }
  const line = options.directory === join(home, ".local", "bin")
    ? 'export PATH="$HOME/.local/bin:$PATH"'
    : "export PATH=" + shellQuote(options.directory) + ':"$PATH"';
  // T3 0.1.14 writes the launch agent's PATH itself when it installs the service, and reads the login shell's PATH when it starts.
  options.log("setup adds " + options.directory + " to the PATH of your login shell, which T3 reads when " + name + " starts:");
  options.log("  appends to " + file + ": " + line);
  const existing = inspect(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, (existing && !existing.endsWith("\n") ? "\n" : "") + "\n# Added by t3-bridge setup, so that T3 agents find t3-bridge\n" + line + "\n");
  if (!job.ok) {
    options.log(name + " is not loaded; it reads the new PATH when it starts.");
    return;
  }
  restartService(options, name, ["launchctl", "kickstart", "-k", target], inside);
}

export function setupService(options: SetupOptions) {
  if (options.platform === "linux") setupSystemd(options);
  else if (options.platform === "darwin") setupLaunchd(options);
  else options.log("T3 background services are set up only on Linux and macOS. Nothing was changed.");
}
