import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * True if something is at `path`, false if nothing is. A path whose existence cannot be determined (for example,
 * a folder on the way cannot be searched) throws the file system error: enabling plans from these answers and
 * records what it will create, so a guess would record an existing folder or file as created by t3-bridge.
 */
export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** The path with symbolic links of its existing part resolved, so two names of one file count once. */
export function canonicalPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    if (dirname(current) === current) return resolve(path);
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missing);
}

/** A symbolic link found on the way to a path: where it is, and where it leads. */
export interface Redirection {
  at: string;
  to: string;
}

/**
 * The first symbolic link on the way to `path`, from the root down to `path` itself, or undefined if there is
 * none before the path ends. A part of the path that cannot be examined (other than a missing one) throws the file
 * system error, so that the caller keeps the object and names it. t3-bridge records the canonical path of everything it adds (see canonicalPath),
 * which has no symbolic link on the way, so a link found later means the path was redirected after it was
 * recorded and no longer reaches what t3-bridge added: nothing may be removed or edited through it.
 */
export function redirection(path: string): Redirection | undefined {
  const absolute = resolve(path);
  const chain: string[] = [];
  for (let current = absolute; ; current = dirname(current)) {
    chain.unshift(current);
    if (dirname(current) === current) break;
  }
  for (const current of chain) {
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined; // the path ends here: nothing below it to remove
      throw error; // a part of the path cannot be reached (for example, permission denied): the caller names it
    }
    if (isLink) return { at: current, to: linkTarget(current) };
  }
  return undefined;
}

/** The symbolic link at `path` itself (not on the way to it), or undefined if `path` is not one. */
export function linkAt(path: string): Redirection | undefined {
  try {
    if (!lstatSync(path).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  return { at: path, to: linkTarget(path) };
}

/** Where the symbolic link at `path` leads: its resolved path, or its text if it leads nowhere. */
function linkTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return readlinkSync(path);
  }
}
