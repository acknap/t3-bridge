// Which memroot project a command works in. In order: the project given in the command's input,
// the project bound to the caller's git repository, the global default project, none.
//
// The caller's repository is the one containing $PWD (t3-bridge runs plugins in the plugin's own
// folder but passes the caller's environment). Its key is the normalized origin URL, for example
// github.com/acknap/t3-bridge, or without origin the absolute path of the main worktree's root, so
// that every worktree and chat of a repository shares one binding. Bindings are stored in
// bindings.json and the global default in settings.json.
//
// Normally one project is shared by every repository: memroot.login and memroot.project-use set
// the global default, and a repository binding is made only on request ("repository": true).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOGIN_COMMAND } from "./http.mjs";
import { toolOutput } from "./mcp.mjs";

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

/** The error of a memory command when no project resolves; usage.mjs logs it as no_project. */
export function noProjectError(key) {
  const where = key ? "this repository (" + key + ")" : "this folder";
  return Object.assign(new Error(
    "No memroot project is selected for " + where + ". " +
    "Tell the user once that memory is off until they choose a memroot project, either by running `" + LOGIN_COMMAND + "` in a terminal on this machine, " +
    "or with `t3-bridge call memroot.project-use '{\"name\": \"<project name>\"}'`. " +
    "Do not choose or create a project yourself; continue the task without memory.",
  ), { code: "no_project" });
}

const MAX_NAME = 64;
const USE_FORMS = '{"name": "<project name>"} or {"project": "<project id>"} selects the project for every repository; ' +
  'add "repository": true to bind only the current repository; {"project": null} removes the selection; {} shows it';

/** The idempotency key of the projects_create call for `name`: the same name always sends the same key. */
export function projectKey(name) {
  return "memroot-project-name-" + createHash("sha256").update(name).digest("hex").slice(0, 40);
}

/** The account's projects from projects_list: { projects: [{ project_id, name }], truncated }. */
export async function listProjects(connection) {
  const listed = toolOutput(await connection.request("tools/call", { name: "projects_list", arguments: {} }));
  const projects = (Array.isArray(listed?.projects) ? listed.projects : []).filter(project => isObject(project) && typeof project.project_id === "string");
  return { projects, truncated: listed?.truncated === true };
}

/** A project name as memroot accepts it, or an error message. */
export function checkName(name) {
  if (typeof name !== "string" || !name.trim()) return "Expected the project name as a non-empty string";
  if (name.trim().length > MAX_NAME) return "A memroot project name has at most " + MAX_NAME + " characters";
  return undefined;
}

/**
 * The project named exactly `name` (after trimming), created with projects_create when the account
 * has none: { id, name, created }. `listed` is a listProjects result, or undefined to list now.
 */
export async function projectByName(connection, name, listed) {
  const wanted = name.trim();
  const { projects, truncated } = listed ?? await listProjects(connection);
  const matches = projects.filter(project => project.name === wanted);
  if (matches.length === 1) return { id: matches[0].project_id, name: wanted, created: false };
  if (matches.length > 1) {
    throw new Error("Several memroot projects are named " + JSON.stringify(wanted) + " (" + matches.map(project => project.project_id).join(", ") + "); select one with {\"project\": \"<project id>\"}");
  }
  if (truncated) {
    throw new Error("memroot listed only part of the projects and none is named " + JSON.stringify(wanted) + "; select the project with {\"project\": \"<project id>\"}");
  }
  const created = toolOutput(await connection.request("tools/call", { name: "projects_create", arguments: { name: wanted, idempotency_key: projectKey(wanted) } }));
  if (typeof created?.project_id !== "string") throw new Error("memroot created the project but returned no project_id");
  return { id: created.project_id, name: typeof created.name === "string" ? created.name : wanted, created: true };
}

/** The name of project `id` in a listProjects result, or null. */
export function nameOf(listed, id) {
  const name = listed.projects.find(project => project.project_id === id)?.name;
  return typeof name === "string" ? name : null;
}

/** Sets the global default project, or removes it with null. */
export function setGlobalProject(store, id) {
  const settings = store.read("settings") ?? {};
  if (!isObject(settings)) throw new Error("settings.json must hold a JSON object");
  if (id === null) delete settings.defaultProject;
  else settings.defaultProject = id;
  store.write("settings", settings);
}

function bindRepository(store, key, id) {
  const bindings = store.read("bindings") ?? {};
  if (!isObject(bindings)) throw new Error("bindings.json must hold a JSON object");
  if (id === null) delete bindings[key];
  else bindings[key] = id;
  store.write("bindings", bindings);
}

/**
 * memroot.project-use. {"name": name} selects the project with that name, creating it when the
 * account has none; {"project": id} selects a project by id and {"project": null} removes the
 * selection. The selection is the global default, or with "repository": true the binding of the
 * caller's repository. {} shows the resolution. `connect(work)` runs work(connection) on memroot;
 * only a selection by name calls memroot.
 */
export async function useProject(store, input, key, connect) {
  const unknown = Object.keys(input).filter(name => !["name", "project", "repository", "global"].includes(name));
  if (unknown.length) throw new Error("memroot.project-use does not take " + unknown.map(name => JSON.stringify(name)).join(", ") + ". " + USE_FORMS);
  for (const flag of ["repository", "global"]) {
    if (Object.hasOwn(input, flag) && typeof input[flag] !== "boolean") throw new Error("Expected \"" + flag + "\" to be true or false. " + USE_FORMS);
  }
  // "global" was the way to set the default before the default became the global project; it is still accepted.
  if (input.repository === true && input.global === true) throw new Error("Give either \"repository\": true or \"global\": true, not both. " + USE_FORMS);
  const byName = Object.hasOwn(input, "name");
  const byId = Object.hasOwn(input, "project");
  if (byName && byId) throw new Error("Give either \"name\" or \"project\", not both. " + USE_FORMS);
  if (!byName && !byId) {
    const bindings = store.read("bindings") ?? {};
    return {
      resolved_project: resolveProject(store, {}, key),
      repository: key ? { key, project: typeof bindings[key] === "string" ? bindings[key] : null } : null,
      global: store.read("settings")?.defaultProject ?? null,
    };
  }
  const repository = input.repository === true;
  if (repository && !key) throw new Error("\"repository\": true binds the current git repository, but this folder is in no git repository. " + USE_FORMS);
  let selected;
  if (byName) {
    const problem = checkName(input.name);
    if (problem) throw new Error(problem + ". " + USE_FORMS);
    selected = await connect(connection => projectByName(connection, input.name));
  } else {
    const project = input.project;
    if (project !== null && (typeof project !== "string" || !project.trim())) throw new Error("Expected \"project\" to be a project id or null. " + USE_FORMS);
    selected = { id: project === null ? null : project.trim() };
  }
  const named = byName ? { name: selected.name, created: selected.created } : {};
  if (repository) {
    bindRepository(store, key, selected.id);
    return { scope: "repository", key, project: selected.id, ...named };
  }
  setGlobalProject(store, selected.id);
  return { scope: "global", project: selected.id, ...named };
}
