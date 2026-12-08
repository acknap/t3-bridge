// A minimal MCP client over Streamable HTTP: JSON-RPC requests by POST, answered as JSON or as an
// event stream, with the session id the server assigns at initialize.
import { reason, send } from "./http.mjs";

const PROTOCOL_VERSION = "2025-06-18";

class Unauthorized extends Error {}

/** Reads server-sent events until the JSON-RPC answer with `id` arrives. */
async function fromEventStream(response, id) {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = done ? "" : events.pop();
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        let message;
        try { message = JSON.parse(data); } catch { continue; }
        if (message.id === id && ("result" in message || "error" in message)) return message;
      }
      if (done) throw new Error("memroot closed the event stream without an answer");
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

class Connection {
  constructor(url, token, until) {
    this.url = url;
    this.token = token;
    this.until = until;
    this.nextId = 1;
    this.sessionId = undefined;
    this.version = PROTOCOL_VERSION;
  }

  async post(message) {
    const headers = {
      authorization: "Bearer " + this.token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (message.method !== "initialize") headers["mcp-protocol-version"] = this.version;
    const response = await send(this.url, { method: "POST", headers, body: JSON.stringify(message) }, this.until);
    if (response.status === 401) {
      await response.body?.cancel();
      throw new Unauthorized("memroot rejected the access token");
    }
    return response;
  }

  async request(method, params) {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params });
    if (!response.ok) throw new Error("memroot " + method + " failed: " + await reason(response));
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    let message;
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      message = await fromEventStream(response, id);
    } else {
      const body = await response.json();
      message = Array.isArray(body) ? body.find(item => item.id === id) : body;
    }
    if (!message) throw new Error("memroot sent no answer to " + method);
    if (message.error) throw new Error("memroot " + method + " failed: " + (message.error.message ?? JSON.stringify(message.error)));
    return message.result;
  }

  async notify(method, params) {
    const response = await this.post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
    await response.body?.cancel();
    if (!response.ok) throw new Error("memroot " + method + " failed: HTTP " + response.status);
  }

  async open() {
    const result = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "t3-bridge-memroot", version: "0.1.0" },
    });
    if (typeof result?.protocolVersion === "string") this.version = result.protocolVersion;
    await this.notify("notifications/initialized");
  }
}

/**
 * Runs `work(connection)` on a fresh MCP connection. When memroot rejects the access token, the
 * login is refreshed once and the work runs again.
 */
export async function withConnection(ep, session, work) {
  for (;;) {
    const connection = new Connection(ep.mcp, await session.accessToken(), session.until);
    try {
      await connection.open();
      return await work(connection);
    } catch (error) {
      if (!(error instanceof Unauthorized)) throw error;
      await session.refresh();
    }
  }
}

/** A tool's answer as command output: its structured content, its text parsed as JSON, or the text. */
export function toolOutput(result) {
  const texts = (result?.content ?? []).filter(item => item.type === "text").map(item => item.text);
  if (result?.isError) throw new Error(texts.join("\n") || "memroot reported an error");
  if (result?.structuredContent !== undefined) return result.structuredContent;
  if (texts.length === 1 && (result.content ?? []).length === 1) {
    try { return JSON.parse(texts[0]); } catch { return texts[0]; }
  }
  return result?.content ?? null;
}
