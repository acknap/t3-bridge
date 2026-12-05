import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function inspect(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function json(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(path + ": " + (error as Error).message);
  }
}

export function contains(parent: string, path: string): boolean {
  const part = relative(parent, path);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && resolve(parent, part) === path);
}

export function atomic(path: string, data: Buffer | string, mode = 0o600) {
  const temporary = join(dirname(path), ".t3-bridge-" + randomUUID());
  try {
    writeFileSync(temporary, data, { mode, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function atomicJson(path: string, value: unknown) {
  atomic(path, JSON.stringify(value, null, 2) + "\n");
}

// The lock belongs to the inherited open file description and is released on process exit.
export function acquireLock(directory: string, nonblocking = false) {
  const fd = openSync(directory, "r");
  try {
    const result = spawnSync("flock", [nonblocking ? "-xn" : "-x", "3"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Cannot lock " + directory);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return () => closeSync(fd);
}

export function lock(directory: string, action: () => void, nonblocking = false) {
  const release = acquireLock(directory, nonblocking);
  try { action(); }
  finally { release(); }
}
