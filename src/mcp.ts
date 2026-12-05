import { join } from 'node:path';
import { home, readOptional } from './home.js';
import { object, string } from './manifest.js';

export const protocolVersion = '2026-07-28';
export const authFile = join(home, 'mcp-auth.json');

export function endpoint(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('T3 URL must omit credentials, query and fragment');
  }
  if (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('T3 MCP needs HTTPS or loopback HTTP');
  }
  if (url.pathname === '/') url.pathname = '/mcp';
  return url.href;
}

export async function savedToken(resource: string) {
  const raw = await readOptional(authFile);
  if (!raw) return undefined;
  const data = object(JSON.parse(raw.toString()), 'saved MCP credentials');
  return data.resource === resource ? string(data.token, 'MCP access token') : undefined;
}

export async function jsonResponse(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from ${new URL(response.url).pathname}`);
  }
  return object(await response.json(), 'HTTP response');
}
