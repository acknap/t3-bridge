import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { record } from "./files.js";
import type { Manifest, Setting } from "./manifest.js";
import { requestTargets } from "./state.js";

export interface Invocation {
  plugin: Manifest;
  config: Record<string, Setting>;
}

/** The bridge's own CLI entry file, given to commands and hooks as T3_BRIDGE_CLI so they can run the bridge with Node. */
const bridgeCli = fileURLToPath(new URL("./cli.js", import.meta.url));

function timeoutMs() {
  const ms = Number(process.env.T3_BRIDGE_TIMEOUT_MS ?? 30000);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) throw new Error("Invalid T3_BRIDGE_TIMEOUT_MS");
  return ms;
}

export async function execute(
  { plugin, config }: Invocation,
  path: string,
  type: "command" | "hook",
  name: string,
  payload: unknown,
  bridgeHome: string,
  /** A command's own timeoutMs from its manifest; it takes precedence over T3_BRIDGE_TIMEOUT_MS and the default. */
  commandTimeoutMs?: number,
): Promise<unknown> {
  const timeout = commandTimeoutMs ?? timeoutMs();
  const env = { ...process.env, T3_BRIDGE_HOME: bridgeHome, T3_BRIDGE_CLI: bridgeCli };
  delete (env as NodeJS.ProcessEnv).T3_BRIDGE_MCP_TOKEN;
  const request = JSON.stringify({
    apiVersion: 1, type, name, plugin: { id: plugin.id, dir: plugin.dir, config }, targets: requestTargets(),
    [type === "hook" ? "event" : "input"]: payload,
  }) + "\n";
  const prefix = plugin.id + " " + name + " (" + path + "): ";
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(path, [], { cwd: plugin.dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let inputError: Error | undefined;
    const fail = (message: string) => {
      clearTimeout(timer);
      reject(new Error(prefix + message));
    };
    const stop = (message: string) => {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            fail(message + "; " + (error as Error).message);
            return;
          }
        }
      }
      fail(message);
    };
    const timer = setTimeout(() => stop("timed out after " + timeout + " ms"), timeout);
    child.once("error", error => fail(error.message));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) stop("stdout exceeded 1 MiB");
      else chunks.push(chunk);
    });
    child.stderr.pipe(process.stderr, { end: false });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") inputError = error;
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) fail("exited with " + (signal ?? code));
      else if (inputError) fail("could not write request: " + inputError.message);
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(request);
  });
  let response: unknown;
  try { response = JSON.parse(output); }
  catch { throw new Error(prefix + "stdout is not valid JSON"); }
  if (record(response) && response.ok === true) return response.output;
  if (record(response) && response.ok === false && record(response.error) && typeof response.error.message === "string") {
    throw new Error(prefix + response.error.message);
  }
  throw new Error(prefix + "expected { ok: true, output? } or { ok: false, error: { message } }");
}
