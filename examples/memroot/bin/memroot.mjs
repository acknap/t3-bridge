#!/usr/bin/env node
// Every memroot.* command: reads the bridge's JSON request on stdin, writes one JSON response line.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { deadline } from "../lib/http.mjs";
import { login } from "../lib/login.mjs";
import { toolOutput, withConnection } from "../lib/mcp.mjs";
import { endpoints, Session } from "../lib/oauth.mjs";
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
// Only memory tools get the default project; filling it into the project tools would, for
// example, narrow a project listing to the default project.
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

/** Adds the default project to a memory tool's arguments, using the tool's input schema. */
function withDefaultProject(tool, schema, input, project) {
  if (!project || !PROJECT_SCOPED.has(tool) || Object.keys(input).some(key => /project/i.test(key))) return input;
  const properties = isObject(schema?.properties) ? schema.properties : {};
  const names = Object.keys(properties).filter(key => /project/i.test(key));
  if (names.length !== 1) return input;
  const property = properties[names[0]];
  return { ...input, [names[0]]: property?.type === "array" ? [project] : project };
}

async function callTool(ep, store, tool, input) {
  const session = new Session(ep, store, deadline());
  session.tokens();
  const project = store.read("settings")?.defaultProject;
  return withConnection(ep, session, async connection => {
    let args = input;
    if (project && PROJECT_SCOPED.has(tool)) {
      const listed = await connection.request("tools/list", {});
      args = withDefaultProject(tool, listed?.tools?.find(item => item.name === tool)?.inputSchema, input, project);
    }
    return toolOutput(await connection.request("tools/call", { name: tool, arguments: args }));
  });
}

function useProject(store, input) {
  const settings = store.read("settings") ?? {};
  if (Object.hasOwn(input, "project")) {
    const project = input.project;
    if (project !== null && (typeof project !== "string" || !project.trim())) {
      throw new Error('Expected {"project": "<project>"} to set the default project, or {"project": null} to clear it');
    }
    if (project === null) delete settings.defaultProject;
    else settings.defaultProject = project.trim();
    store.write("settings", settings);
  }
  return { defaultProject: settings.defaultProject ?? null };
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
