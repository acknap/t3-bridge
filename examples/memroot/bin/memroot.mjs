#!/usr/bin/env node
// Every memroot.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { gitContext } from "../lib/git.mjs";
import { deadline } from "../lib/http.mjs";
import { login } from "../lib/login.mjs";
import { toolOutput, withConnection } from "../lib/mcp.mjs";
import { endpoints, Session } from "../lib/oauth.mjs";
import { listProjects, nameOf, noProjectError, repositoryKey, resolveProject, useProject } from "../lib/project.mjs";
import { idempotencyKey, memoryRequest, RELOAD_HINT, retrievalRequest, saveInput, searchInput } from "../lib/requests.mjs";
import { searchOutput } from "../lib/results.mjs";
import { openStore } from "../lib/store.mjs";
import { errorCode, recordUsage, usageEntry, usageStats } from "../lib/usage.mjs";

const TOOLS = {
  "memroot.status": "connection_status",
  "memroot.projects": "projects_list",
  "memroot.project-create": "projects_create",
  "memroot.search": "memory_retrieve",
  "memroot.save": "memory_create",
  "memroot.schema": "memory_request_schema",
  "memroot.archive": "memory_archive",
  "memroot.restore": "memory_restore",
  "memroot.feedback": "memory_feedback",
};
// Only memory tools get the resolved project (lib/project.mjs); filling it into the project tools
// would, for example, narrow a project listing to one project.
const PROJECT_SCOPED = new Set(["memory_retrieve", "memory_create", "memory_request_schema", "memory_archive", "memory_restore", "memory_feedback"]);
const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);

/** `t3-bridge plugin check` runs each command with {} in a fresh temporary home and fails on ok:false. */
function underPluginCheck(home) {
  return Boolean(home) && basename(home).startsWith("t3-bridge-check-") && dirname(resolve(home)) === resolve(tmpdir());
}

function settingsOf(config) {
  const port = config.callbackPort ?? 47613;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("memroot callbackPort must be a port number from 0 to 65535");
  return { baseUrl: config.baseUrl ?? "https://api.memroot.dev", callbackPort: port };
}

/** The one inputSchema property of a memory tool that names its project, or undefined. */
function projectProperty(tool, schema) {
  if (!PROJECT_SCOPED.has(tool)) return undefined;
  const properties = isObject(schema?.properties) ? schema.properties : {};
  const names = Object.keys(properties).filter(key => /project/i.test(key));
  return names.length === 1 ? { name: names[0], array: properties[names[0]]?.type === "array" } : undefined;
}

/** The property of `tool` that names its project, from memroot's tools/list. */
async function projectPropertyOf(connection, tool) {
  const listed = await connection.request("tools/list", {});
  return projectProperty(tool, listed?.tools?.find(item => item.name === tool)?.inputSchema);
}

/**
 * memroot.search and memroot.save: the short form, checked before anything is sent, becomes
 * memroot's nested input with the git context of the caller's repository and the resolved project.
 */
async function callShortForm(ep, store, name, input) {
  const short = name === "memroot.search" ? searchInput(input) : saveInput(input);
  const session = new Session(ep, store, deadline());
  session.tokens();
  const key = repositoryKey();
  const resolved = resolveProject(store, short.project === undefined ? {} : { project: short.project }, key);
  const git = key ? gitContext() : null;
  const tool = TOOLS[name];
  return withConnection(ep, session, async connection => {
    const property = await projectPropertyOf(connection, tool);
    if (resolved.id === null) throw noProjectError(key);
    const project = property ? { [property.name]: property.array ? [resolved.id] : resolved.id } : {};
    if (name === "memroot.search") {
      const args = { ...project, retrieval_request: retrievalRequest(short, git, key) };
      return searchOutput(toolOutput(await connection.request("tools/call", { name: tool, arguments: args })));
    }
    const request = memoryRequest(short, git, key);
    const args = { ...project, idempotency_key: idempotencyKey(resolved.id, request), memory_request: request };
    return toolOutput(await connection.request("tools/call", { name: tool, arguments: args }));
  });
}

/** The name of project `id` for memroot.status; null when memroot does not list it or the listing fails. */
async function projectName(connection, id) {
  try {
    return nameOf(await listProjects(connection), id);
  } catch {
    return null;
  }
}

async function callTool(ep, store, tool, input) {
  const session = new Session(ep, store, deadline());
  session.tokens();
  const key = repositoryKey();
  const resolved = resolveProject(store, input, key);
  return withConnection(ep, session, async connection => {
    // memroot.status uses its input only to resolve the project: connection_status takes no arguments.
    let args = tool === "connection_status" ? {} : input;
    if (PROJECT_SCOPED.has(tool) && resolved.source !== "explicit") {
      const property = await projectPropertyOf(connection, tool);
      if (property) {
        if (resolved.id === null) throw noProjectError(key);
        args = { ...input, [property.name]: property.array ? [resolved.id] : resolved.id };
      }
    }
    const output = toolOutput(await connection.request("tools/call", { name: tool, arguments: args }));
    if (tool !== "connection_status") return output;
    const project = typeof resolved.id === "string" ? { ...resolved, name: await projectName(connection, resolved.id) } : resolved;
    return isObject(output) ? { ...output, resolved_project: project } : { status: output, resolved_project: project };
  });
}

async function run(request) {
  const name = request.name;
  const home = process.env.T3_BRIDGE_HOME;
  if (request.type !== "command" || !(name in TOOLS || ["memroot.login", "memroot.logout", "memroot.project-use", "memroot.stats"].includes(name))) {
    throw new Error("Unsupported memroot invocation " + name);
  }
  if (underPluginCheck(home)) {
    const output = { check: true, message: name + " made no network call under plugin check" };
    return name === "memroot.search" ? searchOutput(output) : output;
  }
  const input = request.input ?? {};
  if (!isObject(input)) {
    // For the two short forms this is a validation error of their input, which ends with RELOAD_HINT.
    const message = name === "memroot.search" || name === "memroot.save" ? "Expected a JSON object as input.\n" + RELOAD_HINT : "Expected a JSON object as input";
    throw Object.assign(new Error(message), { code: "invalid_input" });
  }
  const settings = settingsOf(request.plugin?.config ?? {});
  const ep = endpoints(settings.baseUrl);
  const store = openStore(home);
  if (name === "memroot.login") return login(ep, store, settings);
  if (name === "memroot.logout") {
    store.remove("tokens");
    return { loggedIn: false, message: "Removed the memroot tokens from this machine. Logout does not revoke the authorization at memroot." };
  }
  if (name === "memroot.project-use") {
    return useProject(store, input, repositoryKey(), work => {
      const session = new Session(ep, store, deadline());
      session.tokens();
      return withConnection(ep, session, work);
    });
  }
  if (name === "memroot.stats") return usageStats(home);
  if (name === "memroot.search" || name === "memroot.save") return callShortForm(ep, store, name, input);
  return callTool(ep, store, TOOLS[name], input);
}

/** The values an agent chose for a successful memroot.save, for its usage line; never its text or ids. */
function chosenValues(input) {
  const save = saveInput(input);
  return { kind: save.kind, importance: save.importance, confidence: save.confidence, userAsked: save.userAsked, supersedes: save.supersedes !== undefined };
}

/** One line in the usage log for every memroot.* call; a failure to write it never fails the call. */
function logUsage(request, ok, output, error) {
  const home = process.env.T3_BRIDGE_HOME;
  const command = request?.name;
  if (!home || typeof command !== "string" || !command.startsWith("memroot.") || underPluginCheck(home)) return;
  try {
    recordUsage(home, usageEntry({
      command,
      ok,
      error: ok ? undefined : errorCode(error),
      hits: ok && command === "memroot.search" && Array.isArray(output?.pack) ? output.pack.length : undefined,
      save: ok && command === "memroot.save" ? chosenValues(request.input ?? {}) : undefined,
      thread: process.env.T3CODE_THREAD_ID,
    }));
  } catch (failure) {
    process.stderr.write("memroot: could not write the usage log: " + failure.message + "\n");
  }
}

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));
let request;
try {
  request = JSON.parse(readFileSync(0, "utf8"));
  const output = await run(request);
  logUsage(request, true, output);
  respond({ ok: true, output });
} catch (error) {
  logUsage(request, false, undefined, error);
  respond({ ok: false, error: { message: error.message } });
}
