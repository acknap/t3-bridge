// Every call of the container engine, the `docker` command. A user who was just added to the docker group has processes
// without that group until the next login (a running T3 server among them): when a call is denied at the socket and
// /etc/group lists the user in `docker`, the same call runs through `sg docker`, and so does every later one.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { hostPath, quote } from "./common.mjs";

const DENIED = /permission denied.*(docker|socket)/is;
/** Whether calls go through `sg docker`: null until a call has settled it. */
let throughGroup = null;

/** Whether the group file lists this user as a member of `docker`. */
export function inDockerGroup() {
  try {
    const row = readFileSync(hostPath("/etc/group"), "utf8").split("\n").find(line => line.startsWith("docker:"));
    return (row?.split(":")[3] ?? "").split(",").includes(userInfo().username);
  } catch {
    return false;
  }
}

const command = args => throughGroup ? ["sg", ["docker", "-c", "exec docker " + args.map(quote).join(" ")]] : ["docker", args];

function call(args, { input, timeout }) {
  const [name, words] = command(args);
  const result = spawnSync(name, words, { input, timeout, maxBuffer: 64 << 20, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  return {
    status: result.error ? null : result.status, missing: result.error?.code === "ENOENT",
    stdout: (result.stdout ?? "").toString("utf8"), stderr: (result.stderr ?? "").toString("utf8"),
  };
}

/** Runs `docker args`; returns {status, missing, stdout, stderr}. Never throws for a non-zero exit. */
export function docker(args, { input, timeout = 120_000 } = {}) {
  let result = call(args, { input, timeout });
  if (throughGroup === null && !result.missing) {
    throughGroup = result.status !== 0 && DENIED.test(result.stderr) && inDockerGroup();
    if (throughGroup) result = call(args, { input, timeout });
  }
  return result;
}

/** Runs `docker args` for the step `what`; returns its standard output, or throws with the engine's own message. */
export function dockerOk(what, args, options) {
  const result = docker(args, options);
  if (result.status === 0) return result.stdout;
  const detail = result.stderr.trim().split("\n").slice(-3).join(" / ").slice(0, 400);
  throw new Error(what + " failed" + (result.missing ? ": docker is not on PATH" : result.status === null ? " (no answer in time)" : " with exit status " + result.status) + (detail ? ": " + detail : ""));
}

/**
 * Starts `docker args` as a child process. Through `sg`, the child is the leader of its own process group, so that
 * killDocker reaches the engine's client behind it; not with `foreground`, for a command that uses the terminal.
 */
export function dockerSpawn(args, { foreground = false, ...options } = {}) {
  if (throughGroup === null) docker(["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 });
  const [name, words] = command(args);
  return spawn(name, words, { ...options, detached: throughGroup === true && !foreground });
}

export function killDocker(child, signal) {
  try {
    if (throughGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {}
}
