import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Env } from "./home.ts";
import { isInside } from "./manifest.ts";

/**
 * The one check every change t3-bridge makes in a project goes through, at the moment of the change.
 *
 * Project scope may change only content that t3-bridge owns. Before each change, `Guard.refuse` asks Git
 * and the file system, then and there:
 * - which repository holds the project, and which holds the path (a repository created inside the project
 *   after enable counts); if Git cannot answer definitively, it throws GitError and nothing is changed;
 * - that the path resolves inside the selected project, outside its Git directory, and, for an addition,
 *   into the project's own repository; the one exception is a location allowance that only the maintenance
 *   of the exclude file gets: Git's designated exclude file of the project's repository, once its resolved
 *   destination is validated to be inside that repository's common Git directory (so linked worktrees are
 *   covered), and the folders on the way to it inside that directory; an instruction file or skill folder
 *   never gets it, wherever it resolves;
 * - that no index that can track the path tracks it (or, for a folder, any path below it): the index of every
 *   working tree that contains the path it resolves to, the nearest one and every one enclosing it (for Git
 *   metadata, the working trees around the Git directory); each is asked, and if any cannot answer, it
 *   throws GitError and nothing is changed;
 * - for a change in place (appending or stripping a block), that the file has no other name (hard link),
 *   because Git could track the other name.
 * Whether t3-bridge created what it removes is the caller's part: the ledger and each file's recorded
 * SHA-256 (a skill file), its emptiness (a created file or folder), or the block's exact text.
 */

/** Git could not answer: it is missing, it refused the repository, or it failed otherwise. */
export class GitError extends Error {}

export interface Repository {
  /** The top folder of the working tree. */
  top: string;
  /** The repository's info/exclude file, as Git names it (an absolute path; links in it are not resolved). */
  exclude: string;
  /** The repository's Git directory shared by all its worktrees (canonical). */
  gitDir: string;
}

/**
 * Additions must stay in the project's own repository; removals undo what t3-bridge added wherever the path
 * is now, unless Git tracks it there.
 * - `use`: the path is a target (a skill folder or an instruction file) that additions go into or through;
 *   only where it resolves is checked.
 * - `create`: a file or folder that does not exist yet is created.
 * - `append`: a block is appended to an existing file, in place.
 * - `strip`: a block t3-bridge added is removed from a file, in place.
 * - `remove`: a file or folder t3-bridge created is removed.
 */
export type Change = "use" | "create" | "append" | "strip" | "remove";

/**
 * What the change is for, carried from planning through the change to its removal: a skill folder or file,
 * an instruction file, or the exclude file of the project's repository (the only purpose that may reach
 * Git metadata).
 */
export type Purpose = "skill" | "instruction" | "exclude";

const inPlace = (change: Change) => change === "append" || change === "strip";
const isAddition = (change: Change) => change === "use" || change === "create" || change === "append";

export class Guard {
  private readonly env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  /** The repository holding `dir` now, or null if Git confirms there is none. Throws GitError otherwise. */
  repository(dir: string): Repository | null {
    return discoverRepository(nearestExistingFolder(canonicalPath(dir)), this.env);
  }

  /**
   * Why `change` of `path` (for `purpose`) in `project` must not be made now, or undefined if it may be made.
   * Throws GitError if Git cannot tell.
   */
  refuse(project: string, path: string, change: Change, purpose: Purpose): string | undefined {
    const root = canonicalPath(project);
    const repo = this.repository(root);
    const canonical = canonicalPath(path);
    // The exclude file (or a folder on the way to it), as decision 7 requires, may be outside the project.
    const metadata = purpose === "exclude" && repo !== null && isExcludeLocation(repo, canonical);
    if (!metadata) {
      if (canonical === root || !isInside(root, canonical)) {
        return `it resolves to ${canonical}, outside the project ${root}; project scope writes only inside the selected project`;
      }
      if (repo !== null && isInside(repo.gitDir, canonical)) {
        return `it resolves to ${canonical}, inside the Git directory ${repo.gitDir}; project scope changes Git metadata only to maintain the exclude file`;
      }
      const here = enclosingWorkTrees(canonical, this.env, false)[0] ?? null;
      if (isAddition(change) && here?.top !== repo?.top) {
        return (
          `it resolves to ${canonical}, inside another Git repository (${here?.top ?? "none"}) than the project's; ` +
          `project scope writes only inside the selected project`
        );
      }
    }
    if (change !== "use") {
      const reason = trackedReason(path, canonical, this.env);
      if (reason !== undefined) return reason;
    }
    return inPlace(change) ? sharedReason(canonical) : undefined;
  }
}

/**
 * Why `canonical` must not be changed because an index tracks it, or undefined if every index that can track
 * it answers that it does not. Throws GitError if one cannot answer.
 */
function trackedReason(path: string, canonical: string, env: Env): string | undefined {
  const it = canonical === resolve(path) ? "it" : `it resolves to ${canonical}, which`;
  for (const tree of enclosingWorkTrees(canonical, env)) {
    if (canonical === tree.top) return `${it} is the top folder of the Git repository ${tree.top}`;
    if (isTracked(tree.top, relative(tree.top, canonical), env)) {
      return `${it} is tracked by Git in ${tree.top}, and t3-bridge never edits a file tracked by Git`;
    }
  }
  return undefined;
}

/**
 * True if `canonical` is the repository's designated exclude file or a folder on the way to it inside its
 * Git directory, and the exclude file resolves inside that Git directory (not to the directory itself).
 */
function isExcludeLocation(repo: Repository, canonical: string): boolean {
  const destination = canonicalPath(repo.exclude);
  if (destination === repo.gitDir || !isInside(repo.gitDir, destination)) return false;
  return canonical === destination || (canonical !== repo.gitDir && isInside(repo.gitDir, canonical) && isInside(canonical, destination));
}

/** Why the file at `canonical` must not be changed in place, or undefined. */
function sharedReason(canonical: string): string | undefined {
  const stat = lstatSync(canonical);
  if (!stat.isFile()) return `it is not a regular file`;
  if (stat.nlink > 1) {
    return `it has ${stat.nlink} names (hard links), and t3-bridge cannot tell whether Git tracks the others, so it never changes such a file`;
  }
  return undefined;
}

/** Git with its messages in English, so that its answers can be told apart. Throws GitError if git cannot start. */
function spawnGit(cwd: string, args: string[], env: Env): SpawnSyncReturns<string> {
  const result = spawnSync("git", args, { cwd, env: { ...env, LC_ALL: "C" }, encoding: "utf8" });
  if (result.error !== undefined) throw new GitError(`cannot run git in ${cwd}: ${result.error.message}`);
  return result;
}

function gitMessage(result: SpawnSyncReturns<string>): string {
  const text = (result.stderr ?? "").trim().split("\n")[0] ?? "";
  return text !== "" ? text : `git exited with ${result.status ?? result.signal}`;
}

/** Runs git and returns its output. Throws GitError with Git's message if it fails. */
export function runGit(cwd: string, args: string[], env: Env): string {
  const result = spawnGit(cwd, args, env);
  if (result.status !== 0) throw new GitError(`git ${args[0]} failed in ${cwd}: ${gitMessage(result)}`);
  return result.stdout;
}

/** Git's answer outside any repository (also when discovery stops at a file system boundary). */
const NOT_A_REPOSITORY = /^fatal: not a git repository \(or any (of the parent directories|parent up to mount point)/m;

/**
 * The repository holding the existing folder `dir`, or null if Git confirms that none does. Without git on
 * PATH, a folder with no `.git` in it or above it (and no GIT_DIR or GIT_WORK_TREE) is confirmed to be in
 * no repository. Any other failure throws GitError: Git cannot answer, so nothing may be changed.
 */
export function discoverRepository(dir: string, env: Env): Repository | null {
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnGit(dir, ["rev-parse", "--show-toplevel", "--git-path", "info/exclude", "--git-common-dir"], env);
  } catch (error) {
    if (error instanceof GitError && /\bENOENT\b/.test(error.message) && noRepositoryOnDisk(dir, env)) return null;
    throw new GitError(`cannot tell which Git repository holds ${dir}: ${(error as Error).message}`);
  }
  if (result.status === 128 && NOT_A_REPOSITORY.test(result.stderr)) return null;
  if (result.status !== 0) throw new GitError(`cannot tell which Git repository holds ${dir}: ${gitMessage(result)}`);
  const [top, exclude, common] = result.stdout.split("\n");
  if (!top || !exclude || !common) {
    throw new GitError(`cannot tell which Git repository holds ${dir}: unexpected answer ${JSON.stringify(result.stdout)}`);
  }
  return { top: canonicalPath(top), exclude: resolve(dir, exclude), gitDir: canonicalPath(resolve(dir, common)) };
}

/**
 * Every repository whose working tree contains `path` (canonical), innermost first: these are the indexes
 * that can track it. This goes up from the deepest existing folder to the root, past Git directories (a
 * path inside one belongs to the working trees around it) and past repositories whose working tree is
 * elsewhere (a Git directory with core.worktree, as for a submodule); after each working tree found, it
 * goes on above that working tree's top folder. With `all`, discovery crosses file system boundaries and
 * ignores GIT_CEILING_DIRECTORIES, because an index can track a path across both; without it, discovery
 * is Git's own and only the nearest working tree is looked for. Without git on PATH, a path with no `.git`
 * in or above its folder has none. Throws GitError if Git cannot answer for one of the folders.
 */
export function enclosingWorkTrees(path: string, env: Env, all = true): Repository[] {
  const walkEnv: Env = all ? { ...env, GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" } : env;
  if (all) delete walkEnv.GIT_CEILING_DIRECTORIES;
  const trees: Repository[] = [];
  for (let current = nearestExistingFolder(path); ; ) {
    let result: SpawnSyncReturns<string>;
    try {
      result = spawnGit(current, ["rev-parse", "--is-inside-git-dir"], walkEnv);
    } catch (error) {
      if (error instanceof GitError && /\bENOENT\b/.test(error.message) && noRepositoryOnDisk(current, env)) return trees;
      throw new GitError(`cannot tell which Git repository holds ${current}: ${(error as Error).message}`);
    }
    if (result.status === 128 && NOT_A_REPOSITORY.test(result.stderr)) return trees;
    if (result.status !== 0) throw new GitError(`cannot tell which Git repository holds ${current}: ${gitMessage(result)}`);
    let next = dirname(current);
    if (result.stdout.trim() !== "true") {
      const repo = discoverRepository(current, walkEnv);
      if (repo !== null && isInside(repo.top, path)) {
        if (!trees.some((tree) => tree.top === repo.top)) trees.push(repo);
        if (!all) return trees;
        next = dirname(repo.top);
      }
    }
    if (next === current) return trees;
    current = next;
  }
}

function noRepositoryOnDisk(dir: string, env: Env): boolean {
  if (env.GIT_DIR || env.GIT_WORK_TREE) return false;
  for (let current = dir; ; current = dirname(current)) {
    if (pathExists(join(current, ".git"))) return false;
    if (dirname(current) === current) return true;
  }
}

/** True if Git tracks the path (relative to `top`), or any file below it. Throws GitError if Git cannot tell. */
export function isTracked(top: string, rel: string, env: Env): boolean {
  return runGit(top, ["ls-files", "-z", "--", `:(literal)${rel.split(sep).join("/")}`], env) !== "";
}

/** The deepest existing folder on the way to `path` (or `path` itself if it is an existing folder). */
export function nearestExistingFolder(path: string): string {
  let current = path;
  while (!existsSync(current) || !statSync(current).isDirectory()) {
    if (dirname(current) === current) break;
    current = dirname(current);
  }
  return current;
}

export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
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
