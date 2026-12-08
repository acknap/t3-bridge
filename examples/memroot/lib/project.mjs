// Which memroot project a command works in. In order: the project given in the command's input,
// the project bound to the caller's git repository, the global default project, none.
//
// The caller's repository is the one containing $PWD (t3-bridge runs plugins in the plugin's own
// folder but passes the caller's environment). Its key is the normalized origin URL, for example
// github.com/acknap/t3-bridge, or without origin the absolute path of the main worktree's root, so
// that every worktree and chat of a repository shares one binding. Bindings are stored in
// bindings.json and the global default in settings.json.
import { spawnSync } from "node:child_process";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const trimPath = path => path.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");

/** An origin URL as host/path, without scheme, credentials, port or .git; a local path stays a path. */
export function normalizeRemote(url, root) {
  const text = url.trim();
  if (/^file:\/\//i.test(text)) return trimPath(fileURLToPath(text));
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme) {
    const parsed = new URL(text);
    return parsed.hostname.toLowerCase() + "/" + trimPath(decodeURIComponent(parsed.pathname).replace(/^\/+/, ""));
  }
  // scp-like syntax: [user@]host:path, where host has no slash.
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(text);
  if (scp && !isAbsolute(text)) return scp[1].toLowerCase() + "/" + trimPath(scp[2].replace(/^\/+/, ""));
  return trimPath(resolve(root, text));
}

function git(cwd, args) {
  const env = { ...process.env };
  // A caller inside a git hook may have these set; they would point git at another repository.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[name];
  try {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8", timeout: 10_000 });
    return result.status === 0 ? result.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The key of the git repository containing `dir`, or null outside any repository. */
export function repositoryKey(dir = process.env.PWD) {
  if (!dir || !isAbsolute(dir)) return null;
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const origin = git(dir, ["config", "--get", "remote.origin.url"]);
  if (origin) return normalizeRemote(origin, top);
  // Without origin: the root of the main worktree, which every linked worktree shares.
  const common = git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common) return top;
  return basename(common) === ".git" ? dirname(common) : common;
}

/** The input property naming a project, if the caller gave one. */
export function explicitProject(input) {
  const name = Object.keys(input).find(key => /project/i.test(key));
  return name === undefined ? undefined : input[name];
}

/** The project a command resolves to: { id, source, key? }, source one of explicit, repository, global, none. */
export function resolveProject(store, input, key = repositoryKey()) {
  const explicit = explicitProject(input);
  if (explicit !== undefined) return { id: explicit, source: "explicit" };
  const bound = key ? store.read("bindings")?.[key] : undefined;
  if (typeof bound === "string") return { id: bound, source: "repository", key };
  const global = store.read("settings")?.defaultProject;
  if (typeof global === "string") return { id: global, source: "global" };
  return { id: null, source: "none" };
}

/** The error of a memory command when no project resolves. */
export function noProjectError(key) {
  const where = key ? "this repository (" + key + ")" : "this folder, which is in no git repository,";
  const name = key ? basename(key) : "<name>";
  return new Error(
    "No memroot project is selected for " + where + " and no global default is set. " +
    "Ask the user which memroot project to use; do not choose or create one yourself. " +
    "`t3-bridge call memroot.projects` lists the projects; or, if the user wants a new one, create it named after the repository with " +
    "`t3-bridge call memroot.project-create '{\"name\": \"" + name + "\", \"idempotency_key\": \"<new key of 16+ characters>\"}'`. " +
    "Then run `t3-bridge call memroot.project-use '{\"project\": \"<project id>\"}'` inside the repository to bind it.",
  );
}

/**
 * memroot.project-use. {"project": id} binds the caller's repository, or sets the global default
 * with "global": true or outside any repository; {"project": null} removes that binding or default;
 * without "project" it shows the resolution.
 */
export function useProject(store, input, key = repositoryKey()) {
  if (Object.hasOwn(input, "global") && typeof input.global !== "boolean") throw new Error('Expected "global" to be true or false');
  if (!Object.hasOwn(input, "project")) {
    const bindings = store.read("bindings") ?? {};
    return {
      resolved_project: resolveProject(store, {}, key),
      repository: key ? { key, project: typeof bindings[key] === "string" ? bindings[key] : null } : null,
      global: store.read("settings")?.defaultProject ?? null,
    };
  }
  const project = input.project;
  if (project !== null && (typeof project !== "string" || !project.trim())) {
    throw new Error('Expected {"project": "<project id>"} to bind the project, or {"project": null} to remove the binding; add "global": true for the global default');
  }
  const value = project === null ? null : project.trim();
  if (key && input.global !== true) {
    const bindings = store.read("bindings") ?? {};
    if (!isObject(bindings)) throw new Error("bindings.json must hold a JSON object");
    if (value === null) delete bindings[key];
    else bindings[key] = value;
    store.write("bindings", bindings);
    return { scope: "repository", key, project: value };
  }
  const settings = store.read("settings") ?? {};
  if (value === null) delete settings.defaultProject;
  else settings.defaultProject = value;
  store.write("settings", settings);
  return { scope: "global", project: value };
}
