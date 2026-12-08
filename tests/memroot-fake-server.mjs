// A local stand-in for memroot.dev used by tests/memroot.test.mjs: OAuth discovery, dynamic client
// registration, an authorize endpoint that approves at once, a token endpoint with code + PKCE and
// refresh grants, and a Streamable-HTTP MCP endpoint with the nine memroot tools.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

const text = value => JSON.stringify(value);
const tools = [
  { name: "connection_status", inputSchema: { type: "object", properties: {} } },
  { name: "projects_list", inputSchema: { type: "object", properties: {} } },
  { name: "projects_create", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  // Different project property names on purpose: the plugin must find them from the schema.
  { name: "memory_retrieve", inputSchema: { type: "object", properties: { query: { type: "string" }, project_id: { type: "string" } } } },
  { name: "memory_create", inputSchema: { type: "object", properties: { content: { type: "string" }, project: { type: "string" } } } },
  { name: "memory_request_schema", inputSchema: { type: "object", properties: {} } },
  { name: "memory_archive", inputSchema: { type: "object", properties: { memory_id: { type: "string" } } } },
  { name: "memory_restore", inputSchema: { type: "object", properties: { memory_id: { type: "string" } } } },
  { name: "memory_feedback", inputSchema: { type: "object", properties: { memory_id: { type: "string" }, helpful: { type: "boolean" }, projectIds: { type: "array", items: { type: "string" } } } } },
];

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
        const result = undeclared
          ? { isError: true, content: [{ type: "text", text: text({ error: { code: "invalid_request", message: "Invalid or sensitive tool input. Fix the listed paths and retry.", issues: [{ path: "(arguments)", rule: "arguments must be an object with only the documented keys" }], retryable: false } }) }] }
          : name === "connection_status"
          ? { content: [{ type: "text", text: text({ connected: true, account: "test@example.com" }) }] }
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
