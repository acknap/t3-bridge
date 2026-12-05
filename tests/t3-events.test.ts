import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../src/serve.ts";
import { McpClient, AuthRequired, connect, pollEvents, readAuth, toMoment, writeAuth } from "../src/t3.ts";
import { ROOT, cli, cliAsync, sandbox } from "./helpers.ts";

async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const settled = (id: string, outcome: string) => ({
  eventId: `evt-${id}`,
  name: "thread.run_settled",
  timestamp: "2026-12-05T10:00:00.000Z",
  cursor: `c-${id}`,
  data: {
    type: "thread.run_settled",
    id: `m-${id}`,
    occurredAt: "2026-12-05T10:00:00.000Z",
    projectId: "project-1",
    threadId: `thread-${id}`,
    parentThreadId: null,
    actor: { type: "agent" },
    isSubagentChild: false,
    runId: `run-${id}`,
    outcome,
  },
});

/** A stand-in for T3's /mcp events endpoint: checks the documented headers and serves queued events. */
async function fakeT3(token: string, queue: Record<string, unknown[]>, seen: Record<string, unknown>[]) {
  return listen(async (req, res) => {
    const text = await body(req);
    if (req.url !== "/mcp" || req.method !== "POST") return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end('{"error":"invalid_mcp_credential"}');
    const message = JSON.parse(text);
    seen.push({ headers: req.headers, message });
    assert.equal(req.headers["mcp-method"], message.method);
    assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
    assert.ok(String(req.headers.accept).includes("text/event-stream"));
    assert.ok(message.params._meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/events"]);
    const name = message.params.name as string;
    const events = (queue[name] ?? []).splice(0);
    const result = { events, cursor: events.length ? (events.at(-1) as any).cursor : (message.params.cursor ?? null), truncated: false, hasMore: false, nextPollMs: 1000 };
    if (name === "thread.needs_input") {
      // Answer as server-sent events, as Streamable HTTP may.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
}

test("T3 milestones map to run.finished and input.needed", () => {
  const mapped = toMoment(settled("1", "failed") as any);
  assert.equal(mapped?.moment, "run.finished");
  assert.equal(mapped?.event.threadId, "thread-1");
  assert.equal(mapped?.event.outcome, "failed");
  assert.equal(mapped?.event.runId, "run-1");
  const input = toMoment({ eventId: "e", name: "thread.needs_input", timestamp: "t", data: { threadId: "t2", requestId: "r", kind: "approval" } });
  assert.equal(input?.moment, "input.needed");
  assert.equal(input?.event.kind, "approval");
  assert.equal(toMoment({ eventId: "e", name: "pr.watch_wake", timestamp: "t", data: {} }), undefined);
});

test("pollEvents sends the documented MCP request and parses JSON and event-stream answers; 401 asks for a new sign-in", async () => {
  const seen: Record<string, unknown>[] = [];
  const t3 = await fakeT3("tok", { "thread.run_settled": [settled("1", "completed")] }, seen);
  try {
    const client = new McpClient(t3.url, "tok");
    const result = await pollEvents(client, "thread.run_settled", null, { includeSubagentChildren: true });
    assert.equal(result.events.length, 1);
    assert.equal(result.cursor, "c-1");
    const sse = await pollEvents(client, "thread.needs_input", null, {});
    assert.deepEqual(sse.events, []);
    const message = (seen[0] as any).message;
    assert.equal(message.method, "events/poll");
    assert.deepEqual(message.params.arguments, { includeSubagentChildren: true });
    await assert.rejects(pollEvents(new McpClient(t3.url, "wrong"), "thread.run_settled", null, {}), AuthRequired);
  } finally {
    await t3.close();
  }
});

test("serve delivers a finished T3 run to the journal example within seconds and saves the cursor (criteria 5, 6 at unit level)", async () => {
  const { env, bridgeHome } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  assert.equal(cli(["enable", join(ROOT, "examples", "journal")], { env }).status, 0);
  const seen: Record<string, unknown>[] = [];
  const queue = { "thread.run_settled": [settled("1", "completed"), settled("2", "interrupted")] };
  const t3 = await fakeT3("tok", queue, seen);
  writeAuth({ t3Url: t3.url, clientId: "c", redirectUri: "r", accessToken: "tok", obtainedAt: new Date().toISOString() }, env);
  const controller = new AbortController();
  const logs: string[] = [];
  const running = serve({ env, signal: controller.signal, log: (line) => logs.push(line), tickMs: 50 });
  try {
    const journal = join(bridgeHome, "data", "journal", "journal.tsv");
    const deadline = Date.now() + 10_000;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      try {
        lines = readFileSync(journal, "utf8").trim().split("\n");
      } catch {
        lines = [];
      }
      if (lines.length >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(lines.length, 2, `journal lines: ${lines.join(" | ")}; logs: ${logs.join(" | ")}`);
    assert.match(lines[0]!, /\tthread-1\tcompleted$/);
    assert.match(lines[1]!, /\tthread-2\tinterrupted$/);
    const cursors = JSON.parse(readFileSync(join(bridgeHome, "cursor.json"), "utf8"));
    assert.equal(cursors["thread.run_settled"], "c-2");
    const shown = cli(["call", "journal.show"], { env });
    assert.match(shown.stdout, /thread-2\tinterrupted/);
  } finally {
    controller.abort();
    await running;
    await t3.close();
  }
});

test("connect signs in with OAuth, PKCE and state, and stores the token with mode 600", async () => {
  const { env } = sandbox();
  assert.equal(cli(["install"], { env }).status, 0);
  let challenge = "";
  let registeredRedirect = "";
  const oauth = await listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const base = `http://127.0.0.1:${(req.socket.localPort as number)}`;
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return json({ resource: `${base}/mcp` });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({
        authorization_endpoint: `${base}/oauth/mcp/authorize`,
        token_endpoint: `${base}/oauth/mcp/token`,
        registration_endpoint: `${base}/oauth/mcp/register`,
        revocation_endpoint: `${base}/oauth/mcp/revoke`,
      });
    }
    if (url.pathname === "/oauth/mcp/register") {
      const reg = JSON.parse(await body(req));
      registeredRedirect = reg.redirect_uris[0];
      assert.equal(reg.token_endpoint_auth_method, "none");
      return json({ client_id: "client-1", redirect_uris: reg.redirect_uris });
    }
    if (url.pathname === "/oauth/mcp/authorize") {
      // T3 would show an approval page; the test approves at once.
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(url.searchParams.get("client_id"), "client-1");
      challenge = url.searchParams.get("code_challenge") ?? "";
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "code-1");
      back.searchParams.set("state", url.searchParams.get("state")!);
      res.writeHead(302, { Location: back.toString() });
      return void res.end();
    }
    if (url.pathname === "/oauth/mcp/token") {
      const form = new URLSearchParams(await body(req));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "code-1");
      assert.equal(form.get("redirect_uri"), registeredRedirect);
      const verifier = form.get("code_verifier") ?? "";
      const expected = createHash("sha256").update(verifier).digest("base64url");
      if (expected !== challenge) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: "access-1", token_type: "Bearer", expires_in: 3600 });
    }
    if (url.pathname === "/oauth/mcp/revoke") return void res.writeHead(200).end();
    res.writeHead(404).end();
  });
  try {
    const lines: string[] = [];
    const auth = await connect({
      t3Url: oauth.url,
      print: (line) => lines.push(line),
      env,
      approve: async (authorizationUrl) => {
        await fetch(authorizationUrl, { redirect: "follow" });
      },
    });
    assert.equal(auth.accessToken, "access-1");
    assert.ok(auth.expiresAt);
    assert.ok(lines.some((line) => line.includes("/oauth/mcp/authorize?")));
    assert.equal(readAuth(env)?.accessToken, "access-1");
    assert.equal(statSync(join(env.T3_BRIDGE_HOME!, "t3-auth.json")).mode & 0o777, 0o600);
    assert.match(cli(["list"], { env }).stdout, /T3 events: connected/);
    // Async: the fake T3 runs in this process and must keep serving while the CLI revokes the token.
    assert.equal((await cliAsync(["disconnect"], { env })).status, 0);
    assert.equal(readAuth(env), undefined);
  } finally {
    await oauth.close();
  }
});
