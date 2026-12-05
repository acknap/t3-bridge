import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { bridgeHome, readJson, writeJsonAtomic } from "./home.ts";

const run = promisify(execFile);

const PROTOCOL = "2026-07-28";
const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** T3 event names and the t3-bridge moments they become. */
export const T3_EVENTS = {
  "thread.run_settled": "run.finished",
  "thread.needs_input": "input.needed",
} as const;
export type T3EventName = keyof typeof T3_EVENTS;

export interface T3Connection {
  /** Base URL of the T3 server, for example http://127.0.0.1:3773 */
  url: string;
  /** The `t3` command used to issue a session token. */
  t3Bin: string;
  /** Passed to `t3 ... --base-dir` when set. */
  baseDir?: string;
}

export function connectionFromEnv(env: NodeJS.ProcessEnv = process.env, url?: string): T3Connection {
  return {
    url: (url ?? env.T3_BRIDGE_T3_URL ?? "http://127.0.0.1:3773").replace(/\/+$/, ""),
    t3Bin: env.T3_BRIDGE_T3_BIN ?? "t3",
    baseDir: env.T3_BRIDGE_T3_BASE_DIR || undefined,
  };
}

/** Issues a bearer token with the documented `t3 auth session issue` command. */
export async function issueToken(connection: T3Connection): Promise<string> {
  const args = ["auth", "session", "issue", "--token-only", "--ttl", "30d", "--label", "t3-bridge"];
  if (connection.baseDir) args.push("--base-dir", connection.baseDir);
  const { stdout } = await run(connection.t3Bin, args, { encoding: "utf8" });
  const token = stdout.trim();
  if (!token) throw new Error(`${connection.t3Bin} auth session issue printed no token`);
  return token;
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Reads a JSON-RPC response that arrives either as JSON or as server-sent events. */
function parseBody(contentType: string, text: string, id: number): any {
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const message = JSON.parse(line.slice(5).trim());
        if (message && message.id === id) return message;
      } catch {
        // Not a JSON payload; keep looking.
      }
    }
    throw new Error("no JSON-RPC response in the event stream");
  }
  return JSON.parse(text);
}

export class T3Events {
  private token: string | undefined;
  private nextId = 1;
  private readonly connection: T3Connection;
  private readonly fetchImpl: typeof fetch;
  constructor(connection: T3Connection, fetchImpl: typeof fetch = fetch) {
    this.connection = connection;
    this.fetchImpl = fetchImpl;
  }

  private async post(method: string, params: Record<string, unknown>): Promise<any> {
    this.token ??= await issueToken(this.connection);
    const id = this.nextId++;
    const response = await this.fetchImpl(`${this.connection.url}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${this.token}`,
        "mcp-method": method,
        "mcp-protocol-version": PROTOCOL,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientCapabilities": { extensions: { [EVENTS_EXTENSION]: {} } },
            "io.modelcontextprotocol/clientInfo": { name: "t3-bridge", version: "0.1.0" },
          },
        },
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new HttpError(response.status, `${method}: HTTP ${response.status} ${text.slice(0, 300)}`);
    const message = parseBody(response.headers.get("content-type") ?? "", text, id);
    if (message.error) throw new Error(`${method}: ${message.error.message ?? JSON.stringify(message.error)}`);
    return message.result;
  }

  /** Calls the method; on HTTP 401 it issues a fresh token once and retries. */
  async call(method: string, params: Record<string, unknown>): Promise<any> {
    try {
      return await this.post(method, params);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        this.token = undefined;
        return this.post(method, params);
      }
      throw error;
    }
  }

  list(): Promise<any> {
    return this.call("events/list", {});
  }

  poll(name: T3EventName, cursor: string | null): Promise<{ events: any[]; cursor: string; hasMore?: boolean; nextPollMs?: number }> {
    return this.call("events/poll", { name, cursor, maxEvents: 100 });
  }
}

/** Turns a T3 event occurrence into the event a t3-bridge hook receives. */
export function toHookEvent(name: T3EventName, occurrence: any): Record<string, unknown> {
  const data = occurrence?.data ?? {};
  const common = {
    eventId: occurrence?.eventId ?? data.id ?? null,
    occurredAt: data.occurredAt ?? occurrence?.timestamp ?? null,
    threadId: data.threadId ?? null,
    projectId: data.projectId ?? null,
  };
  if (name === "thread.run_settled") return { ...common, runId: data.runId ?? null, outcome: data.outcome ?? null };
  return { ...common, requestId: data.requestId ?? null, kind: data.kind ?? null };
}

type Cursors = Partial<Record<T3EventName, string | null>>;

function cursorPath(env: NodeJS.ProcessEnv): string {
  return join(bridgeHome(env), "cursor.json");
}

export function loadCursors(env: NodeJS.ProcessEnv = process.env): Cursors {
  const path = cursorPath(env);
  return existsSync(path) ? readJson<Cursors>(path) : {};
}

export function saveCursors(cursors: Cursors, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(cursorPath(env), cursors);
}

/**
 * Polls one round for every T3 event name, delivers new events, and stores the cursors.
 * Returns the suggested wait before the next round.
 */
export async function pollOnce(
  client: T3Events,
  deliver: (moment: string, event: Record<string, unknown>) => Promise<unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const cursors = loadCursors(env);
  let wait = 2000;
  for (const name of Object.keys(T3_EVENTS) as T3EventName[]) {
    let more = true;
    while (more) {
      const page = await client.poll(name, cursors[name] ?? null);
      for (const occurrence of page.events ?? []) await deliver(T3_EVENTS[name], toHookEvent(name, occurrence));
      cursors[name] = page.cursor ?? cursors[name] ?? null;
      saveCursors(cursors, env);
      more = page.hasMore === true && (page.events?.length ?? 0) > 0;
      if (typeof page.nextPollMs === "number") wait = Math.min(wait, page.nextPollMs);
    }
  }
  return Math.min(Math.max(wait, 500), 30_000);
}
