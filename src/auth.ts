import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { atomicJson, inspect, json, record } from "./files.js";
import { home } from "./state.js";

const tokenFile = join(home, "mcp.json");

export function endpoint(input: string): URL {
  const url = new URL(input);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) {
    throw new Error("T3 URL must be HTTPS or loopback HTTP, without credentials, query or fragment");
  }
  if (url.pathname === "/") url.pathname = "/mcp";
  return url;
}

export function credential(url: URL): string | undefined {
  if (process.env.T3_BRIDGE_MCP_TOKEN) return process.env.T3_BRIDGE_MCP_TOKEN;
  if (!inspect(tokenFile)) return;
  const value = json(tokenFile);
  if (!record(value) || typeof value.endpoint !== "string" || typeof value.token !== "string") {
    throw new Error(tokenFile + ": invalid MCP credential");
  }
  if (value.endpoint === url.href) return value.token;
}

async function resource(url: URL, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(url.pathname + " returned HTTP " + response.status);
  const data: unknown = await response.json();
  if (!record(data)) throw new Error(url.pathname + " returned an invalid object");
  return data;
}

export async function authorize(url: URL, port: number) {
  if (!inspect(join(home, "ledger.json"))) throw new Error("Run t3-bridge install first");
  const metadata = await resource(new URL("/.well-known/oauth-authorization-server", url));
  const oauth = (key: string) => {
    if (typeof metadata[key] !== "string") throw new Error("Missing OAuth metadata " + key);
    const target = new URL(metadata[key]);
    if (target.origin !== url.origin || target.username || target.password) throw new Error("Unexpected OAuth endpoint " + key);
    return target;
  };
  const registration = oauth("registration_endpoint");
  const authorization = oauth("authorization_endpoint");
  const exchange = oauth("token_endpoint");
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const server = createServer();
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No OAuth callback address");
    const callback = "http://127.0.0.1:" + address.port + "/callback";
    const registrationResult = await resource(registration, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "t3-bridge",
        redirect_uris: [callback],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const clientId = registrationResult.client_id;
    if (typeof clientId !== "string") throw new Error("OAuth registration returned no client_id");
    authorization.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: callback, state,
      code_challenge: challenge, code_challenge_method: "S256", scope: "orchestration:read", resource: url.href,
    }).toString();

    const code = await new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
      };
      const cancel = () => {
        cleanup();
        reject(new Error("MCP sign-in cancelled or timed out"));
      };
      const timer = setTimeout(cancel, 300_000);
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      server.on("request", (request, response) => {
        const callbackRequest = new URL(request.url ?? "/", callback);
        if (request.method !== "GET" || callbackRequest.pathname !== "/callback" ||
            callbackRequest.searchParams.get("state") !== state ||
            (callbackRequest.searchParams.has("iss") && callbackRequest.searchParams.get("iss") !== url.origin)) {
          response.writeHead(400).end("Invalid callback.");
          return;
        }
        cleanup();
        const value = callbackRequest.searchParams.get("code");
        if (!value) {
          response.writeHead(400).end("Authorization declined.");
          reject(new Error("T3 MCP authorization was declined"));
          return;
        }
        response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
          .end("Authorization received. Return to your terminal.");
        resolve(value);
      });
      console.log("Open this URL in your browser and approve read-only T3 MCP access:\n" + authorization.href);
    });

    const result = await resource(exchange, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, redirect_uri: callback,
        code, code_verifier: verifier, resource: url.href,
      }),
    });
    if (typeof result.access_token !== "string" || result.token_type?.toString().toLowerCase() !== "bearer") {
      throw new Error("OAuth exchange did not return a bearer token");
    }
    atomicJson(tokenFile, { endpoint: url.href, token: result.access_token });
    console.log("Saved the MCP credential for " + url.href);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
