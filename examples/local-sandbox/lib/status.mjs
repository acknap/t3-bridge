// local-sandbox.status: what this machine has free, so that the caller can decide whether to start another sandbox.
import { readFileSync, statfsSync } from "node:fs";
import { cpus } from "node:os";
import { hostPath } from "./common.mjs";
import { LABEL } from "./container.mjs";
import { docker } from "./engine.mjs";
import { hostPrerequisites } from "./prereq.mjs";

const MIB = 2 ** 20;

/** The rows of /proc/meminfo in bytes. */
export function meminfo() {
  return Object.fromEntries([...readFileSync(hostPath("/proc/meminfo"), "utf8").matchAll(/^(\w+):\s+(\d+) kB$/gm)].map(([, key, value]) => [key, Number(value) * 1024]));
}

export function status(config) {
  const [root, running] = [["info", "--format", "{{.DockerRootDir}}"], ["ps", "--filter", "label=" + LABEL, "--filter", "status=running", "--format", "{{.Names}}"]]
    .map(args => docker(args, { timeout: 30_000 }));
  if (root.status !== 0 || running.status !== 0) {
    const [engine] = hostPrerequisites(config.image);
    throw new Error(engine.ok ? "Docker gave no answer: " + (root.stderr || running.stderr).trim().slice(0, 300) : engine.line);
  }
  const memory = meminfo();
  const path = root.stdout.trim();
  const disk = statfsSync(path);
  const mib = bytes => Math.round(bytes / MIB);
  return {
    memory: { totalMiB: mib(memory.MemTotal), availableMiB: mib(memory.MemAvailable) },
    swap: { freeMiB: mib(memory.SwapFree) },
    load1: Number(readFileSync(hostPath("/proc/loadavg"), "utf8").split(" ")[0]),
    cpus: cpus().length,
    disk: { path, totalMiB: mib(disk.blocks * disk.bsize), freeMiB: mib(disk.bavail * disk.bsize) },
    activeSandboxes: running.stdout.split("\n").filter(Boolean).length,
  };
}
