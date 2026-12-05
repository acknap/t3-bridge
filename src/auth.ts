import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { atomicWrite } from './home.js';
import { authFile, endpoint, jsonResponse } from './mcp.js';
import { string } from './manifest.js';

async function request(url: string, init?: RequestInit) {
  endpoint(url);
  return jsonResponse(await fetch(url, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
  }));
}

export async function authorize(resource: string) {
  // The documented protected resource is /mcp, with OAuth discovery on the same origin.
  const protectedResource = await request(new URL('/.well-known/oauth-protected-resource/mcp', resource).href);
  if (protectedResource.resource !== resource || !Array.isArray(protectedResource.authorization_servers)) {
    throw new Error('Invalid T3 protected resource metadata');
  }
  const issuer = new URL(string(protectedResource.authorization_servers[0], 'OAuth issuer'));
  if (issuer.pathname !== '/' || issuer.search || issuer.hash) throw new Error('Expected a root OAuth issuer');
  const metadata = await request(new URL('/.well-known/oauth-authorization-server', issuer).href);
  if (new URL(string(metadata.issuer, 'OAuth metadata issuer')).href !== issuer.href) {
    throw new Error('OAuth issuer mismatch');
  }

  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const callback = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid callback');
      return;
    }
    const callbackIssuer = url.searchParams.get('iss');
    if (callbackIssuer && callbackIssuer !== metadata.issuer) {
      res.writeHead(400).end('Invalid issuer');
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      res.writeHead(400).end('T3 authorization was declined or failed.');
      reject(new Error('T3 authorization did not return a code'));
      return;
    }
    res.end('Authorization received. You can close this tab and return to the terminal.');
    resolve(code);
  });
  await new Promise<void>((ready, fail) => {
    callback.once('error', fail);
    callback.listen(0, '127.0.0.1', () => ready());
  });

  try {
    const redirect = `http://127.0.0.1:${(callback.address() as AddressInfo).port}/callback`;
    const registration = await request(string(metadata.registration_endpoint, 'OAuth registration endpoint'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 't3-bridge',
        redirect_uris: [redirect],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'orchestration:read',
      }),
    });
    const clientId = string(registration.client_id, 'OAuth client id');
    const approval = new URL(endpoint(string(metadata.authorization_endpoint, 'OAuth authorization endpoint')));
    for (const [key, value] of Object.entries({
      response_type: 'code', client_id: clientId, redirect_uri: redirect, state,
      code_challenge: challenge, code_challenge_method: 'S256', resource,
      scope: 'orchestration:read',
    })) approval.searchParams.set(key, value);
    console.log(`Open this URL in a browser on this machine and approve T3 event access:\n${approval}`);
    const timer = setTimeout(() => reject(new Error('OAuth approval timed out')), 300_000);
    const code = await promise.finally(() => clearTimeout(timer));
    const tokens = await request(string(metadata.token_endpoint, 'OAuth token endpoint'), {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect,
        code, code_verifier: verifier, resource,
      }),
    });
    await atomicWrite(authFile, JSON.stringify({
      resource, token: string(tokens.access_token, 'OAuth access token'),
    }) + '\n');
    console.log('T3 event access saved.');
  } finally {
    callback.close();
  }
}
