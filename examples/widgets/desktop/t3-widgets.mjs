#!/usr/bin/env node
// Adds a "Widgets" window to a copy of the T3 Code desktop app's own interface. Unofficial, not affiliated with T3 Code.
// One file without dependencies, for Node.js 20 or later:  node t3-widgets.mjs install
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const scriptVersion = "0.1.0";
const clientFolder = "apps/server/dist/client/";
const scriptName = "t3-widgets.js";
const recordName = ".t3-widgets.json";

/** Reads `length` bytes at `position`, or as many as the file holds. */
function readAt(file, length, position) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = readSync(file, buffer, done, length - done, position + done);
    if (count === 0) break;
    done += count;
  }
  return buffer.subarray(0, done);
}

/**
 * Opens an asar archive: `files` maps each path to its place, `read` returns one file's bytes.
 * The archive is two length-prefixed "pickles", the second holding a JSON tree, then the files' bytes.
 */
export function openArchive(archive) {
  const damaged = reason => new Error(archive + ": not a complete asar archive (" + reason + ")");
  const reading = use => {
    const file = openSync(archive, "r");
    try { return use(file); } finally { closeSync(file); }
  };
  return reading(file => {
    const size = fstatSync(file).size;
    const lengths = readAt(file, 16, 0);
    if (lengths.length < 16) throw damaged("it ends too early");
    const start = 8 + lengths.readUInt32LE(4);
    const headerLength = lengths.readUInt32LE(12);
    if (start > size || 16 + headerLength > start) throw damaged("it ends inside its file list");
    let header;
    try { header = JSON.parse(readAt(file, headerLength, 16).toString("utf8")); }
    catch { throw damaged("its file list is unreadable"); }
    const files = new Map();
    const walk = (folder, prefix) => {
      for (const [name, entry] of Object.entries(folder.files)) {
        const path = prefix + name;
        if (entry.files) walk(entry, path + "/");
        if (entry.files || entry.link !== undefined) continue;
        const position = entry.unpacked ? undefined : start + Number(entry.offset);
        if (position !== undefined && !(position + entry.size <= size)) throw damaged("it ends before the end of " + path);
        files.set(path, { size: entry.size, position });
      }
    };
    if (!header?.files) throw damaged("it has no file list");
    walk(header, "");
    const read = path => {
      const { size: length, position } = files.get(path);
      if (position === undefined) return readFileSync(join(archive + ".unpacked", ...path.split("/")));
      return reading(opened => readAt(opened, length, position));
    };
    return { files, read };
  });
}

/** The archive that holds the web client, in the app at `path` or, without one, at the installers' default places. */
export function findApp(path, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const archives = app => [join(app, "resources", "server.asar"), join(app, "Contents", "Resources", "app.asar")];
  // Windows: the installer takes %LOCALAPPDATA%\Programs\t3code, or Program Files when run with /allusers.
  const places = path !== undefined ? [path]
    : platform === "win32" ? [env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "t3code"), env.ProgramFiles && join(env.ProgramFiles, "t3code")]
      : platform === "darwin" ? ["/Applications", join(home, "Applications")].flatMap(folder => ["T3 Code (Beta).app", "T3 Code.app"].map(name => join(folder, name)))
        : [];
  const found = places.filter(Boolean).flatMap(archives).find(archive => existsSync(archive));
  if (found) return found;
  throw new Error(path !== undefined
    ? "No T3 Code desktop app at " + path + ". Give --app the folder that holds resources/server.asar (Windows) or the .app bundle (macOS)."
    : "The T3 Code desktop app was not found" + (places.length ? " at " + places.filter(Boolean).join(", ") : "") + ". Name its folder with --app <path>.");
}

/** The page with one more line: the script, before the app's own first script, so that it runs before the app connects. */
function addScript(html) {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  const end = head ? html.indexOf("</head>", head.index) : -1;
  if (end < 0) throw new Error("The app's index.html has no <head>, so the script cannot be added. Nothing was written.");
  const script = html.indexOf("<script", head.index);
  const at = script >= 0 && script < end ? script : end;
  const lineStart = html.lastIndexOf("\n", at) + 1;
  const indent = html.slice(lineStart, at);
  const tag = '<script src="/' + scriptName + '"></script>';
  // A page that has other text before it on that line gets the tag inside the line.
  return indent.trim() ? html.slice(0, at) + tag + html.slice(at)
    : html.slice(0, at) + tag + (html.includes("\r\n") ? "\r\n" : "\n") + indent + html.slice(at);
}

/** Copies the app's web client with the script added into `out`; returns the folder and the app's version. */
export function install({ app, out = join(homedir(), "t3-widgets-frontend"), probePort = 3773 } = {}, {
  write = writeFileSync, remove = path => rmSync(path, { force: true }),
} = {}) {
  const folder = resolve(out);
  const archive = openArchive(findApp(app));
  const names = [...archive.files.keys()].filter(path => path.startsWith(clientFolder)).map(path => path.slice(clientFolder.length));
  if (!names.includes("index.html") || !archive.files.has("package.json")) throw new Error("The app's archive holds no web client at " + clientFolder);
  const { version: appVersion } = JSON.parse(archive.read("package.json").toString("utf8"));
  // latin1 keeps every byte of the page as it is.
  const index = Buffer.from(addScript(archive.read(clientFolder + "index.html").toString("latin1")), "latin1");

  const record = join(folder, recordName);
  let previous = [];
  if (existsSync(record)) {
    const { files, removed } = JSON.parse(readFileSync(record, "utf8"));
    previous = [...files, ...removed];
  } else if (existsSync(folder) && (!statSync(folder).isDirectory() || readdirSync(folder).length > 0)) {
    throw new Error(folder + " is not empty and was not made by this command (it has no " + recordName + "). Nothing was changed; choose another folder with --out.");
  }
  const files = [...names, scriptName].sort();
  const removed = [...new Set(previous)].filter(name => !files.includes(name));

  const put = (name, content) => {
    const path = join(folder, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    write(path, content);
  };
  // The record comes first, so that a run that stopped half-way can be repeated; index.html comes last, because the
  // app reloads when it changes; the files only the previous page needed go after that.
  put(recordName, JSON.stringify({ appVersion, scriptVersion, files, removed }, null, 2) + "\n");
  for (const name of names) if (name !== "index.html") put(name, archive.read(clientFolder + name));
  put(scriptName, browserScript({ probePort, appVersion }));
  put("index.html", index);
  for (const name of removed) remove(join(folder, ...name.split("/")));
  return { folder, appVersion };
}

/** The text of t3-widgets.js: the function below, called in the page with what was known at install. */
export function browserScript({ probePort, appVersion }) {
  return "// Made by t3-widgets.mjs; unofficial, not part of T3 Code.\n\"use strict\";\n(" + widgets + ")(window, "
    + JSON.stringify({ probePort, installedAppVersion: appVersion, scriptVersion }) + ");\n";
}

/**
 * Runs in the app's page, as source text: it uses nothing from outside itself. Nothing it does may stop the app, so every
 * entry point (at load, from the observer, from an event or a timer) goes through `quietly`.
 */
function widgets(window, config) {
  const { document } = window;
  const quietly = work => (...values) => { try { return work(...values); } catch { return undefined; } };

  const element = (name, { style, text, ...attributes } = {}, ...children) => {
    const made = document.createElement(name);
    for (const [key, value] of Object.entries(attributes)) made.setAttribute(key, value);
    if (style) made.setAttribute("style", style);
    if (text !== undefined) made.textContent = text;
    made.append(...children);
    return made;
  };

  const limit = 8_000; // milliseconds for one answer: less than the time between two refreshes
  const refreshEvery = 10_000;
  const inTime = promise => new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("timed out")), limit);
    promise.then(resolve, reject).finally(() => window.clearTimeout(timer));
  });

  // --- The app's connections ---
  // The app opens one WebSocket per environment and speaks JSON on it. The script sends its own requests on that socket.
  // Its listener comes before the app's, so it can keep the replies to its own requests from the app.
  const ownIds = "t3-widgets-" + Math.random().toString(36).slice(2) + "-"; // the app's ids are numbers
  let requests = 0;
  const connections = new Set();
  const watch = (socket, url) => {
    // Only the sockets of environments carry this parameter; previews, devices and dictation have sockets of their own.
    const address = new window.URL(url);
    if (!address.searchParams.has("frameParts")) return;
    const connection = { socket, host: address.host, environment: undefined, waiting: new Map(), parts: undefined };
    connections.add(connection);
    socket.addEventListener("message", quietly(event => { if (receive(connection, event.data)) event.stopImmediatePropagation(); }));
    socket.addEventListener("close", quietly(() => {
      connections.delete(connection);
      for (const { reject } of connection.waiting.values()) reject(new Error("the connection closed"));
    }));
  };
  /** Whether a frame belongs to the script. A long message comes in parts, each but the last after a record separator. */
  const receive = (connection, data) => {
    if (typeof data !== "string") return false;
    const more = data[0] === "\u001e";
    const text = more ? data.slice(1) : data;
    // The id stands at the start of a reply. Inside a string its quotes would be escaped, so a chat cannot imitate it.
    const parts = connection.parts ?? { own: text.slice(0, 200).includes('"requestId":"' + ownIds), text: "" };
    connection.parts = more ? parts : undefined;
    if (!parts.own) {
      connection.environment ??= identify(text);
      return false;
    }
    parts.text += text;
    if (!more) {
      const { requestId, exit } = JSON.parse(parts.text);
      if (exit) connection.waiting.get(requestId)?.resolve(exit);
    }
    return true;
  };
  /** The server names its environment itself, in the first configuration and in its welcome, on every connection. */
  const identify = text => {
    const [, id, label] = /"type":"(?:snapshot|compactSnapshot|welcome|ready)","(?:config|payload)":\{(?:"at":"[^"]*",)?"environment":\{"environmentId":"([^"\\]+)","label":("(?:[^"\\]|\\.)*")/.exec(text) ?? [];
    return id && { id, label: JSON.parse(label) };
  };
  const request = (connection, tag, payload) => {
    const id = ownIds + ++requests;
    return inTime(new Promise((resolve, reject) => {
      connection.waiting.set(id, { resolve, reject });
      connection.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    })).finally(() => connection.waiting.delete(id));
  };
  quietly(() => {
    const Native = window.WebSocket;
    const Watched = new Proxy(Native, {
      construct(target, values, made) {
        const socket = Reflect.construct(target, values, made === Watched ? target : made);
        quietly(watch)(socket, String(values[0]));
        return socket;
      },
    });
    window.WebSocket = Watched;
  })();

  // --- The two rows ---
  const readFiles = async connection => {
    const [listed, figures] = await Promise.all([
      request(connection, "projects.listEntries", { cwd: "~/.t3-bridge/data/local-sandbox/runs", directoryPath: "" }),
      request(connection, "server.getHostResources", {}),
    ]);
    const failure = exit => {
      const [cause] = [exit.cause ?? []].flat();
      const error = cause?.error ?? cause?.defect;
      return error?.message ?? (typeof error === "string" ? error : "the server answered with an error");
    };
    if (listed._tag !== "Success") {
      return listed.cause?.[0]?.error?.failure === "workspace_root_not_found" ? "t3-bridge not found" : failure(listed);
    }
    if (figures._tag !== "Success") return failure(figures);
    // T3 Code reports a CPU use of null when it could not measure it.
    const { cpuUtilization, availableMemoryBytes } = figures.value ?? {};
    if (![cpuUtilization, availableMemoryBytes].every(Number.isFinite)) return "the server did not report its CPU use and free memory";
    const count = listed.value.entries.filter(({ path, kind }) => kind !== "directory" && /^sb_[^/\\]{10}\.json$/.test(path)).length;
    return "OK, " + count + " sandbox record" + (count === 1 ? "" : "s")
      + ", CPU " + Math.round(cpuUtilization * 100) + "%, " + (availableMemoryBytes / 2 ** 30).toFixed(1) + " GiB memory free";
  };

  const forwards = new Set(); // the environments whose forward the script started
  const starting = new Map();
  const stopForward = async id => {
    if (!forwards.delete(id)) return;
    try { await window.desktopBridge.preview.stopPortForward(id, config.probePort); } catch { /* the app stops it when it quits */ }
  };
  const startForward = async id => {
    const preview = window.desktopBridge?.preview;
    if (!preview?.forwardPort) throw new Error("port forwarding needs the desktop app");
    let known = [];
    try { known = await preview.listPortForwards(); } catch { /* then the forward counts as the script's own */ }
    if (!known.some(({ environmentId, remotePort }) => environmentId === id && remotePort === config.probePort)) forwards.add(id);
    return (await preview.forwardPort(id, config.probePort)).localPort;
  };
  const forwardPort = async id => {
    if (!starting.has(id)) {
      // Starting can outlast the window: the forward is then stopped as soon as it is there.
      starting.set(id, startForward(id).finally(() => {
        starting.delete(id);
        if (!view) stopForward(id);
      }));
    }
    let localPort;
    try { localPort = await starting.get(id); }
    // The app's main process hands its errors over as "Error invoking remote method '<name>': <Type>Error: <text>".
    catch (error) { throw new Error(String(error?.message ?? error).replace(/^Error invoking remote method '[^']*':\s*(\w*Error:\s*)?/, "")); }
    const get = mode => window.fetch("http://127.0.0.1:" + localPort + "/", { mode, cache: "no-store", credentials: "omit", signal: window.AbortSignal.timeout(limit) });
    try { return "OK, HTTP " + (await get("cors")).status; }
    catch (error) {
      // Without a CORS header the page may not see the answer, but it can still learn that there was one.
      const answered = await get("no-cors").then(() => true, () => false);
      return answered ? "the port answered, but without a CORS header, so its HTTP status is hidden from the page"
        : "no HTTP answer through the forwarded port (" + error.message + ")";
    }
  };

  // --- The window ---
  let view;
  const environments = () => {
    const open = [...connections].filter(({ socket }) => socket.readyState === 1);
    // After a reconnect the newest connection of an environment counts.
    return [...new Map(open.map(connection => [connection.environment?.id ?? connection, connection])).values()];
  };
  const row = (list, name) => {
    const value = element("dd", { text: "…", style: "margin:0;overflow-wrap:anywhere" });
    list.append(element("dt", { text: name, style: "opacity:.7" }), value);
    return value;
  };
  const section = connection => {
    const { id, label } = connection.environment ?? {};
    const list = element("dl", { style: "display:grid;grid-template-columns:110px 1fr;gap:2px 12px;margin:4px 0 12px" });
    const node = element("section", { "data-widgets-environment": id ?? "" },
      element("h3", { text: id ? label + " (" + id + ")" : connection.host, style: "margin:0;font-size:14px;font-weight:600;overflow-wrap:anywhere" }), list);
    return { node, file: row(list, "File read"), port: row(list, "Port forward") };
  };
  const refresh = () => {
    const current = view;
    const sections = new Map();
    for (const connection of environments()) {
      const key = connection.environment?.id ?? connection;
      sections.set(key, view.sections.get(key) ?? section(connection));
      const { file, port } = sections.get(key);
      const show = (cell, answer) => answer.catch(error => error?.message ?? String(error)).then(text => { if (view === current) cell.textContent = text; });
      show(file, readFiles(connection));
      const id = connection.environment?.id;
      show(port, id ? inTime(forwardPort(id)) : Promise.resolve("the server has not named its environment yet"));
    }
    view.sections = sections;
    view.body.replaceChildren(...sections.size ? [...sections.values()].map(({ node }) => node) : [element("p", { text: "The app is connected to no environment." })]);
  };
  const close = () => {
    if (!view) return;
    window.removeEventListener("keydown", view.onKey, true);
    window.clearInterval(view.timer);
    view.dialog.remove();
    view = undefined;
    for (const id of forwards) if (!starting.has(id)) stopForward(id);
  };
  const showAppVersion = async (cell, versions) => {
    const { currentVersion } = await window.desktopBridge.getUpdateState();
    cell.textContent = currentVersion ?? "unknown";
    if (currentVersion && currentVersion !== config.installedAppVersion) {
      versions.after(element("p", { text: "T3 Code was updated. Run the install command again.", style: "margin:0 0 12px;font-weight:600" }));
    }
  };
  const open = () => {
    if (view) return;
    const button = element("button", { type: "button", "aria-label": "Close", text: "✕", style: "border:0;background:none;color:inherit;font-size:16px;cursor:pointer;padding:4px 8px" });
    const versions = element("dl", { "data-widgets-versions": "", style: "display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:0 0 12px" });
    const appVersion = row(versions, "App version");
    row(versions, "Script version").textContent = config.scriptVersion;
    row(versions, "App version at install").textContent = config.installedAppVersion;
    const body = element("div");
    const dialog = element("div", {
      role: "dialog", "aria-label": "Widgets",
      style: "position:fixed;top:10vh;left:50%;transform:translateX(-50%);z-index:2147483000;box-sizing:border-box;width:min(640px,calc(100vw - 32px));max-height:80vh;overflow:auto;padding:16px 20px;border:1px solid var(--border,#8884);border-radius:12px;background:var(--popover,#fff);color:var(--popover-foreground,#111);box-shadow:0 16px 48px #0006;font-size:14px;line-height:1.5;-webkit-app-region:no-drag;user-select:text",
    }, element("header", { style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px" },
      element("h2", { text: "Widgets", style: "margin:0;font-size:16px;font-weight:600" }), button), versions, body);
    const onKey = quietly(event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    });
    view = { dialog, body, onKey, sections: new Map(), timer: window.setInterval(quietly(refresh), refreshEvery) };
    button.addEventListener("click", quietly(close));
    window.addEventListener("keydown", onKey, true);
    document.body.append(dialog);
    refresh();
    showAppVersion(appVersion, versions).catch(() => { appVersion.textContent = "unknown"; });
  };

  // --- The sidebar's item ---
  const findUsage = () => [...document.querySelectorAll('[data-sidebar="footer"] [data-sidebar="menu-item"]')]
    // The label is translated with the app's language, the icon is not.
    .find(entry => entry.querySelector('button[aria-label="Usage"], button svg.lucide-chart-no-axes-column'));
  const makeItem = usage => {
    const like = (model, name) => {
      const made = element(name);
      for (const key of ["class", "type", "data-sidebar", "data-slot", "data-size"]) if (model.hasAttribute(key)) made.setAttribute(key, model.getAttribute(key));
      return made;
    };
    const button = like(usage.querySelector("button"), "button");
    button.setAttribute("aria-label", "Widgets");
    button.setAttribute("title", "Widgets");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [key, value] of Object.entries({ width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "aria-hidden": true })) icon.setAttribute(key, value);
    for (const d of ["M4 4h7v16H4z", "M15 4h5v6h-5z", "M15 14h5v6h-5z"]) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      icon.append(path);
    }
    button.append(icon);
    button.addEventListener("click", quietly(open));
    const made = like(usage, "li");
    made.append(button);
    return made;
  };
  let item;
  const place = quietly(() => {
    const usage = findUsage();
    if (!usage) { item?.remove(); return; }
    item ??= makeItem(usage);
    if (usage.nextElementSibling !== item) usage.after(item);
  });
  quietly(() => new window.MutationObserver(place).observe(document, { childList: true, subtree: true }))();
  place();
}

const usage = `Usage: node t3-widgets.mjs install [--app <path>] [--out <folder>] [--probe-port <port>]

  --app         the installed T3 Code desktop app, when it is not at its default place
  --out         the folder to write, by default t3-widgets-frontend in your home folder
  --probe-port  the server port the "Port forward" row asks for, by default 3773`;

export function parseArguments([command, ...rest]) {
  const refuse = message => { throw new Error(message + "\n\n" + usage); };
  if (command !== "install") refuse(command === undefined ? "Name the command: install" : "Unknown command: " + command);
  const names = { "--app": "app", "--out": "out", "--probe-port": "probePort" };
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index], rest[index + 1]];
    if (!Object.hasOwn(names, option)) refuse("Unknown option: " + option);
    if (!value) refuse(option + " needs a value");
    options[names[option]] = value;
  }
  if (options.probePort !== undefined) {
    const port = /^\d{1,5}$/.test(options.probePort) ? Number(options.probePort) : 0;
    if (port < 1 || port > 65535) refuse("--probe-port must be a port number from 1 to 65535, not " + options.probePort);
    options.probePort = port;
  }
  return options;
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    const { folder, appVersion } = install(parseArguments(process.argv.slice(2)));
    console.log("Copied the interface of T3 Code " + appVersion + " with the Widgets script to\n\n    " + folder
      + "\n\nNext: in T3 Code choose View → Use Custom Frontend… and enter that folder. (On Windows press Alt to show the menu.)");
  } catch (error) {
    console.error("t3-widgets: " + error.message);
    process.exitCode = 1;
  }
}
