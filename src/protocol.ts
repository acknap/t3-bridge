import { spawn } from "node:child_process";
import { join } from "node:path";
import { bridgeHome, pluginDataDir } from "./home.ts";
import { defaultConfig, type Plugin } from "./manifest.ts";

export interface Request {
  apiVersion: 1;
  type: "command" | "hook";
  name: string;
  plugin: { id: string; dir: string; dataDir: string; config: Record<string, unknown> };
  input?: unknown;
  event?: unknown;
}

export type Response = { ok: true; output?: unknown } | { ok: false; error: { message: string } };

export class CallError extends Error {}

export function timeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.T3_BRIDGE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : 30_000;
}

export function requestFor(
  plugin: Plugin,
  type: Request["type"],
  name: string,
  payload: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Request {
  const request: Request = {
    apiVersion: 1,
    type,
    name,
    plugin: {
      id: plugin.manifest.id,
      dir: plugin.dir,
      dataDir: pluginDataDir(plugin.manifest.id, env),
      config: defaultConfig(plugin.manifest),
    },
  };
  if (type === "command") request.input = payload ?? {};
  else request.event = payload ?? {};
  return request;
}

/**
 * Runs a plugin executable with one JSON request on stdin and reads one JSON response from stdout.
 * stderr is passed through as diagnostics. Any failure becomes a CallError naming plugin and path.
 */
export function callExecutable(
  plugin: Plugin,
  relativePath: string,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  const path = join(plugin.dir, relativePath);
  const where = `plugin ${plugin.manifest.id}: ${relativePath}`;
  const limit = timeoutMs(env);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(path, [], {
      cwd: plugin.dir,
      env: {
        ...env,
        T3_BRIDGE_HOME: bridgeHome(env),
        T3_BRIDGE_PLUGIN_ID: plugin.manifest.id,
        T3_BRIDGE_PLUGIN_DIR: plugin.dir,
        T3_BRIDGE_DATA_DIR: request.plugin.dataDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | null, value?: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise(value!);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new CallError(`${where}: timed out after ${limit} ms`));
    }, limit);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => finish(new CallError(`${where}: cannot run (${error.message})`)));
    child.stdin.on("error", () => {
      // The executable may exit without reading stdin; its exit status decides the result.
    });
    child.on("close", (code, signal) => {
      const diagnostics = Buffer.concat(stderr).toString("utf8").trim();
      const tail = diagnostics ? `\n${diagnostics.slice(-2000)}` : "";
      if (code !== 0) {
        finish(new CallError(`${where}: exited with ${signal ?? `code ${code}`}${tail}`));
        return;
      }
      const text = Buffer.concat(stdout).toString("utf8").trim();
      let response: unknown;
      try {
        response = JSON.parse(text);
      } catch {
        finish(new CallError(`${where}: did not print a JSON response (got ${JSON.stringify(text.slice(0, 200))})${tail}`));
        return;
      }
      if (typeof response !== "object" || response === null || typeof (response as { ok?: unknown }).ok !== "boolean") {
        finish(new CallError(`${where}: response must be an object with a boolean "ok"`));
        return;
      }
      const typed = response as Response;
      if (!typed.ok && (typeof typed.error !== "object" || typeof typed.error?.message !== "string")) {
        finish(new CallError(`${where}: a failed response must carry error.message`));
        return;
      }
      finish(null, typed);
    });
    child.stdin.end(JSON.stringify(request));
  });
}
