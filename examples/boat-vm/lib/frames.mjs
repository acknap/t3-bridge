// What the wrapper hands the VM in place of T3's MCP endpoint. T3 gives each provider process its MCP endpoint
// http://127.0.0.1:<t3Port>/mcp and an `Authorization: Bearer <token>` header inside its stdin frames (JSON lines). Any
// JSON object whose `url` is that endpoint gets the run's relay URL on the VM, and its bearer token is replaced by an
// opaque credential of this process, which the relay maps back to T3's token. Every frame then passes a final check:
// one that still holds a known T3 token anywhere (in its bytes or, once decoded, in any string) is never sent.
import { randomBytes } from "node:crypto";

export const OPAQUE = /^t3b_[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer ([\x21-\x7e]{1,4096})$/;

export const newCredential = () => "t3b_" + randomBytes(32).toString("base64url");
export const mcpUrls = port => new Set(["127.0.0.1", "localhost", "[::1]"].map(host => "http://" + host + ":" + port + "/mcp"));

export class LeakError extends Error {}

/**
 * The frame rewriter of one provider process of `record`. `credentials` maps each T3 token seen to its opaque
 * credential; `fresh()` returns the pairs not yet registered with the relay.
 */
export class Rewriter {
  constructor(record) {
    this.sources = mcpUrls(record.t3Port);
    this.relay = "http://127.0.0.1:" + record.remotePort + "/mcp";
    this.credentials = new Map();
    this.registered = new Set();
  }

  fresh() {
    return Object.fromEntries([...this.credentials].filter(([, opaque]) => !this.registered.has(opaque)).map(([token, opaque]) => [opaque, token]));
  }

  /** Rewrites every MCP server object of T3 in a decoded JSON value; returns whether anything changed. */
  rewrite(value) {
    let changed = false;
    const swapHeaders = server => {
      for (const key of ["headers", "http_headers"]) {
        const headers = server[key];
        if (headers === null || typeof headers !== "object" || Array.isArray(headers)) continue;
        for (const name of Object.keys(headers).filter(name => name.toLowerCase() === "authorization")) {
          const match = typeof headers[name] === "string" ? BEARER.exec(headers[name]) : null;
          if (!match) delete headers[name];
          else {
            let opaque = match[1];
            if (!OPAQUE.test(opaque)) {
              if (!this.credentials.has(opaque)) this.credentials.set(opaque, newCredential());
              opaque = this.credentials.get(opaque);
            }
            headers[name] = "Bearer " + opaque;
          }
          changed = true;
        }
      }
    };
    const walk = node => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => {
          if (typeof item === "string" && this.sources.has(item)) { node[index] = this.relay; changed = true; }
          else walk(item);
        });
      } else if (node !== null && typeof node === "object") {
        if (typeof node.url === "string" && this.sources.has(node.url)) swapHeaders(node);
        for (const [key, item] of Object.entries(node)) {
          if (typeof item === "string" && this.sources.has(item)) { node[key] = this.relay; changed = true; }
          else walk(item);
        }
      }
    };
    walk(value);
    return changed;
  }

  /** Whether `bytes` hold a known T3 token: as bytes, or in any string (key or value) once decoded as JSON. */
  leaks(bytes) {
    const tokens = [...this.credentials.keys()];
    if (!tokens.length) return false;
    if (tokens.some(token => bytes.includes(Buffer.from(token)))) return true;
    let value;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { return false; }
    const stack = [value];
    while (stack.length) {
      const node = stack.pop();
      if (typeof node === "string") { if (tokens.some(token => node.includes(token))) return true; }
      else if (Array.isArray(node)) stack.push(...node);
      else if (node !== null && typeof node === "object") stack.push(...Object.keys(node), ...Object.values(node));
    }
    return false;
  }

  check(bytes, what) {
    if (this.leaks(bytes)) throw new LeakError(what + " from T3 still held a T3 credential after rewriting; it was not passed to the VM");
    return bytes;
  }

  /** One newline-delimited frame (a Buffer), rewritten when it names T3's MCP endpoint; throws LeakError when unsafe. */
  line(bytes) {
    let out = bytes;
    if (bytes.includes("mcp") || bytes.includes("\\")) {
      let value;
      try { value = JSON.parse(bytes.toString("utf8")); } catch { value = undefined; }
      if (value !== undefined && this.rewrite(value)) {
        out = Buffer.from(JSON.stringify(value) + (bytes.at(-1) === 10 ? "\n" : ""));
      }
    }
    return this.check(out, "a frame");
  }

  /** One argument, rewritten like a frame (a plain T3 MCP URL becomes the relay URL). */
  arg(text) {
    let out = text;
    if (this.sources.has(text)) out = this.relay;
    else if (text.includes("mcp") || text.includes("\\")) {
      try {
        const value = JSON.parse(text);
        if (value !== null && typeof value === "object" && this.rewrite(value)) out = JSON.stringify(value);
      } catch {}
    }
    this.check(Buffer.from(out), "an argument");
    return out;
  }
}
