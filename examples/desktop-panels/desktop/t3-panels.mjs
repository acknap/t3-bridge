#!/usr/bin/env node
// Adds a "Panels" window to a copy of the T3 Code desktop app's own interface. Unofficial, not affiliated with T3 Code.
// One file without dependencies, for Node.js 20 or later:  node t3-panels.mjs install
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const scriptVersion = "0.1.0";
const clientFolder = "apps/server/dist/client/";
const scriptName = "t3-panels.js";
const recordName = ".t3-panels.json";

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
export function install({ app, out = join(homedir(), "t3-panels-frontend"), probePort = 3773 } = {}, {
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

/** The text of t3-panels.js: the function below, called in the page with what was known at install. */
export function browserScript({ probePort, appVersion }) {
  return "// Made by t3-panels.mjs; unofficial, not part of T3 Code.\n\"use strict\";\n(" + panels + ")(window, "
    + JSON.stringify({ probePort, installedAppVersion: appVersion, scriptVersion }) + ");\n";
}

/**
 * Runs in the app's page, as source text: it uses nothing from outside itself. Nothing it does may stop the app, so every
 * entry point (at load, from the observer, from an event or a timer) goes through `quietly`.
 */
function panels(window, config) {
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

  // --- The window ---
  let view;
  const close = () => {
    if (!view) return;
    window.removeEventListener("keydown", view.onKey, true);
    view.dialog.remove();
    view = undefined;
  };
  const open = () => {
    if (view) return;
    const button = element("button", { type: "button", "aria-label": "Close", text: "✕", style: "border:0;background:none;color:inherit;font-size:16px;cursor:pointer;padding:4px 8px" });
    const dialog = element("div", {
      role: "dialog", "aria-label": "Panels",
      style: "position:fixed;top:10vh;left:50%;transform:translateX(-50%);z-index:2147483000;box-sizing:border-box;width:min(640px,calc(100vw - 32px));max-height:80vh;overflow:auto;padding:16px 20px;border:1px solid var(--border,#8884);border-radius:12px;background:var(--popover,#fff);color:var(--popover-foreground,#111);box-shadow:0 16px 48px #0006;font-size:14px;line-height:1.5;-webkit-app-region:no-drag;user-select:text",
    }, element("header", { style: "display:flex;justify-content:space-between;align-items:center;margin-bottom:8px" },
      element("h2", { text: "Panels", style: "margin:0;font-size:16px;font-weight:600" }), button));
    const onKey = quietly(event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    });
    view = { dialog, onKey };
    button.addEventListener("click", quietly(close));
    window.addEventListener("keydown", onKey, true);
    document.body.append(dialog);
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
    button.setAttribute("aria-label", "Panels");
    button.setAttribute("title", "Panels");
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

const usage = `Usage: node t3-panels.mjs install [--app <path>] [--out <folder>] [--probe-port <port>]

  --app         the installed T3 Code desktop app, when it is not at its default place
  --out         the folder to write, by default t3-panels-frontend in your home folder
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
    console.log("Copied the interface of T3 Code " + appVersion + " with the Panels script to\n\n    " + folder
      + "\n\nNext: in T3 Code choose View → Use Custom Frontend… and enter that folder. (On Windows press Alt to show the menu.)");
  } catch (error) {
    console.error("t3-panels: " + error.message);
    process.exitCode = 1;
  }
}
