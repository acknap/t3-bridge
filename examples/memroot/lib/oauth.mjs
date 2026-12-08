// OAuth 2.1 for memroot's MCP server: dynamic client registration, authorization code with
// PKCE S256, and refresh tokens. Tokens are stored, never printed.
import { createHash, randomBytes } from "node:crypto";
import { loginRequired, reason, send } from "./http.mjs";

export const SCOPE = "memory.read memory.write";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** memroot's endpoints under a base address: https, or plain http on loopback for tests. */
export function endpoints(baseUrl) {
  let url;
  try { url = new URL(baseUrl); }
  catch { throw new Error("Invalid memroot baseUrl " + JSON.stringify(baseUrl)); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error("memroot baseUrl must use https (plain http only on 127.0.0.1): " + baseUrl);
  }
  const issuer = url.origin;
  return {
    issuer,
    mcp: issuer + "/mcp",
    register: issuer + "/oauth/register",
    authorize: issuer + "/authorize",
    token: issuer + "/oauth/token",
  };
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** The stored client for this server and redirect address, registered if there is none yet. */
export async function client(ep, store, redirectUri, until) {
  const saved = store.read("client");
  if (saved && saved.base_url === ep.issuer && saved.redirect_uri === redirectUri && saved.client_id) return saved;
  const response = await send(ep.register, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "t3-bridge memroot plugin",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    }),
  }, until);
  if (!response.ok) throw new Error("memroot refused the client registration: " + await reason(response));
  const body = await response.json();
  if (typeof body.client_id !== "string") throw new Error("memroot's client registration returned no client_id");
  const registered = { base_url: ep.issuer, redirect_uri: redirectUri, client_id: body.client_id };
  store.write("client", registered);
  return registered;
}

export function authorizationUrl(ep, registered, challenge, state) {
  const url = new URL(ep.authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: registered.redirect_uri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: ep.mcp,
  }).toString();
  return url.href;
}

async function grant(ep, form, until) {
  const response = await send(ep.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ ...form, resource: ep.mcp }).toString(),
  }, until);
  if (!response.ok) return { refused: response.status < 500, message: await reason(response) };
  const body = await response.json();
  if (typeof body.access_token !== "string") return { refused: false, message: "the token answer has no access_token" };
  return { body };
}

function record(ep, body, previous = {}) {
  return {
    base_url: ep.issuer,
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === "string" ? body.refresh_token : previous.refresh_token,
    token_type: body.token_type ?? "Bearer",
    scope: body.scope ?? previous.scope ?? SCOPE,
    expires_at: typeof body.expires_in === "number" ? Date.now() + body.expires_in * 1000 : undefined,
  };
}

export async function exchangeCode(ep, store, registered, code, verifier, until) {
  const result = await grant(ep, {
    grant_type: "authorization_code",
    code,
    redirect_uri: registered.redirect_uri,
    client_id: registered.client_id,
    code_verifier: verifier,
  }, until);
  if (!result.body) throw new Error("memroot did not issue tokens: " + result.message);
  const tokens = record(ep, result.body);
  store.write("tokens", tokens);
  return tokens;
}

/** Access tokens for one command: refreshed when expired, and at most once per command. */
export class Session {
  constructor(ep, store, until) {
    this.ep = ep;
    this.store = store;
    this.until = until;
    this.refreshed = false;
  }

  tokens() {
    const tokens = this.store.read("tokens");
    if (!tokens || tokens.base_url !== this.ep.issuer || typeof tokens.access_token !== "string") {
      throw loginRequired("Not logged in to memroot");
    }
    return tokens;
  }

  async accessToken() {
    const tokens = this.tokens();
    if (typeof tokens.expires_at === "number" && Date.now() >= tokens.expires_at - 30000 && !this.refreshed) {
      return (await this.refresh()).access_token;
    }
    return tokens.access_token;
  }

  get canRefresh() {
    return !this.refreshed;
  }

  async refresh() {
    if (this.refreshed) throw loginRequired("memroot did not accept the refreshed login");
    this.refreshed = true;
    const tokens = this.tokens();
    const registered = this.store.read("client");
    if (!tokens.refresh_token || !registered || registered.base_url !== this.ep.issuer) {
      throw loginRequired("The memroot login expired");
    }
    const result = await grant(this.ep, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: registered.client_id,
    }, this.until);
    if (result.refused) throw loginRequired("The memroot login expired and could not be renewed (" + result.message + ")");
    if (!result.body) throw new Error("memroot could not renew the login: " + result.message);
    const next = record(this.ep, result.body, tokens);
    this.store.write("tokens", next);
    return next;
  }
}
