// A local stand-in for memroot.dev used by memroot.test.mjs in this folder: OAuth discovery, dynamic client
// registration, an authorize endpoint that approves at once, a token endpoint with code + PKCE and
// refresh grants, and a Streamable-HTTP MCP endpoint with the nine memroot tools.
// memory_retrieve and memory_create declare the inputSchemas recorded from real memroot
// (memroot-schemas.json) and refuse arguments that do not match them, as memroot does;
// memory_create returns a memory_id and lowers values above the agent_initiated caps, as memroot does.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

export const schemas = JSON.parse(readFileSync(new URL("./memroot-schemas.json", import.meta.url), "utf8"));

const text = value => JSON.stringify(value);
const tools = [
  { name: "connection_status", inputSchema: { type: "object", properties: {} } },
  { name: "projects_list", inputSchema: { type: "object", properties: {} } },
  { name: "projects_create", inputSchema: { type: "object", properties: { name: { type: "string" }, idempotency_key: { type: "string" } }, required: ["name"] } },
  // Different project property names on purpose: the plugin must find them from the schema.
  { name: "memory_retrieve", inputSchema: schemas.memory_retrieve },
  { name: "memory_create", inputSchema: schemas.memory_create },
  { name: "memory_request_schema", inputSchema: { type: "object", properties: {} } },
  { name: "memory_archive", inputSchema: { type: "object", properties: { memory_id: { type: "string" } } } },
  { name: "memory_restore", inputSchema: { type: "object", properties: { memory_id: { type: "string" } } } },
  { name: "memory_feedback", inputSchema: { type: "object", properties: { memory_id: { type: "string" }, helpful: { type: "boolean" }, projectIds: { type: "array", items: { type: "string" } } } } },
];

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
const typeOk = (type, value) => ({
  object: isObject(value), array: Array.isArray(value), string: typeof value === "string", boolean: typeof value === "boolean",
  number: typeof value === "number", integer: Number.isInteger(value), null: value === null,
})[type];

/**
 * The JSON Schema keywords memroot's schemas use (format is not checked); returns a list of issues.
 * With `required` false, missing properties are not reported.
 */
export function validate(schema, value, path = "", required = true) {
  const issues = [];
  const at = path || "(root)";
  if (schema.anyOf || schema.oneOf) {
    const options = schema.anyOf ?? schema.oneOf;
    const matching = options.filter(option => validate(option, value, path, required).length === 0).length;
    if (schema.anyOf ? matching === 0 : matching !== 1) issues.push(at + ": matches no allowed shape");
  }
  if (schema.type !== undefined && ![schema.type].flat().some(type => typeOk(type, value))) return [...issues, at + ": expected " + schema.type];
  if (schema.const !== undefined && value !== schema.const) issues.push(at + ": expected " + JSON.stringify(schema.const));
  if (schema.enum && !schema.enum.includes(value)) issues.push(at + ": not one of " + schema.enum.join(", "));
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) issues.push(at + ": does not match " + schema.pattern);
    if (schema.minLength !== undefined && value.length < schema.minLength) issues.push(at + ": too short");
    if (schema.maxLength !== undefined && value.length > schema.maxLength) issues.push(at + ": too long");
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push(at + ": below " + schema.minimum);
    if (schema.maximum !== undefined && value > schema.maximum) issues.push(at + ": above " + schema.maximum);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issues.push(at + ": fewer than " + schema.minItems + " items");
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issues.push(at + ": more than " + schema.maxItems + " items");
    if (schema.items) value.forEach((item, index) => issues.push(...validate(schema.items, item, path + "[" + index + "]", required)));
  }
  if (isObject(value)) {
    if (required) for (const key of schema.required ?? []) if (!(key in value)) issues.push(at + ": missing " + key);
    for (const [key, item] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) issues.push(...validate(property, item, path ? path + "." + key : key, required));
      else if (schema.additionalProperties === false) issues.push(at + ": unknown key " + key);
    }
  }
  return issues;
}

/** Rules memroot enforces beyond the JSON Schema of memory_request (memroot.schema semantic_rules). */
function semanticIssues(request) {
  const issues = [];
  const entities = new Set((request.entities ?? []).map(entity => entity.ref));
  const evidence = new Map((request.evidence ?? []).map(item => [item.ref, item]));
  for (const entity of request.entities ?? []) {
    const repository = entity.identity?.repository_entity_id;
    if (repository !== undefined && !entities.has(repository)) issues.push("entity " + entity.ref + ": unknown repository_entity_id " + repository);
    if (["file", "directory"].includes(entity.subtype) && typeof entity.identity?.normalized_posix_path !== "string") issues.push("entity " + entity.ref + ": a file needs normalized_posix_path");
  }
  for (const assertion of request.assertions ?? []) {
    if (schemas.assertion_type_by_predicate[assertion.predicate] !== assertion.assertion_type) issues.push(assertion.ref + ": assertion_type does not fit the predicate");
    if (assertion.object?.literal && assertion.predicate !== "has_property") issues.push(assertion.ref + ": only has_property takes a literal");
    for (const ref of assertion.evidence_refs ?? []) if (!evidence.has(ref)) issues.push(assertion.ref + ": unknown evidence " + ref);
  }
  return issues;
}

/**
 * memroot's caps on memory_create (memroot.schema tolerances.agent_initiated_limits): when no
 * evidence is user_attestation, a confidence above 0.8 or an importance above 4 is lowered to the cap
 * and the save succeeds; the result's adjusted lists each change as {path, from, to}.
 */
export function capAdjustments(request) {
  if ((request.evidence ?? []).some(item => item.kind === "user_attestation")) return [];
  const adjusted = [];
  (request.assertions ?? []).forEach((assertion, index) => {
    const at = "memory_request.assertions[" + index + "].";
    if (assertion.confidence > 0.8) adjusted.push({ path: at + "confidence", from: assertion.confidence, to: 0.8 });
    if (assertion.importance > 4) adjusted.push({ path: at + "importance", from: assertion.importance, to: 4 });
  });
  return adjusted;
}

/** The issues memroot would report for a call of `name` with `args`, for the two tools with recorded schemas. */
export function argumentIssues(name, args) {
  if (name === "memory_retrieve") return validate(schemas.memory_retrieve, args);
  if (name !== "memory_create") return [];
  // The tools/list inputSchema gives the required properties; memroot.schema's json_schema lists
  // properties with defaults as required too, so it is checked for everything else.
  const issues = validate(schemas.memory_create, args);
  if (isObject(args?.memory_request)) issues.push(...validate(schemas.memory_request, args.memory_request, "memory_request", false), ...semanticIssues(args.memory_request));
  return [...new Set(issues)];
}

export async function startFakeMemroot(options = {}) {
  const state = {
    expiresIn: options.expiresIn ?? 3600,
    failRefresh: false,
    clients: new Map(),
    codes: new Map(),
    access: new Map(),
    refresh: new Set(),
    calls: [],
    grants: [],
    registrations: 0,
    // What memory_retrieve returns in its pack; tests set it to control the number of hits.
    pack: [],
    // The account's projects, as projects_list returns them; projects_create adds to them and,
    // like memroot, answers a repeated idempotency_key with the project it created for it.
    projects: [],
    truncated: false,
    created: new Map(),
    // The memory_ids memory_create has returned, in order.
    memories: [],
  };
  const createMemory = args => {
    const memory_id = "mem-" + (state.memories.length + 1) + "-" + randomBytes(4).toString("hex");
    state.memories.push(memory_id);
    const adjusted = capAdjustments(args.memory_request);
    return { memory_id, ...(adjusted.length ? { adjusted } : {}), tool: "memory_create", arguments: args };
  };
  const createProject = args => {
    const known = args.idempotency_key && state.created.get(args.idempotency_key);
    if (known) return known;
    const project = { project_id: "project-" + (state.projects.length + 1) + "-" + randomBytes(3).toString("hex"), name: args.name };
    state.projects.push(project);
    if (args.idempotency_key) state.created.set(args.idempotency_key, project);
    return project;
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, base);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const json = (status, value, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(text(value));
    };
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/oauth/token", registration_endpoint: base + "/oauth/register" });
    }
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const meta = JSON.parse(body);
      const client_id = "client-" + randomBytes(6).toString("hex");
      state.clients.set(client_id, meta);
      state.registrations++;
      return json(201, { ...meta, client_id });
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const client = state.clients.get(q.get("client_id"));
      if (!client || !client.redirect_uris.includes(q.get("redirect_uri")) || q.get("code_challenge_method") !== "S256" || q.get("response_type") !== "code") {
        return json(400, { error: "invalid_request" });
      }
      const code = "code-" + randomBytes(8).toString("hex");
      state.codes.set(code, { client_id: q.get("client_id"), redirect_uri: q.get("redirect_uri"), challenge: q.get("code_challenge"), resource: q.get("resource"), scope: q.get("scope") });
      const target = new URL(q.get("redirect_uri"));
      target.searchParams.set("code", code);
      target.searchParams.set("state", q.get("state"));
      target.searchParams.set("iss", base);
      response.writeHead(302, { location: target.href });
      return response.end();
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      const form = new URLSearchParams(body);
      state.grants.push(form.get("grant_type"));
      const issue = () => {
        const access_token = "at-" + randomBytes(12).toString("hex");
        const refresh_token = "rt-" + randomBytes(12).toString("hex");
        state.access.set(access_token, Date.now() + state.expiresIn * 1000);
        state.refresh.add(refresh_token);
        return json(200, { access_token, refresh_token, token_type: "Bearer", expires_in: state.expiresIn, scope: "memory.read memory.write" });
      };
      if (form.get("grant_type") === "authorization_code") {
        const saved = state.codes.get(form.get("code"));
        state.codes.delete(form.get("code"));
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!saved || saved.client_id !== form.get("client_id") || saved.redirect_uri !== form.get("redirect_uri") || saved.challenge !== challenge) {
          return json(400, { error: "invalid_grant" });
        }
        return issue();
      }
      if (form.get("grant_type") === "refresh_token") {
        if (state.failRefresh || !state.refresh.has(form.get("refresh_token"))) return json(400, { error: "invalid_grant", error_description: "refresh token revoked" });
        state.refresh.delete(form.get("refresh_token"));
        return issue();
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      const expiry = state.access.get(token);
      if (!expiry || expiry <= Date.now()) {
        response.writeHead(401, { "www-authenticate": 'Bearer realm="OAuth", error="invalid_token"' });
        return response.end();
      }
      const message = JSON.parse(body);
      if (message.method === "initialize") {
        return json(200, { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-memroot", version: "0" } } }, { "mcp-session-id": "session-1" });
      }
      if (request.headers["mcp-session-id"] !== "session-1") return json(400, { error: "missing session" });
      if (message.method === "notifications/initialized") { response.writeHead(202); return response.end(); }
      if (message.method === "tools/list") return json(200, { jsonrpc: "2.0", id: message.id, result: { tools } });
      if (message.method === "tools/call") {
        const { name, arguments: args } = message.params;
        state.calls.push({ name, arguments: args });
        // Like real memroot: a call with an argument the tool's inputSchema does not declare is refused.
        const declared = Object.keys(tools.find(tool => tool.name === name)?.inputSchema.properties ?? {});
        const undeclared = name === "connection_status" && Object.keys(args ?? {}).some(key => !declared.includes(key));
        const issues = argumentIssues(name, args);
        const refusal = rules => ({ isError: true, content: [{ type: "text", text: text({ error: { code: "invalid_request", message: "Invalid or sensitive tool input. Fix the listed paths and retry.", issues: rules, retryable: false } }) }] });
        const result = undeclared
          ? refusal([{ path: "(arguments)", rule: "arguments must be an object with only the documented keys" }])
          : issues.length
          ? refusal(issues.map(rule => ({ rule })))
          : name === "memory_retrieve"
          ? { content: [{ type: "text", text: text({ status: state.pack.length ? "ok" : "no_relevant_memories", pack: state.pack, arguments: args }) }] }
          : name === "projects_list"
          ? { content: [{ type: "text", text: text({ schema_version: 2, projects: state.projects, truncated: state.truncated }) }] }
          : name === "projects_create"
          ? { content: [{ type: "text", text: text(createProject(args)) }] }
          : name === "connection_status"
          ? { content: [{ type: "text", text: text({ connected: true, account: "test@example.com" }) }] }
          : name === "memory_create"
          ? { content: [{ type: "text", text: text(createMemory(args)) }] }
          : name === "memory_archive" && args.memory_id === "missing"
            ? { isError: true, content: [{ type: "text", text: "Memory not found" }] }
            : { content: [{ type: "text", text: text({ tool: name, arguments: args }) }] };
        // Tool calls answer as an event stream, the other methods as JSON: the client must read both.
        response.writeHead(200, { "content-type": "text/event-stream" });
        return response.end("event: message\ndata: " + text({ jsonrpc: "2.0", id: message.id, result }) + "\n\n");
      }
      return json(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
    json(404, { error: "not found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  return {
    base,
    state,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}
