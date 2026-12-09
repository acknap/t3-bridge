// This machine's T3: session tokens from its CLI and its WebSocket RPC. Nothing of T3's answers is printed or logged
// beyond what a caller picks out: answers and URLs can hold private account information.
import { spawnSync } from "node:child_process";

const TOKEN_TIMEOUT_MS = 20_000;

/** A short-lived T3 session token with `scopes`, from `t3 auth session issue`. */
export function sessionToken(scopes) {
  const result = spawnSync("t3", ["auth", "session", "issue", ...scopes.flatMap(scope => ["--scope", scope]), "--ttl", "5m", "--token-only"], {
    stdio: ["ignore", "pipe", "pipe"], timeout: TOKEN_TIMEOUT_MS, encoding: "utf8",
  });
  const token = result.status === 0 ? result.stdout.trim() : "";
  if (!token || /\s/.test(token)) {
    throw new Error("t3 auth session issue did not give a session token" + (result.error ? " (" + result.error.message + ")" : "") + "; check that the t3 CLI is on PATH and T3 runs");
  }
  return token;
}

function within(ms, promise) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("T3 did not answer in time")), Math.max(0, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Sends `requests` ([tag, payload] pairs) over one RPC connection to T3 on 127.0.0.1:`port`, in order, under a session
 * token with `scopes`. Returns one result per request: {ok: true, value} or {ok: false, error: tag}. Throws when T3
 * cannot be reached; a request T3 did not answer in time ends the batch as {ok: false, error: "NoAnswer"}.
 */
export async function rpc(port, scopes, requests, timeoutMs = 20_000) {
  const origin = "http://127.0.0.1:" + port;
  const deadline = Date.now() + timeoutMs;
  const left = () => deadline - Date.now();
  const bearer = sessionToken(scopes);
  let response;
  try {
    response = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
      method: "POST", headers: { Authorization: "Bearer " + bearer }, redirect: "error", signal: AbortSignal.timeout(Math.max(1, left())),
    });
  } catch {
    throw new Error("T3 at 127.0.0.1:" + port + " cannot be reached; check that T3 runs and the plugin config t3Port names its port");
  }
  if (!response.ok) throw new Error("T3 at 127.0.0.1:" + port + " refused the session token (HTTP " + response.status + ")");
  const { ticket } = await within(left(), response.json());
  const url = new URL("/ws", origin);
  url.protocol = "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  const socket = new WebSocket(url);
  const pending = new Map();
  const closed = new Promise((_, reject) => { socket.onerror = socket.onclose = () => reject(new Error("T3 closed the RPC connection")); });
  closed.catch(() => {});
  socket.onmessage = ({ data }) => {
    let reply;
    try { reply = JSON.parse(data); } catch { return; }
    if (reply?._tag === "Exit" && pending.has(reply.requestId)) pending.get(reply.requestId)(reply.exit);
  };
  try {
    await within(left(), Promise.race([new Promise(resolve => { socket.onopen = resolve; }), closed]));
    const results = [];
    for (const [index, [tag, payload]] of requests.entries()) {
      const id = String(index + 1);
      const replied = new Promise(resolve => pending.set(id, resolve));
      let exit;
      try {
        socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
        exit = await within(left(), Promise.race([replied, closed]));
      } catch {
        results.push({ ok: false, error: "NoAnswer" });
        break;
      } finally {
        pending.delete(id);
      }
      if (exit?._tag === "Success") results.push({ ok: true, value: exit.value });
      else {
        const tag = exit?.cause?.error?._tag ?? exit?.cause?._tag;
        results.push({ ok: false, error: typeof tag === "string" && /^[A-Za-z0-9]{1,80}$/.test(tag) ? tag : "Failure" });
      }
    }
    while (results.length < requests.length) results.push({ ok: false, error: "NotSent" });
    return results;
  } finally {
    socket.close();
  }
}

/** T3's provider rows from server.getConfig: [{instanceId, driver, enabled, installed, status, models}]. */
export async function providerRows(port, timeoutMs) {
  const [result] = await rpc(port, ["orchestration:read"], [["server.getConfig", {}]], timeoutMs);
  if (!result.ok) throw new Error("T3's server.getConfig failed (" + result.error + ")");
  const rows = result.value?.providers;
  if (!Array.isArray(rows)) throw new Error("T3's server.getConfig gave no provider list");
  return rows.filter(row => row && typeof row === "object" && typeof row.instanceId === "string");
}

/** The model slugs a provider row lists. */
export function rowModels(row) {
  return (Array.isArray(row?.models) ? row.models : []).map(model => typeof model === "string" ? model : model?.slug).filter(slug => typeof slug === "string");
}
