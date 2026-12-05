import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type ConfigValue, type Env, bridgeHome, dataDir } from "./home.ts";
import { type Manifest, launchCommand } from "./manifest.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 10 * 1024 * 1024;

export interface PluginInfo {
  id: string;
  dir: string;
  dataDir: string;
  config: Record<string, ConfigValue>;
}

export interface CommandRequest {
  apiVersion: 1;
  type: "command";
  name: string;
  plugin: PluginInfo;
  cwd: string;
  input: unknown;
}

export interface HookRequest {
  apiVersion: 1;
  type: "hook";
  name: string;
  plugin: PluginInfo;
  event: Record<string, unknown>;
}

export type Request = CommandRequest | HookRequest;

export type Response = { ok: true; output?: unknown } | { ok: false; error: { message: string } };

/** A call that did not produce a valid response: bad JSON, non-zero exit, a signal or a timeout. */
export class CallError extends Error {}

export function timeoutFromEnv(env: Env = process.env): number {
  const value = Number(env.T3_BRIDGE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

export function pluginInfo(manifest: Manifest, config: Record<string, ConfigValue>, env: Env = process.env): PluginInfo {
  return { id: manifest.id, dir: manifest.dir, dataDir: dataDir(manifest.id, env), config };
}

function parseResponse(stdout: string): Response | string {
  const text = stdout.trim();
  if (text === "") return "printed nothing on stdout (expected one JSON response)";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return `printed invalid JSON on stdout: ${JSON.stringify(text.slice(0, 200))}`;
  }
  if (value === null || typeof value !== "object" || typeof (value as { ok?: unknown }).ok !== "boolean") {
    return 'response must be a JSON object with a boolean "ok"';
  }
  const response = value as Response;
  if (!response.ok) {
    const message = (response as { error?: { message?: unknown } }).error?.message;
    if (typeof message !== "string") return 'a response with "ok": false needs "error": { "message": "..." }';
  }
  return response;
}

/**
 * Run one plugin executable: one JSON request on stdin, one JSON response on stdout.
 * Stderr is diagnostics and is returned to the caller for logging.
 */
export function callExecutable(
  file: string,
  request: Request,
  options: { timeoutMs?: number; cwd?: string; env?: Env } = {},
): Promise<{ response: Response; stderr: string }> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv(env);
  const { command, args } = launchCommand(file);
  const label = `plugin "${request.plugin.id}": ${file}`;
  mkdirSync(request.plugin.dataDir, { recursive: true });

  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: options.cwd ?? request.plugin.dir,
      env: {
        ...env,
        T3_BRIDGE_HOME: bridgeHome(env),
        T3_BRIDGE_PLUGIN_ID: request.plugin.id,
        T3_BRIDGE_PLUGIN_DIR: request.plugin.dir,
        T3_BRIDGE_DATA_DIR: request.plugin.dataDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk;
    });
    child.on("error", (error) => finish(() => reject(new CallError(`${label}: could not start (${error.message})`))));
    child.on("close", (code, signal) => {
      finish(() => {
        if (timedOut) return reject(new CallError(`${label}: timed out after ${timeoutMs} ms`));
        if (stdout.length > MAX_OUTPUT) return reject(new CallError(`${label}: printed more than ${MAX_OUTPUT} bytes`));
        if (code !== 0) {
          const tail = stderr.trim().split("\n").slice(-3).join(" | ");
          return reject(new CallError(`${label}: exited with ${signal ?? `code ${code}`}${tail ? ` (${tail})` : ""}`));
        }
        const parsed = parseResponse(stdout);
        if (typeof parsed === "string") return reject(new CallError(`${label}: ${parsed}`));
        resolvePromise({ response: parsed, stderr });
      });
    });
    child.stdin.on("error", () => {
      // The executable may exit without reading stdin; its exit status decides the result.
    });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

export function logLine(file: string, parts: string[], env: Env = process.env): void {
  const path = join(bridgeHome(env), "logs", file);
  mkdirSync(join(bridgeHome(env), "logs"), { recursive: true });
  const line = `${[new Date().toISOString(), ...parts.map((p) => p.replace(/[\t\n]/g, " "))].join("\t")}\n`;
  appendFileSync(path, line, { mode: 0o600 });
}
