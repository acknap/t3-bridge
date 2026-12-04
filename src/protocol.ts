import { spawn } from "node:child_process";
import type { Env } from "./home.ts";

/** One JSON request written to an executable's stdin. */
export interface Request {
  apiVersion: 1;
  type: "command" | "hook";
  /** The command name or the moment/event name. */
  name: string;
  plugin: { id: string; dir: string; config: Record<string, unknown> };
  /** Input of a command. */
  input?: unknown;
  /** Payload of a hook moment or event. */
  event?: unknown;
}

/** One JSON response read from an executable's stdout. */
export type Response = { ok: true; output?: unknown } | { ok: false; error: { message: string } };

/** The call itself failed: the executable could not run, timed out, exited non-zero or answered badly. */
export class CallError extends Error {
  constructor(request: Request, path: string, reason: string) {
    super(`plugin "${request.plugin.id}": ${path}: ${reason}`);
    this.name = "CallError";
  }
}

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

/** The call timeout: T3_BRIDGE_TIMEOUT_MS, or 30 s. */
export function timeoutFromEnv(env: Env = process.env): number {
  const value = env.T3_BRIDGE_TIMEOUT_MS;
  if (value === undefined || value === "") return DEFAULT_TIMEOUT_MS;
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`T3_BRIDGE_TIMEOUT_MS must be a positive integer, got ${JSON.stringify(value)}`);
  return Number(value);
}

export interface CallOptions {
  timeoutMs?: number;
  /** Receives the executable's stderr (diagnostics); default: written to this process's stderr. */
  onStderr?: (chunk: Buffer) => void;
  env?: Env;
}

/**
 * Runs the executable at `path` in the plugin folder, writes `request` as one JSON line to its stdin and
 * reads one JSON response from its stdout. Rejects with a CallError on any failure of the call itself.
 */
export function callExecutable(path: string, request: Request, options: CallOptions = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv();
  const onStderr = options.onStderr ?? ((chunk: Buffer) => process.stderr.write(chunk));
  return new Promise<Response>((resolvePromise, rejectPromise) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;

    // A process group of its own, so that a timeout also stops the executable's children.
    const child = spawn(path, [], {
      cwd: request.plugin.dir,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    const stopGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const finish = (error: CallError | undefined, response?: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) {
        stopGroup();
        child.stdout.destroy();
        child.stderr.destroy();
        rejectPromise(error);
      } else resolvePromise(response!);
    };

    const timer = setTimeout(() => finish(new CallError(request, path, `timed out after ${timeoutMs} ms`)), timeoutMs);

    child.on("error", (error) => finish(new CallError(request, path, `cannot run: ${error.message}`)));
    child.stdin.on("error", () => {
      // The executable may exit without reading its input; its exit status decides the result.
    });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) finish(new CallError(request, path, `printed more than ${MAX_STDOUT_BYTES} bytes on stdout`));
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!settled) onStderr(chunk);
    });
    child.on("close", (code, signal) => {
      if (code !== 0) {
        const how = code === null ? `was stopped by signal ${signal}` : `exited with code ${code}`;
        finish(new CallError(request, path, how));
        return;
      }
      const parsed = parseResponse(Buffer.concat(chunks).toString("utf8"));
      if (typeof parsed === "string") finish(new CallError(request, path, parsed));
      else finish(undefined, parsed);
    });

    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

/** The response, or a message saying why the output is not one valid response. */
export function parseResponse(stdout: string): Response | string {
  const text = stdout.trim();
  if (text === "") return "printed nothing on stdout; expected one JSON response";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const excerpt = text.length > 200 ? `${text.slice(0, 200)}…` : text;
    return `printed invalid JSON on stdout: ${JSON.stringify(excerpt)}`;
  }
  const invalid = 'the response must be { "ok": true, "output"?: ... } or { "ok": false, "error": { "message": "..." } }';
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid;
  const response = value as Record<string, unknown>;
  if (response.ok === true) return "output" in response ? { ok: true, output: response.output } : { ok: true };
  if (response.ok === false) {
    const error = response.error as Record<string, unknown> | undefined;
    if (typeof error === "object" && error !== null && typeof error.message === "string") {
      return { ok: false, error: { message: error.message } };
    }
  }
  return invalid;
}
