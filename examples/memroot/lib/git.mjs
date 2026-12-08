// The git context memroot.search and memroot.save send: the current branch, the HEAD commit and
// the paths of changed files (staged, unstaged and untracked), relative to the repository root, of
// the repository containing the caller's directory ($PWD). Only names are read, never file contents.
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

function git(cwd, args) {
  const env = { ...process.env };
  // A caller inside a git hook may have these set; they would point git at another repository.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[name];
  try {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** Paths in `git status --porcelain=v1 -z` output; for a rename or copy, the new path. */
export function changedPaths(status) {
  const fields = status.split("\0");
  const paths = [];
  for (let index = 0; index < fields.length; index++) {
    const entry = fields[index];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2))) index++; // the original path follows
  }
  return paths;
}

/**
 * { branch, commit, changed } of the repository containing `dir`, or null outside any work tree.
 * branch is null on a detached HEAD, commit is null before the first commit.
 */
export function gitContext(dir = process.env.PWD) {
  if (!dir || !isAbsolute(dir)) return null;
  if (git(dir, ["rev-parse", "--is-inside-work-tree"])?.trim() !== "true") return null;
  const branch = git(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() || null;
  const commit = git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim() || null;
  // Porcelain paths are relative to the repository root, from any subfolder.
  const status = git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  return { branch, commit, changed: status === undefined ? [] : [...new Set(changedPaths(status))].sort() };
}
