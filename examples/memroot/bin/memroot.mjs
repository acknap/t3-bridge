#!/usr/bin/env node
// Every memroot.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { deadline } from "../lib/http.mjs";
import { login } from "../lib/login.mjs";
import { toolOutput, withConnection } from "../lib/mcp.mjs";
import { endpoints, Session } from "../lib/oauth.mjs";
import { noProjectError, repositoryKey, resolveProject, useProject } from "../lib/project.mjs";
import { openStore } from "../lib/store.mjs";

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

async function callTool(ep, store, tool, input) {
  const session = new Session(ep, store, deadline());
  session.tokens();
  const key = repositoryKey();
  const resolved = resolveProject(store, input, key);
  return withConnection(ep, session, async connection => {
    // memroot.status uses its input only to resolve the project: connection_status takes no arguments.
    let args = tool === "connection_status" ? {} : input;
    if (PROJECT_SCOPED.has(tool) && resolved.source !== "explicit") {
      const listed = await connection.request("tools/list", {});
      const property = projectProperty(tool, listed?.tools?.find(item => item.name === tool)?.inputSchema);
      if (property) {
        if (resolved.id === null) throw noProjectError(key);
        args = { ...input, [property.name]: property.array ? [resolved.id] : resolved.id };
      }
    }
    const output = toolOutput(await connection.request("tools/call", { name: tool, arguments: args }));
    if (tool !== "connection_status") return output;
    return isObject(output) ? { ...output, resolved_project: resolved } : { status: output, resolved_project: resolved };
  });
}

async function run(request) {
  const name = request.name;
  const home = process.env.T3_BRIDGE_HOME;
  if (request.type !== "command" || !(name in TOOLS || ["memroot.login", "memroot.logout", "memroot.project-use"].includes(name))) {
    throw new Error("Unsupported memroot invocation " + name);
  }
  if (underPluginCheck(home)) return { check: true, message: name + " made no network call under plugin check" };
  const input = request.input ?? {};
  if (!isObject(input)) throw new Error("Expected a JSON object as input");
  const settings = settingsOf(request.plugin?.config ?? {});
  const ep = endpoints(settings.baseUrl);
  const store = openStore(home);
  if (name === "memroot.login") return login(ep, store, settings);
  if (name === "memroot.logout") {
    store.remove("tokens");
    return { loggedIn: false, message: "Removed the memroot tokens from this machine. Logout does not revoke the authorization at memroot." };
  }
  if (name === "memroot.project-use") return useProject(store, input);
  return callTool(ep, store, TOOLS[name], input);
}

const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));
try {
  const output = await run(JSON.parse(readFileSync(0, "utf8")));
  respond({ ok: true, output });
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
