// memroot.login: shows the authorization address in the user's terminal and takes the redirect
// either on a listener on 127.0.0.1 or as the final address pasted into that terminal.
//
// The bridge starts commands detached from the terminal, with stdin carrying the request and stdout
// captured for the response. stderr reaches the terminal as it is written, so the address and the
// prompts go there; the pasted address is read from the terminal of the `t3-bridge call` process.
import { execFileSync } from "node:child_process";
import { constants, openSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { isatty, ReadStream } from "node:tty";
import { bridgeTimeoutMs, LOGIN_COMMAND } from "./http.mjs";
import { authorizationUrl, client, exchangeCode, pkce } from "./oauth.mjs";

const say = text => process.stderr.write(text + "\n");

/** The path of the terminal the `t3-bridge call` process runs in, if it runs in one. */
function terminalPath() {
  const parent = process.ppid;
  for (const fd of [0, 2, 1]) {
    try {
      const target = readlinkSync("/proc/" + parent + "/fd/" + fd);
      if (/^\/dev\/(pts\/\d+|tty\w*)$/.test(target)) return target;
    } catch {}
  }
  try {
    const name = execFileSync("ps", ["-o", "tty=", "-p", String(parent)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (name && !name.startsWith("?")) return name.startsWith("/") ? name : "/dev/" + name;
  } catch {}
  return undefined;
}

function openTerminal() {
  for (const path of ["/dev/tty", terminalPath()]) {
    if (!path) continue;
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOCTTY);
      if (isatty(fd)) return new ReadStream(fd);
    } catch {}
  }
  return undefined;
}

/** code and state from a redirect address, or undefined when the text is not one. */
function parseRedirect(text) {
  const trimmed = text.trim().replace(/^["'<]|[">']$/g, "");
  let params;
  try { params = new URL(trimmed).searchParams; }
  catch { params = new URLSearchParams(trimmed.replace(/^[^?]*\?/, "")); }
  if (!params.has("code") && !params.has("error")) return undefined;
  return Object.fromEntries(params);
}

function listen(port) {
  return new Promise(resolve => {
    const server = createServer();
    server.once("error", error => resolve({ error }));
    server.listen(port, "127.0.0.1", () => resolve({ server }));
  });
}

export async function login(ep, store, settings) {
  const terminal = openTerminal();
  if (!terminal) {
    throw new Error("memroot.login needs a terminal to show the sign-in address and read the answer. Run this in a terminal on this machine: " + LOGIN_COMMAND);
  }
  const until = Date.now() + Math.max(bridgeTimeoutMs() - 2000, 1000);
  const parent = process.ppid;
  let server;
  let lines;
  const watcher = setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 1000);
  watcher.unref();
  try {
    const listening = await listen(settings.callbackPort);
    if (listening.error) {
      say("Could not listen on 127.0.0.1:" + settings.callbackPort + " (" + (listening.error.code ?? listening.error.message) + "); paste the address instead.");
    }
    server = listening.server;
    const port = server ? server.address().port : settings.callbackPort;
    const redirectUri = "http://127.0.0.1:" + port + "/callback";
    const registered = await client(ep, store, redirectUri, until);
    const { verifier, challenge } = pkce();
    const state = randomBytes(16).toString("base64url");
    const url = authorizationUrl(ep, registered, challenge, state);

    const answer = new Promise((resolve, reject) => {
      const settle = (params, origin) => {
        if (params.state !== state) return reject(new Error("The " + origin + " does not match this login (state differs); run memroot.login again"));
        if (params.iss && params.iss !== ep.issuer) return reject(new Error("The " + origin + " comes from " + params.iss + ", not " + ep.issuer));
        if (params.error) return reject(new Error("memroot did not grant access: " + [params.error, params.error_description].filter(Boolean).join(": ")));
        if (!params.code) return reject(new Error("The " + origin + " has no authorization code"));
        resolve(params.code);
      };
      server?.on("request", (request, response) => {
        const target = new URL(request.url, redirectUri);
        const params = target.pathname === "/callback" ? parseRedirect(target.href) : undefined;
        if (!params) {
          response.writeHead(404).end();
          return;
        }
        const ok = params.state === state && !params.error && params.code;
        response.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", connection: "close" });
        response.end(ok ? "<p>memroot is connected. You can close this tab and return to the terminal.</p>"
          : "<p>memroot login failed. Return to the terminal for details.</p>");
        settle(params, "browser redirect");
      });
      lines = createInterface({ input: terminal });
      lines.on("line", line => {
        if (!line.trim()) return;
        const params = parseRedirect(line);
        if (!params) {
          say("That is not the address after approval. Paste the full address from the browser's address bar, starting with " + redirectUri + "?");
          return;
        }
        settle(params, "pasted address");
      });
      const left = until - Date.now();
      setTimeout(() => reject(new Error("No approval arrived within " + Math.round(left / 1000) + " s. Run it again with more time: " + LOGIN_COMMAND)), left).unref();
    });

    say("");
    say("Open this address in a browser and approve access to memroot:");
    say("");
    say("  " + url);
    say("");
    say(server
      ? "If the browser runs on this computer, the login finishes by itself after you approve."
      : "After you approve, the browser shows a page that does not load.");
    say("If the browser runs on another computer, the page after approval does not load: copy the full address from its address bar, paste it here and press Enter.");
    const seconds = Math.round((until - Date.now()) / 1000);
    say("Waiting up to " + seconds + " s." + (seconds < 120 ? " That may be too short; to allow more time, run: " + LOGIN_COMMAND : ""));
    say("");

    const code = await answer;
    const tokens = await exchangeCode(ep, store, registered, code, verifier, until);
    say("memroot is connected.");
    return { loggedIn: true, scope: tokens.scope, expiresAt: tokens.expires_at ? new Date(tokens.expires_at).toISOString() : null };
  } finally {
    clearInterval(watcher);
    lines?.close();
    terminal.destroy();
    if (server) {
      server.closeAllConnections();
      server.close();
    }
  }
}
