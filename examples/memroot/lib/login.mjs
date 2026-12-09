// memroot.login: shows the authorization address in the user's terminal and takes the redirect
// either on a listener on 127.0.0.1 or as the final address pasted into that terminal.
//
// The bridge starts commands detached from the terminal, with stdin carrying the request and stdout
// captured for the response. stderr reaches the terminal as it is written, so the address and the
// prompts go there; the pasted address is read from the terminal of the `t3-bridge call` process.
//
// After the sign-in it lists the account's projects in the same terminal and asks for the project
// every repository uses: a number selects a listed project, a name selects or creates that project,
// and empty input keeps the current global default when there is one.
import { execFileSync } from "node:child_process";
import { constants, openSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { isatty, ReadStream } from "node:tty";
import { bridgeTimeoutMs, LOGIN_COMMAND } from "./http.mjs";
import { withConnection } from "./mcp.mjs";
import { authorizationUrl, client, exchangeCode, pkce, Session } from "./oauth.mjs";
import { checkName, listProjects, nameOf, projectByName, setGlobalProject } from "./project.mjs";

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

const USE_LATER = "t3-bridge call memroot.project-use '{\"name\": \"<project name>\"}'";

/**
 * Asks in the terminal for the project of every repository and makes it the global default:
 * { id, name, created }. `ask()` resolves with the next line typed.
 */
async function chooseProject(ep, store, until, ask) {
  // Separate connections for listing and creating: the user may take a while to answer.
  const connect = work => withConnection(ep, new Session(ep, store, until), work);
  const listed = await connect(listProjects);
  const current = store.read("settings")?.defaultProject;
  const currentName = typeof current === "string" ? nameOf(listed, current) ?? current : undefined;
  say("");
  if (listed.projects.length) {
    say("Your memroot projects:");
    listed.projects.forEach((project, index) => {
      const label = typeof project.name === "string" && project.name ? project.name : "(no name) " + project.project_id;
      say("  " + (index + 1) + ". " + label + (project.project_id === current ? " (current)" : ""));
    });
  } else {
    say("Your memroot account has no projects yet.");
  }
  say("Every repository on this machine will use the project you choose here.");
  for (;;) {
    say("Enter the number of a project, or the name of a new project to create" + (currentName ? ", or press Enter to keep " + currentName : "") + ":");
    const line = (await ask()).trim();
    let chosen;
    if (!line) {
      if (currentName === undefined) {
        say("No project is selected yet; enter a number or a name.");
        continue;
      }
      chosen = { id: current, name: currentName, created: false };
    } else if (/^\d+$/.test(line)) {
      const project = listed.projects[Number(line) - 1];
      if (!project) {
        say("There is no project number " + line + ".");
        continue;
      }
      chosen = { id: project.project_id, name: nameOf(listed, project.project_id), created: false };
    } else {
      const problem = checkName(line);
      if (problem) {
        say(problem + ".");
        continue;
      }
      chosen = await connect(connection => projectByName(connection, line, listed));
    }
    setGlobalProject(store, chosen.id);
    return chosen;
  }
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

    // Terminal lines go to the redirect handler until the sign-in is done, then to the project prompt.
    let onLine;
    lines = createInterface({ input: terminal });
    lines.on("line", line => onLine?.(line));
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
      onLine = line => {
        if (!line.trim()) return;
        const params = parseRedirect(line);
        if (!params) {
          say("That is not the address after approval. Paste the full address from the browser's address bar, starting with " + redirectUri + "?");
          return;
        }
        settle(params, "pasted address");
      };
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
    onLine = undefined;
    const ask = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        onLine = undefined;
        reject(new Error("memroot is connected, but no project was chosen in time. Choose it with " + USE_LATER + ", or run again with more time: " + LOGIN_COMMAND));
      }, Math.max(until - Date.now(), 0));
      timer.unref();
      onLine = line => {
        onLine = undefined;
        clearTimeout(timer);
        resolve(line);
      };
    });
    const project = await chooseProject(ep, store, until, ask);
    say("memroot uses the project " + (project.name ?? project.id) + " for every repository on this machine.");
    return {
      loggedIn: true,
      scope: tokens.scope,
      expiresAt: tokens.expires_at ? new Date(tokens.expires_at).toISOString() : null,
      project,
    };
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
