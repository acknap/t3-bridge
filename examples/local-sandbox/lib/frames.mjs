// What the wrapper hands the sandbox in place of T3's MCP endpoint. T3 gives each provider process its MCP endpoint
// http://127.0.0.1:<t3Port>/mcp and an `Authorization: Bearer <token>` header inside its stdin frames (JSON lines). Any
// JSON object whose `url` is that endpoint gets the relay's URL inside the sandbox, and its bearer token, in a `headers` or
// `http_headers` map or list of {name, value} entries, is replaced by an opaque credential of this process, which the
// relay maps back to T3's token; so is a `Bearer` value in an `env` list of {name, value} entries that holds the
// endpoint. Every `Bearer` value inside an object that references T3's endpoint (or a URL under it) counts as T3's
// token, in whatever shape it sits. Every frame then passes a final check: one that still holds a known T3 token
// anywhere (in its bytes or, once decoded, in any string) is never sent. A string that is exactly the folder T3 started
// the wrapper in becomes the sandbox's workspace: that folder does not exist there.
import { randomBytes } from "node:crypto";
import { WORKSPACE } from "./container.mjs";

export const OPAQUE = /^t3b_[A-Za-z0-9_-]{43}$/;
const BEARER = /^Bearer ([\x21-\x7e]{1,4096})$/;
const BEARERS = /\bbearer\s+([^\s,;"]+)/gi;
const isObject = node => node !== null && typeof node === "object" && !Array.isArray(node);
/** A list-form entry such as {name, value}: it belongs to the object that holds its list. */
const isEntry = node => isObject(node) && typeof node.value === "string" && Object.values(node).every(item => item === null || typeof item !== "object");

export const newCredential = () => "t3b_" + randomBytes(32).toString("base64url");
/** A provider process's credential for `t3-bridge call` from the sandbox: never valid for MCP, as an MCP credential is never valid for calls. */
export const CALL_CREDENTIAL = /^t3c_[A-Za-z0-9_-]{43}$/;
export const newCallCredential = () => "t3c_" + randomBytes(32).toString("base64url");
export const mcpUrls = port => new Set(["127.0.0.1", "localhost", "[::1]"].map(host => "http://" + host + ":" + port + "/mcp"));

export class LeakError extends Error {}

/**
 * The frame rewriter of one provider process of `record`. `credentials` maps each T3 token seen to its opaque
 * credential; `fresh()` returns the pairs not yet registered with the relay.
 */
export class Rewriter {
  constructor(record, cwd = null) {
    // The root folder is no project folder: a "/" keeps its meaning.
    this.cwd = cwd === "/" ? null : cwd;
    this.sources = mcpUrls(record.t3Port);
    this.relay = "http://127.0.0.1:" + record.port + "/mcp";
    this.credentials = new Map();
    this.suspects = new Set();
    this.registered = new Set();
  }

  /** What stands for `item` in the sandbox: T3's endpoint and the wrapper's folder are replaced, all else is kept. */
  place(item) {
    if (typeof item !== "string") return item;
    if (this.sources.has(item)) return this.relay;
    return item === this.cwd ? WORKSPACE : item;
  }

  /** Whether `text` is T3's MCP endpoint or a URL under it. */
  isT3(text) {
    return [...this.sources].some(source => text === source || text.startsWith(source + "/") || text.startsWith(source + "?"));
  }

  /**
   * Learns, as T3 tokens for the final check, the `Bearer` values inside every object that references T3's endpoint:
   * the nearest object holding the endpoint, or, when that is a list-form entry, the object holding its list.
   */
  learn(value) {
    const scopes = new Set();
    const walk = (node, objects) => {
      if (typeof node === "string") {
        if (!this.isT3(node) || !objects.length) return;
        const [nearest, owner] = objects.slice(-2).reverse();
        scopes.add(isEntry(nearest) && owner ? owner : nearest);
      } else if (Array.isArray(node)) node.forEach(item => walk(item, objects));
      else if (isObject(node)) for (const item of Object.values(node)) walk(item, [...objects, node]);
    };
    walk(value, []);
    const collect = node => {
      if (typeof node === "string") {
        for (const [, token] of node.matchAll(BEARERS)) if (!OPAQUE.test(token)) this.suspects.add(token);
      } else if (node !== null && typeof node === "object") for (const [key, item] of Object.entries(node)) { collect(key); collect(item); }
    };
    scopes.forEach(collect);
  }

  fresh() {
    return Object.fromEntries([...this.credentials].filter(([, opaque]) => !this.registered.has(opaque)).map(([token, opaque]) => [opaque, token]));
  }

  /** Rewrites every MCP server object of T3 in a decoded JSON value; returns whether anything changed. */
  rewrite(value) {
    this.learn(value);
    let changed = false;
    // The opaque credential header for an `Authorization` value of T3, or null when the value is not a bearer token.
    const swap = text => {
      const match = typeof text === "string" ? BEARER.exec(text) : null;
      return match ? "Bearer " + this.opaque(match[1]) : null;
    };
    const swapHeaders = server => {
      for (const key of ["headers", "http_headers"]) {
        const headers = server[key];
        if (Array.isArray(headers)) {
          for (let index = headers.length - 1; index >= 0; index--) {
            const entry = headers[index];
            if (!isObject(entry) || typeof entry.name !== "string" || entry.name.toLowerCase() !== "authorization") continue;
            const header = swap(entry.value);
            if (header === null) headers.splice(index, 1);
            else entry.value = header;
            changed = true;
          }
        } else if (isObject(headers)) {
          for (const name of Object.keys(headers).filter(name => name.toLowerCase() === "authorization")) {
            const header = swap(headers[name]);
            if (header === null) delete headers[name];
            else headers[name] = header;
            changed = true;
          }
        }
      }
    };
    const swapEnv = server => {
      if (!Array.isArray(server.env) || !server.env.some(entry => isObject(entry) && this.sources.has(entry.value))) return;
      for (const entry of server.env) {
        const header = isObject(entry) ? swap(entry.value) : null;
        if (header !== null) { entry.value = header; changed = true; }
      }
    };
    const walk = node => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => {
          const placed = this.place(item);
          if (placed !== item) { node[index] = placed; changed = true; }
          else walk(item);
        });
      } else if (isObject(node)) {
        if (typeof node.url === "string" && this.sources.has(node.url)) swapHeaders(node);
        swapEnv(node);
        for (const [key, item] of Object.entries(node)) {
          const placed = this.place(item);
          if (placed !== item) { node[key] = placed; changed = true; }
          else walk(item);
        }
      }
    };
    walk(value);
    return changed;
  }

  /** Whether `bytes` hold a known T3 token: as bytes, or in any string (key or value) once decoded as JSON. */
  leaks(bytes) {
    const tokens = [...new Set([...this.credentials.keys(), ...this.suspects])];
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

  /** The opaque credential that stands for T3's MCP token `token` in this process. */
  opaque(token) {
    if (OPAQUE.test(token)) return token;
    if (!this.credentials.has(token)) this.credentials.set(token, newCredential());
    return this.credentials.get(token);
  }

  check(bytes, what) {
    if (this.leaks(bytes)) throw new LeakError(what + " from T3 still held a T3 credential after rewriting; it was not passed to the sandbox");
    return bytes;
  }

  /** One newline-delimited frame (a Buffer), rewritten when it names T3's MCP endpoint or the wrapper's folder; throws LeakError when unsafe. */
  line(bytes) {
    let out = bytes;
    if (bytes.includes("mcp") || bytes.includes("\\") || (this.cwd !== null && bytes.includes(this.cwd))) {
      let value;
      try { value = JSON.parse(bytes.toString("utf8")); } catch { value = undefined; }
      if (value !== undefined && this.rewrite(value)) {
        out = Buffer.from(JSON.stringify(value) + (bytes.at(-1) === 10 ? "\n" : ""));
      }
    }
    return this.check(out, "a frame");
  }

  /** One argument, rewritten like a frame; the folder is also replaced as the value of a `--name=<folder>` argument. */
  arg(text) {
    let out = this.place(text);
    if (out !== text) return out;
    const option = /^--?[A-Za-z][A-Za-z0-9-]*=/.exec(text)?.[0];
    if (option && this.place(text.slice(option.length)) !== text.slice(option.length)) out = option + this.place(text.slice(option.length));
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
