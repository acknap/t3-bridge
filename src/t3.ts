import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BridgeError, type Env, bridgeHome, writeFileAtomic } from "./home.ts";

/** T3's outside MCP endpoint, used only through its documented OAuth sign-in and the events extension. */
export const PROTOCOL_VERSION = "2026-07-28";
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const DEFAULT_T3_URL = "http://127.0.0.1:3773";
const CLIENT_INFO = { name: "t3-bridge", version: "0.1.0" };

export interface T3Auth {
  t3Url: string;
  clientId: string;
  redirectUri: string;
  accessToken: string;
  obtainedAt: string;
  expiresAt?: string;
}

export const authPath = (env: Env = process.env) => join(bridgeHome(env), "t3-auth.json");

export function readAuth(env: Env = process.env): T3Auth | undefined {
  const path = authPath(env);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as T3Auth;
}

export function writeAuth(auth: T3Auth, env: Env = process.env): void {
  writeFileAtomic(authPath(env), `${JSON.stringify(auth, null, 2)}\n`, 0o600);
}

export function deleteAuth(env: Env = process.env): void {
  rmSync(authPath(env), { force: true });
}

/** The access token was rejected: T3 needs a new sign-in. */
export class AuthRequired extends BridgeError {}

export class McpError extends BridgeError {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** Extract the JSON-RPC message with `id` from a JSON or server-sent-events response body. */
function parseRpcBody(body: string, contentType: string, id: number): Record<string, unknown> {
  const candidates: unknown[] = [];
  if (contentType.includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data === "") continue;
      try {
        candidates.push(JSON.parse(data));
      } catch {
        // Ignore keep-alive or partial blocks.
      }
    }
  } else {
    candidates.push(JSON.parse(body));
  }
  for (const candidate of candidates.flat()) {
    if (candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === id) {
      return candidate as Record<string, unknown>;
    }
  }
  throw new McpError(-32603, "T3 returned no JSON-RPC response for the request");
}

export class McpClient {
  private nextId = 1;
  readonly t3Url: string;
  private readonly token: string;

  constructor(t3Url: string, token: string) {
    this.t3Url = t3Url;
    this.token = token;
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const body = {
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
          "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS_EXTENSION]: {} } },
        },
      },
    };
    let response: Response;
    try {
      response = await fetch(`${trimSlash(this.t3Url)}/mcp`, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.token}`,
          "Mcp-Method": method,
          "Mcp-Protocol-Version": PROTOCOL_VERSION,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new BridgeError(`cannot reach T3 at ${this.t3Url}: ${(error as Error).message}`);
    }
    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new AuthRequired(`T3 rejected t3-bridge's access (HTTP ${response.status}). Run "t3-bridge connect" again.`);
    }
    if (!response.ok) throw new BridgeError(`T3 answered HTTP ${response.status} to ${method}: ${text.slice(0, 300)}`);
    const message = parseRpcBody(text, response.headers.get("content-type") ?? "", id);
    if (message.error) {
      const error = message.error as { code?: number; message?: string };
      throw new McpError(error.code ?? -32603, `T3 ${method} failed: ${error.message ?? "unknown error"}`);
    }
    return (message.result ?? {}) as Record<string, unknown>;
  }
}

export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string | null;
}

export interface PollResult {
  events: EventOccurrence[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export async function pollEvents(client: McpClient, name: string, cursor: string | null, args: Record<string, unknown>): Promise<PollResult> {
  const result = await client.request("events/poll", { name, cursor, arguments: args });
  return {
    events: Array.isArray(result.events) ? (result.events as EventOccurrence[]) : [],
    cursor: typeof result.cursor === "string" ? result.cursor : null,
    truncated: result.truncated === true,
    hasMore: result.hasMore === true,
    nextPollMs: typeof result.nextPollMs === "number" ? result.nextPollMs : 5_000,
  };
}

/** Map a T3 milestone to the t3-bridge moment and event its hooks receive. */
export function toMoment(occurrence: EventOccurrence): { moment: string; event: Record<string, unknown> } | undefined {
  const data = occurrence.data ?? {};
  const common = {
    threadId: data.threadId ?? null,
    projectId: data.projectId ?? null,
    parentThreadId: data.parentThreadId ?? null,
    isSubagentChild: data.isSubagentChild === true,
    occurredAt: data.occurredAt ?? occurrence.timestamp,
    t3EventId: occurrence.eventId,
  };
  if (occurrence.name === "thread.run_settled") {
    return { moment: "run.finished", event: { ...common, runId: data.runId ?? null, outcome: data.outcome ?? null } };
  }
  if (occurrence.name === "thread.needs_input") {
    return { moment: "input.needed", event: { ...common, requestId: data.requestId ?? null, kind: data.kind ?? null } };
  }
  return undefined;
}

/** T3 milestone names t3-bridge subscribes to, and the moment each becomes. */
export const SUBSCRIPTIONS: Record<string, string> = {
  "thread.run_settled": "run.finished",
  "thread.needs_input": "input.needed",
};

const base64url = (buffer: Buffer) => buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function getJson(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new BridgeError(`${url} answered HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export interface ConnectOptions {
  t3Url: string;
  /** Address of T3 as your browser reaches it, when it differs from `t3Url`. */
  browserUrl?: string;
  port?: number;
  print: (line: string) => void;
  /** Lines pasted by the user; the first one that is a callback URL is used. */
  input?: NodeJS.ReadableStream;
  /** Visit the authorization URL automatically (used by tests). */
  approve?: (authorizationUrl: string) => Promise<void>;
  env?: Env;
}

/**
 * Sign t3-bridge in to T3's outside MCP with OAuth (dynamic client registration, PKCE).
 * The owner approves the request once in T3; the access token is stored in $T3_BRIDGE_HOME/t3-auth.json (mode 600).
 */
export async function connect(options: ConnectOptions): Promise<T3Auth> {
  const env = options.env ?? process.env;
  const t3Url = trimSlash(options.t3Url);
  const resourceMeta = await getJson(`${t3Url}/.well-known/oauth-protected-resource/mcp`);
  const serverMeta = await getJson(`${t3Url}/.well-known/oauth-authorization-server`);
  const resource = typeof resourceMeta.resource === "string" ? resourceMeta.resource : `${t3Url}/mcp`;
  const endpoint = (key: string) => {
    const value = serverMeta[key];
    if (typeof value !== "string") throw new BridgeError(`T3 does not advertise ${key}`);
    // Always talk to T3 through t3Url, whatever host name it advertises.
    const url = new URL(value);
    return `${t3Url}${url.pathname}`;
  };

  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(16));

  let deliver!: (url: string) => void;
  const callbackUrl = new Promise<string>((resolve) => {
    deliver = resolve;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("t3-bridge is connected to T3. You can close this tab.\n");
    deliver(url.toString());
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let reader: ReturnType<typeof createInterface> | undefined;

  try {
    const registration = await fetch(endpoint("registration_endpoint"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "t3-bridge",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!registration.ok) throw new BridgeError(`T3 refused the client registration (HTTP ${registration.status})`);
    const clientId = String(((await registration.json()) as { client_id?: unknown }).client_id ?? "");
    if (clientId === "") throw new BridgeError("T3 returned no client_id");

    const authorize = new URL(endpoint("authorization_endpoint"));
    const browserBase = options.browserUrl ? trimSlash(options.browserUrl) : t3Url;
    const authorizationUrl = new URL(`${browserBase}${authorize.pathname}`);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "orchestration:read",
      state,
      resource,
    })) {
      authorizationUrl.searchParams.set(key, value);
    }

    options.print("Open this link in a browser where you are signed in to T3, and approve t3-bridge:");
    options.print("");
    options.print(`  ${authorizationUrl.toString()}`);
    options.print("");
    options.print("After you approve, the browser goes to a 127.0.0.1 address. If that page does not load");
    options.print("(T3 runs on another machine), copy the full address from the browser bar and paste it here.");

    if (options.input) {
      reader = createInterface({ input: options.input });
      reader.on("line", (line) => {
        if (line.trim().includes("/callback")) deliver(line.trim());
      });
    }
    if (options.approve) void options.approve(authorizationUrl.toString());

    const returned = new URL(await callbackUrl);
    if (returned.searchParams.get("error")) {
      throw new BridgeError(`T3 did not approve: ${returned.searchParams.get("error_description") ?? returned.searchParams.get("error")}`);
    }
    if (returned.searchParams.get("state") !== state) throw new BridgeError("the returned address does not belong to this sign-in (state mismatch)");
    const code = returned.searchParams.get("code");
    if (!code) throw new BridgeError("the returned address has no authorization code");

    const tokenResponse = await fetch(endpoint("token_endpoint"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }).toString(),
    });
    const token = (await tokenResponse.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!tokenResponse.ok || !token.access_token) {
      throw new BridgeError(`T3 did not issue a token (HTTP ${tokenResponse.status}${token.error ? `: ${token.error}` : ""})`);
    }
    const now = new Date();
    const auth: T3Auth = {
      t3Url,
      clientId,
      redirectUri,
      accessToken: token.access_token,
      obtainedAt: now.toISOString(),
      ...(typeof token.expires_in === "number" ? { expiresAt: new Date(now.getTime() + token.expires_in * 1000).toISOString() } : {}),
    };
    writeAuth(auth, env);
    return auth;
  } finally {
    reader?.close();
    server.closeAllConnections();
    server.close();
  }
}

/** Best effort: ask T3 to revoke the token, then forget it locally. */
export async function disconnect(env: Env = process.env): Promise<boolean> {
  const auth = readAuth(env);
  if (!auth) return false;
  try {
    const meta = await getJson(`${auth.t3Url}/.well-known/oauth-authorization-server`);
    if (typeof meta.revocation_endpoint === "string") {
      await fetch(`${auth.t3Url}${new URL(meta.revocation_endpoint).pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: auth.accessToken, client_id: auth.clientId }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    }
  } catch {
    // T3 may be offline; the local copy is removed anyway.
  }
  deleteAuth(env);
  return true;
}
