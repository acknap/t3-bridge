#!/usr/bin/env node
// Adds the pages of enabled bridge plugins to a copy of the T3 Code desktop app's own interface. Unofficial, not affiliated with T3 Code.
// One file without dependencies, for Node.js 20 or later:  node t3-widgets.mjs install
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

export const scriptVersion = "0.2.0";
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

/** The version of the app that an archive belongs to. */
const versionOf = archive => JSON.parse(openArchive(archive).read("package.json").toString("utf8")).version;

/** Copies the app's web client with the script added into the folder `out`; returns the app's version. */
export function build({ app, out }, { write = writeFileSync, remove = path => rmSync(path, { force: true }), ...system } = {}) {
  const folder = resolve(out);
  const archive = openArchive(findApp(app, system));
  const names = [...archive.files.keys()].filter(path => path.startsWith(clientFolder)).map(path => path.slice(clientFolder.length));
  if (!names.includes("index.html") || !archive.files.has("package.json")) throw new Error("The app's archive holds no web client at " + clientFolder);
  const { version: appVersion } = JSON.parse(archive.read("package.json").toString("utf8"));
  // latin1 keeps every byte of the page as it is.
  const index = Buffer.from(addScript(archive.read(clientFolder + "index.html").toString("latin1")), "latin1");

  const record = join(folder, recordName);
  let previous = [], previousVersion = null;
  if (existsSync(record)) {
    const { files, removed, appVersion } = JSON.parse(readFileSync(record, "utf8"));
    previous = [...files, ...removed];
    previousVersion = appVersion;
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
  // The record comes first, so that a run that stopped half-way can be repeated, and names the new version only when the
  // files are there, so that `refresh` does repeat it; index.html comes last, because the app reloads when it changes;
  // the files only the previous page needed go after that.
  const note = appVersion => put(recordName, JSON.stringify({ appVersion, scriptVersion, files, removed }, null, 2) + "\n");
  note(previousVersion);
  for (const name of names) if (name !== "index.html") put(name, archive.read(clientFolder + name));
  put(scriptName, browserScript({ appVersion }));
  note(appVersion);
  put("index.html", index);
  for (const name of removed) remove(join(folder, ...name.split("/")));
  return { appVersion };
}

/** The text of t3-widgets.js: the function below, called in the page with what was known at install. */
export function browserScript({ appVersion }) {
  return "// Made by t3-widgets.mjs; unofficial, not part of T3 Code.\n\"use strict\";\n(" + widgets + ")(window, "
    + JSON.stringify({ installedAppVersion: appVersion, scriptVersion }) + ");\n";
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

  // The script's own simple drawings, as SVG paths; "box" stands for every other name.
  const icons = {
    box: ["M4 8l8-4 8 4v8l-8 4-8-4z", "M4 8l8 4 8-4", "M12 12v8"],
    chart: ["M4 4v16h16", "M8 15l4-5 3 3 5-7"],
    clock: ["M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18", "M12 7v5l3 3"],
    list: ["M9 6h11", "M9 12h11", "M9 18h11", "M4 6h1", "M4 12h1", "M4 18h1"],
    server: ["M4 4h16v7H4z", "M4 13h16v7H4z", "M8 7.5h.01", "M8 16.5h.01"],
  };

  const limit = 8_000; // milliseconds for one answer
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
      sync();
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
      if (!connection.environment && (connection.environment = identify(text))) Promise.resolve().then(() => sync());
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

  // --- What is read on a server ---
  const ledgerPath = "~/.t3-bridge/ledger.json";
  const figures = "server.getHostResources";
  const failure = exit => {
    const [cause] = [exit.cause ?? []].flat();
    const error = cause?.error ?? cause?.defect;
    return error?.message ?? (typeof error === "string" ? error : "the server answered with an error");
  };
  const ask = async (connection, tag, payload) => {
    const exit = await request(connection, tag, payload);
    if (exit._tag !== "Success") throw new Error(failure(exit));
    return exit.value;
  };
  /** The text of a file, at most `most` bytes of it. An error marked `answered` is the file's own; another one says nothing about it. */
  const readText = async (connection, path, most, name) => {
    const answered = message => Object.assign(new Error(message), { answered: true });
    const reply = await ask(connection, "projects.readFile", { cwd: "~/.t3-bridge", relativePath: path, allowMissing: true });
    if (reply?.exists === false) throw answered("missing");
    if (typeof reply?.contents !== "string") throw answered("the server's reply has no text");
    if (reply.truncated || reply.byteLength > most) throw answered("longer than " + name);
    return reply.contents;
  };
  const parse = text => { try { return JSON.parse(text); } catch { throw new Error("not JSON"); } };
  const checkManifest = value => {
    if (value?.version !== 1) throw new Error("not used: version is not 1");
    const { label, icon, data } = value;
    if (typeof label !== "string" || label === "" || [...label].length > 24) throw new Error("not used: label is not a text of 1 to 24 characters");
    if (!Array.isArray(data) || data.length > 8) throw new Error("not used: data is not a list of at most 8 names");
    if (!data.every(name => typeof name === "string" && name !== "" && !name.includes("..") && !/^[/~]/.test(name))) {
      throw new Error("not used: a name in data is not a relative path without \"..\"");
    }
    return { label, icon: Object.hasOwn(icons, icon) ? icon : "box", names: data };
  };
  /**
   * Reads what one server has: the enabled plugins with a page and, when `full`, also each page's text and data and the
   * server's figures. What a request that got no answer would have told stays as it was; `reads` keeps every result.
   */
  const readServer = async (server, full) => {
    const { connection } = server;
    const reads = new Map();
    const note = (path, result) => reads.set(path, new Date().toLocaleTimeString("en-GB") + " " + result);
    const noted = async (path, work) => {
      try {
        const value = await work();
        note(path, "OK");
        return { value };
      } catch (error) {
        note(path, error?.message ?? String(error));
        return { answered: !!error?.answered };
      }
    };
    /** A file's checked content; for a file that breaks a rule nothing, for a request that failed `before`. */
    const content = async (path, most, name, check, before) => {
      const { value, answered } = await noted(path, async () => {
        const text = await readText(connection, path, most, name);
        try { return check(text); } catch (error) { throw Object.assign(error, { answered: true }); }
      });
      return value ?? (answered ? undefined : before);
    };
    const readPage = async ([id, { dir }]) => {
      const before = server.pages.get(id);
      const manifest = await content(dir + "/page/page.json", 2 ** 20, "1 MiB", text => checkManifest(parse(text)), before?.manifest);
      if (!manifest) return;
      const data = Object.create(null);
      const [html] = await Promise.all([
        full || before === undefined ? content(dir + "/page/page.html", 2 ** 18, "256 KiB", text => ({ text }), before?.html) : before.html,
        ...full ? manifest.names.map(async name => {
          const path = "~/.t3-bridge/data/" + id + "/page/" + name;
          data[name] = (await content(path, 2 ** 20, "1 MiB", text => ({ parsed: parse(text) })))?.parsed ?? null;
        }) : [],
      ]);
      if (html) return [id, { manifest, html, data: Object.fromEntries(manifest.names.map(name => [name, data[name] ?? null])) }];
    };
    const [enabled, host] = await Promise.all([
      content(ledgerPath, 2 ** 20, "1 MiB", text => Object.entries(parse(text)?.plugins ?? {})
        .filter(([id, entry]) => /^[a-z0-9][a-z0-9-]*$/.test(id) && entry?.status === "enabled" && /^\//.test(entry.dir)), "unknown"),
      full ? noted(figures, () => ask(connection, figures, {})) : {},
    ]);
    const pages = enabled === "unknown" ? [...server.pages] : (await Promise.all((enabled ?? []).map(readPage))).filter(Boolean);
    Object.assign(server, { pages: new Map(pages), reads, host: host.value ?? null, ready: server.ready || full });
  };

  // --- The servers ---
  const servers = new Map(); // by environment: its connection, its pages and what was read last
  const environments = () => {
    const open = [...connections].filter(({ socket }) => socket.readyState === 1);
    // After a reconnect the newest connection of an environment counts.
    return new Map(open.map(connection => [connection.environment?.id ?? connection, connection]));
  };
  const update = async (server, full, again) => {
    if (server.busy) { server.again ||= again && { full }; return; }
    server.busy = true;
    for (let next = { full }; next; next = server.again) {
      server.again = undefined;
      try { await readServer(server, next.full); } catch { /* what was read before stays */ }
      if (servers.get(server.key) !== server) return;
      quietly(render)(server);
    }
    server.busy = false;
  };
  /** Takes up new connections, forgets closed ones, and reads: every server when `all`, else only the new ones. */
  const sync = quietly(all => {
    const open = environments();
    for (const key of servers.keys()) if (!open.has(key)) servers.delete(key);
    for (const [key, connection] of open) {
      const known = servers.get(key);
      const server = known ?? { key, pages: new Map(), reads: new Map(), host: null, ready: false };
      const fresh = server.connection !== connection;
      server.connection = connection;
      server.label = connection.environment?.label ?? connection.host;
      servers.set(key, server);
      if (all || fresh) update(server, !!view, fresh);
    }
    render();
  });
  /** The pages of all servers by plugin id, in the order of the ids; the first server that has a page names its item. */
  const allPages = () => {
    const pages = new Map();
    for (const server of servers.values()) for (const [id, page] of server.pages) if (!pages.has(id)) pages.set(id, page);
    return new Map([...pages].sort(([one], [other]) => one < other ? -1 : 1));
  };
  let timer;
  const schedule = () => {
    window.clearInterval(timer);
    timer = window.setInterval(() => sync(true), view ? 10_000 : 60_000);
  };

  // --- The isolated page ---
  // Two nested frames, as T3 Code shows a pull request's page. The sandbox takes the app's origin from both. The outer
  // frame's policy, which the inner frame inherits, forbids requests and also decides where the inner frame may navigate.
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; worker-src 'none'; form-action 'none'; base-uri 'none'";
  const variables = ["background", "foreground", "card", "card-foreground", "popover", "popover-foreground", "primary", "primary-foreground", "secondary", "secondary-foreground", "muted", "muted-foreground",
    "accent", "accent-foreground", "border", "input", "ring", "destructive", "success", "warning", "info", "radius", "font-sans", "font-mono"].map(name => "--" + name);
  /** The app's colours and fonts as rules for a page. A frame is see-through only when its color-scheme is the app's. */
  const readTheme = () => {
    const style = window.getComputedStyle(document.documentElement);
    const rules = variables.map(name => [name, style.getPropertyValue(name).trim()]);
    if (/^[a-z][a-z ]*$/.test(style.colorScheme)) rules.push(["color-scheme", style.colorScheme]);
    // A "<" can stand only inside a text or an address there, where this escape means the same.
    return rules.filter(([, value]) => value).map(([name, value]) => name + ":" + value.replaceAll("<", "\\3c ") + ";").join("");
  };
  const frameDocument = (html, theme) => {
    const page = "<!doctype html><style>:root{" + theme + "}</style>" + html;
    const relay = 'addEventListener("message", event => { if (event.source === parent) document.querySelector("iframe").contentWindow.postMessage(event.data, "*"); });';
    return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">'
      + "<style>:root{" + theme + "}html,body{height:100%;margin:0;overflow:hidden;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style>"
      + '<body><iframe sandbox="allow-scripts" srcdoc="' + page.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;") + '"></iframe><script>' + relay + "</script>";
  };
  const makeFrame = (html, theme, title, height) => element("iframe", {
    sandbox: "allow-scripts", title, srcdoc: frameDocument(html, theme), style: "display:block;box-sizing:border-box;width:100%;border:0;background:transparent;" + height,
  });
  // The check of `Details`: a page like any other. An attempt to navigate the page itself would replace its four lines, so a
  // frame inside it tries: it stands under the same policy. Only a violation that the browser reports counts as blocked.
  const isolationCheck = `<style>body{margin:0;font:13px/1.6 var(--font-sans,sans-serif);color:var(--foreground)}p{margin:0}</style><body><script>
    const address = "https://example.invalid/";
    const lines = ["Reach the app's page", "Send a network request", "Navigate away", "Use storage"].map(name => {
      const line = document.body.appendChild(document.createElement("p"));
      line.textContent = name + ": …";
      return reachable => { line.textContent = name + ": " + (reachable ? "REACHABLE" : "blocked"); };
    });
    const succeeds = attempt => { try { attempt(); return true; } catch { return false; } };
    const allowed = directive => new Promise(resolve => {
      document.addEventListener("securitypolicyviolation", event => {
        if (event.effectiveDirective === directive && (event.blockedURI + "/").startsWith(address)) resolve(false);
      });
      setTimeout(resolve, 4000, true);
    });
    lines[0]([() => parent.document.title, () => top.document.title, () => top.desktopBridge].some(succeeds));
    allowed("connect-src").then(lines[1]);
    fetch(address, { mode: "no-cors" }).catch(() => {});
    allowed("frame-src").then(lines[2]);
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.srcdoc = "<script>location.href = '" + address + "'</" + "script>";
    document.body.append(frame);
    lines[3]([() => { localStorage.setItem("t3-widgets-check", "1"); localStorage.removeItem("t3-widgets-check"); }, () => sessionStorage.length, () => document.cookie].some(succeeds));
  </script>`;

  // --- The window ---
  let view;
  const row = (list, name, text) => {
    const value = element("dd", { text, style: "margin:0;overflow-wrap:anywhere" });
    list.append(element("dt", { text: name, style: "opacity:.7;overflow-wrap:anywhere" }), value);
    return value;
  };
  const rows = () => element("dl", { style: "display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:2px 12px;margin:0 0 12px" });
  const renderPart = (server, page, theme, wasRead) => {
    let part = view.parts.get(server.key);
    if (!part) {
      const heading = element("h3", { style: "flex:none;margin:0 0 6px;font-size:13px;font-weight:600;opacity:.7;overflow-wrap:anywhere" });
      const space = element("div", { text: "Loading…", style: "flex:1;min-height:0" });
      part = { heading, space, node: element("section", { "data-widgets-environment": "", style: "flex:1 0 320px;display:flex;flex-direction:column" }, heading, space) };
      view.parts.set(server.key, part);
      view.body.append(part.node);
    }
    part.heading.textContent = server.label;
    if (!server.ready) return;
    part.data = page.data;
    const send = () => part.frame.contentWindow.postMessage({ version: 1, now: Date.now(), environment: { label: server.label }, host: server.host, data: part.data }, "*");
    if (part.html === page.html.text && part.theme === theme) {
      if (part.loaded && wasRead) send();
      return;
    }
    const frame = makeFrame(page.html.text, theme, view.label, "height:100%");
    Object.assign(part, { html: page.html.text, theme, frame, loaded: false });
    frame.addEventListener("load", quietly(() => {
      if (part.frame !== frame) return;
      part.loaded = true;
      send();
    }));
    part.space.replaceChildren(frame);
  };
  const renderDetails = () => {
    if (!view.details.hasAttribute("open")) return;
    view.files.replaceChildren(...[...servers.values()].map(({ label, reads }) => {
      const list = rows();
      for (const [path, result] of reads) row(list, path, result);
      return element("div", {}, element("h4", { text: "Read on " + label, style: "margin:0 0 2px;font-size:13px;font-weight:600;overflow-wrap:anywhere" }), list);
    }));
  };
  /** Brings the window up to date; `read` is the server that has just been read, whose page gets the new data. */
  const renderWindow = read => {
    view.theme = readTheme();
    for (const server of servers.values()) {
      const page = server.pages.get(view.id);
      if (page) quietly(renderPart)(server, page, view.theme, server === read);
    }
    // The parts are never moved: a browser loads a frame anew when its place in the page changes.
    for (const [key, { node }] of view.parts) if (!servers.get(key)?.pages.has(view.id)) { node.remove(); view.parts.delete(key); }
    if (view.parts.size) view.empty.remove(); else view.body.append(view.empty);
    renderDetails();
  };
  const toggleDetails = () => {
    view.versions.replaceChildren();
    view.check.replaceChildren();
    if (!view.details.hasAttribute("open")) return;
    const list = rows(), { versions } = view;
    const appVersion = row(list, "App version", "…");
    row(list, "Script version", config.scriptVersion);
    row(list, "App version at install", config.installedAppVersion);
    versions.append(list);
    (async () => (await window.desktopBridge.getUpdateState()).currentVersion)().catch(() => undefined).then(quietly(version => {
      appVersion.textContent = typeof version === "string" ? version : "unknown";
      if (typeof version === "string" && version !== config.installedAppVersion) {
        list.after(element("p", { text: "T3 Code was updated. The background task will rebuild this folder.", style: "margin:0 0 12px;font-weight:600" }));
      }
    }));
    view.check.append(element("h4", { text: "Isolation check", style: "margin:0 0 2px;font-size:13px;font-weight:600" }), makeFrame(isolationCheck, readTheme(), "Isolation check", "height:88px"));
    renderDetails();
  };
  const close = () => {
    if (!view) return;
    window.removeEventListener("keydown", view.onKey, true);
    view.themes.disconnect();
    view.dialog.remove();
    view = undefined;
    schedule();
  };
  const open = id => {
    if (view?.id === id) return;
    close();
    const { label } = allPages().get(id).manifest;
    const button = element("button", { type: "button", "aria-label": "Close", text: "✕", style: "border:0;background:none;color:inherit;font-size:16px;cursor:pointer;padding:4px 8px" });
    const body = element("div", { style: "flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:12px" });
    const [versions, files, check] = [element("div"), element("div"), element("div")];
    const details = element("details", { style: "flex:none;max-height:50%;overflow:auto;margin-top:10px;font-size:13px" },
      element("summary", { text: "Details", style: "cursor:pointer;opacity:.7" }), element("div", { style: "padding-top:8px" }, versions, check, files));
    const dialog = element("div", {
      role: "dialog", "aria-label": label,
      style: "position:fixed;top:8vh;left:50%;transform:translateX(-50%);z-index:2147483000;box-sizing:border-box;display:flex;flex-direction:column;width:min(760px,calc(100vw - 32px));height:min(720px,84vh);padding:14px 20px;border:1px solid var(--border,#8884);border-radius:12px;background:var(--popover,#fff);color:var(--popover-foreground,#111);box-shadow:0 16px 48px #0006;font-size:14px;line-height:1.5;-webkit-app-region:no-drag;user-select:text",
    }, element("header", { style: "flex:none;display:flex;justify-content:space-between;align-items:center;margin-bottom:8px" },
      element("h2", { text: label, style: "margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere" }), button), body, details);
    const onKey = quietly(event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    });
    const themes = new window.MutationObserver(quietly(() => { if (view && readTheme() !== view.theme) renderWindow(); }));
    view = { id, label, dialog, body, details, versions, files, check, onKey, themes, parts: new Map(), empty: element("p", { text: "No connected server has this page.", style: "margin:0" }) };
    button.addEventListener("click", quietly(close));
    details.addEventListener("toggle", quietly(toggleDetails));
    window.addEventListener("keydown", onKey, true);
    document.body.append(dialog);
    themes.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    schedule();
    for (const server of servers.values()) {
      server.ready = false; // what was read for an earlier window is old: the page waits for this window's first read
      update(server, true, true);
    }
    renderWindow();
  };

  // --- The sidebar's items ---
  const findUsage = () => [...document.querySelectorAll('[data-sidebar="footer"] [data-sidebar="menu-item"]')]
    // The label is translated with the app's language, the icon is not.
    .find(entry => entry.querySelector('button[aria-label="Usage"], button svg.lucide-chart-no-axes-column'));
  const makeItem = (usage, id, { label, icon }) => {
    const like = (model, name) => {
      const made = element(name);
      for (const key of ["class", "type", "data-sidebar", "data-slot", "data-size"]) if (model.hasAttribute(key)) made.setAttribute(key, model.getAttribute(key));
      return made;
    };
    const button = like(usage.querySelector("button"), "button");
    button.setAttribute("aria-label", label);
    button.setAttribute("title", label);
    const drawing = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [key, value] of Object.entries({ width: 24, height: 24, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": true })) drawing.setAttribute(key, value);
    for (const d of icons[icon]) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      drawing.append(path);
    }
    button.append(drawing);
    button.addEventListener("click", quietly(() => open(id)));
    const made = like(usage, "li");
    made.append(button);
    return made;
  };
  const items = new Map();
  const place = quietly(() => {
    const usage = findUsage(), pages = allPages();
    for (const [id, { node, label, icon }] of items) {
      const manifest = pages.get(id)?.manifest;
      if (usage && manifest?.label === label && manifest.icon === icon) continue;
      node.remove();
      items.delete(id);
    }
    let last = usage;
    if (usage) for (const [id, { manifest }] of pages) {
      if (!items.has(id)) items.set(id, { node: makeItem(usage, id, manifest), label: manifest.label, icon: manifest.icon });
      const { node } = items.get(id);
      if (last.nextElementSibling !== node) last.after(node);
      last = node;
    }
  });
  const render = read => {
    place();
    if (view) quietly(renderWindow)(read);
  };
  quietly(() => new window.MutationObserver(place).observe(document, { childList: true, subtree: true }))();
  quietly(schedule)();
}

// --- The background task ---
// It runs `refresh` of the copy in ~/.t3-widgets when the user logs in and every 30 minutes.
const taskName = "T3 Widgets", agentName = "t3-widgets";

/** The places of the command's own files in a home folder. */
const places = home => {
  const own = join(home, ".t3-widgets");
  return {
    own, copy: join(own, "t3-widgets.mjs"), options: join(own, "options.json"), launcher: join(own, "run-hidden.js"), check: join(own, "check.json"),
    agent: join(home, "Library", "LaunchAgents", agentName + ".plist"),
  };
};
const escapeXml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
/** Text as Windows' own tools read it with every character: UTF-16 with its mark. */
const utf16 = text => Buffer.from("\ufeff" + text, "utf16le");

/** Starts a console program without a window, for Windows Script Host, whose own programs have none. */
const launcher = `// Made by t3-widgets.mjs. Starts a program without a window: run-hidden.js <program> <argument>...
var parts = [];
for (var i = 0; i < WScript.Arguments.length; i++) parts.push('"' + WScript.Arguments(i) + '"');
WScript.Quit(WScript.CreateObject("WScript.Shell").Run(parts.join(" "), 0, true));
`;
const windowsTask = (user, command) => `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Rebuilds the T3 Code frontend of t3-widgets after an update of the app. Remove it with: node t3-widgets.mjs uninstall</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>${escapeXml(user)}</UserId></LogonTrigger>
    <TimeTrigger><Enabled>true</Enabled><StartBoundary>2026-01-01T00:00:00</StartBoundary><Repetition><Interval>PT30M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><UserId>${escapeXml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author"><Exec><Command>wscript.exe</Command><Arguments>${escapeXml("//B //Nologo //E:JScript " + command.map(part => '"' + part + '"').join(" "))}</Arguments></Exec></Actions>
</Task>
`;
const launchAgent = command => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${agentName}</string>
  <key>ProgramArguments</key><array>${command.map(part => "<string>" + escapeXml(part) + "</string>").join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>1800</integer>
</dict>
</plist>
`;

/**
 * The operating system's scheduler: `set` makes the task or replaces it, `start` runs it once.
 * It is undefined where there is none. A failure is told by the exit status: the programs' texts are in the computer's language.
 */
function scheduler({ platform, home, env, uid, pause }) {
  const at = places(home);
  const call = (program, ...args) => {
    const { status, error, stdout, stderr } = spawnSync(program, args, { encoding: "utf8", env, windowsHide: true });
    if (error) throw new Error(program + " could not be started (" + error.message + ")");
    if (status !== 0) throw new Error(((stderr || stdout).trim() || "it gave no reason").replace(/\s+/g, " ") + " (" + program + " " + args[0] + ", status " + status + ")");
    return stdout;
  };
  const succeeds = (...values) => { try { call(...values); return true; } catch { return false; } };
  const command = [process.execPath, at.copy, "refresh"];
  if (platform === "win32") {
    // Windows lets a user without administrator rights set a task at login only when the trigger names that user. whoami
    // prints in the console's code page, so for a name with other letters the SID stands in.
    const currentUser = () => {
      const [, name, sid] = /^"([^"]*)","(S-[\d-]+)"/.exec(call("whoami", "/user", "/fo", "csv", "/nh")) ?? [];
      if (!sid) throw new Error("whoami did not name the current user");
      return /^[\x20-\x7e]+$/.test(name) ? name : sid;
    };
    const exists = () => succeeds("schtasks", "/Query", "/TN", taskName);
    return {
      async set() {
        const file = join(at.own, "task.xml");
        writeFileSync(at.launcher, utf16(launcher));
        writeFileSync(file, utf16(windowsTask(currentUser(), [at.launcher, ...command])));
        try { call("schtasks", "/Create", "/F", "/TN", taskName, "/XML", file); } finally { rmSync(file, { force: true }); }
      },
      start: () => call("schtasks", "/Run", "/TN", taskName),
      exists,
      remove: () => { if (exists()) call("schtasks", "/Delete", "/TN", taskName, "/F"); },
    };
  }
  if (platform === "darwin") {
    const domain = "gui/" + uid, service = domain + "/" + agentName;
    return {
      async set() {
        mkdirSync(dirname(at.agent), { recursive: true });
        writeFileSync(at.agent, launchAgent(command));
        succeeds("launchctl", "enable", service); // it may have been switched off, and launchctl then refuses it
        succeeds("launchctl", "bootout", service); // fails when none is loaded
        // The former agent can still be on its way out, and launchctl then refuses the new one.
        for (let tries = 1; ; tries++) {
          try { return call("launchctl", "bootstrap", domain, at.agent); }
          catch (error) { if (tries === 5) throw error; }
          await sleep(pause);
        }
      },
      start: () => call("launchctl", "kickstart", service),
      notice: "macOS shows a notice that a background item was added. It lists the item in System Settings as \"" + basename(process.execPath) + "\" or under the name of whoever signed that program.",
      exists: () => existsSync(at.agent) && succeeds("launchctl", "print", service),
      remove: () => { succeeds("launchctl", "bootout", service); rmSync(at.agent, { force: true }); },
    };
  }
}

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };

/** Sets the task up and lets the scheduler run it once; returns why it did not work, or undefined. */
async function proveTask(tasks, { home, limit }) {
  const { check } = places(home);
  // `refresh` answers in this file when it finds it. This process never answers itself, so an answer is the scheduler's run.
  writeFileSync(check, "{}");
  try {
    await tasks.set();
    let refused;
    try { tasks.start(); } catch (error) { refused = error.message; } // the task may be running already, so wait all the same
    for (const end = Date.now() + limit; Date.now() < end; await sleep(100)) {
      const { result } = readJson(check) ?? {};
      if (result) return result === "OK" ? undefined : result;
    }
    return refused ?? "the scheduler did not run the task within " + Math.round(limit / 1000) + " seconds";
  } catch (error) {
    return error.message;
  } finally {
    rmSync(check, { force: true });
  }
}

/** Rebuilds the folder when the installed app is another version than the folder's, or the folder has no index.html. */
function refresh({ home, platform, env }) {
  const { options, own } = places(home);
  const kept = readJson(options);
  if (!kept?.out) throw new Error("Nothing is installed (" + own + " holds no options). Run the install command first.");
  const found = versionOf(findApp(kept.app, { platform, env, home }));
  if (found === readJson(join(kept.out, recordName))?.appVersion && existsSync(join(kept.out, "index.html"))) return "Nothing to do: " + kept.out + " was made from the installed T3 Code " + found + ".";
  build(kept, { platform, env, home });
  return "Rebuilt " + kept.out + " from T3 Code " + found + ".";
}

const usage = `Usage: node t3-widgets.mjs <command>

  install [--app <path>] [--out <folder>]
             make the frontend folder and set up the background task that keeps it up to date
               --app  the installed T3 Code desktop app, when it is not at its default place
               --out  the folder to write, by default t3-widgets-frontend in your home folder
  refresh    rebuild the folder if T3 Code was updated since; the background task runs this
  status     show the folder, the versions and whether the background task exists
  uninstall  remove the background task and ~/.t3-widgets`;

export function parseArguments([command, ...rest]) {
  const refuse = message => { throw new Error(message + "\n\n" + usage); };
  if (!["install", "refresh", "status", "uninstall"].includes(command)) refuse(command === undefined ? "Name a command: install, refresh, status or uninstall" : "Unknown command: " + command);
  const names = command === "install" ? { "--app": "app", "--out": "out" } : {};
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const [option, value] = [rest[index], rest[index + 1]];
    if (!Object.hasOwn(names, option)) refuse("Unknown option: " + option);
    if (!value) refuse(option + " needs a value");
    options[names[option]] = value;
  }
  return { command, options };
}

const commands = {
  async install(system, { app, out }) {
    const { home, say } = system, at = places(home);
    // Full paths, because the background task runs in another folder.
    const options = { ...app !== undefined && { app: resolve(app) }, out: resolve(out ?? join(home, "t3-widgets-frontend")) };
    const { appVersion } = build(options, system);
    const self = readFileSync(fileURLToPath(import.meta.url));
    mkdirSync(at.own, { recursive: true });
    writeFileSync(at.copy, self);
    writeFileSync(at.options, JSON.stringify(options, null, 2) + "\n");
    say("Copied the interface of T3 Code " + appVersion + " with the added script to\n\n    " + options.out + "\n");
    const tasks = scheduler(system);
    if (tasks) {
      say("A background task checks at every login and every 30 minutes whether T3 Code was updated, and then rebuilds that folder.\nTrying it now, which takes up to a minute.");
      if (tasks.notice) say(tasks.notice);
      const failure = await proveTask(tasks, system);
      say("Background refresh: " + (failure === undefined ? "works" : "failed: " + failure));
    } else {
      say("No background task is set up on " + (system.platform === "linux" ? "Linux" : system.platform) + ": run `node " + at.copy + " refresh` after each update of T3 Code.");
    }
    say("\nNext: in T3 Code choose View → Use Custom Frontend… and enter that folder. (On Windows press Alt to show the menu.)");
  },
  refresh(system) {
    const { check } = places(system.home);
    const answer = result => { if (existsSync(check)) writeFileSync(check, JSON.stringify({ result })); };
    try {
      system.say(refresh(system));
      answer("OK");
    } catch (error) {
      answer(error.message);
      throw error;
    }
  },
  status(system) {
    const { home, say } = system, kept = readJson(places(home).options);
    let installed;
    try { installed = versionOf(findApp(kept?.app, system)); } catch (error) { installed = "unknown. " + error.message; }
    say("Output folder: " + (kept?.out ?? "none, nothing is installed"));
    say("App version at install: " + ((kept && readJson(join(kept.out, recordName))?.appVersion) ?? "none"));
    say("Installed app version: " + installed);
    say("Background task: " + (scheduler(system)?.exists() ? "exists" : "none"));
  },
  uninstall(system) {
    const { home, say } = system, { own, options } = places(home);
    const out = readJson(options)?.out;
    scheduler(system)?.remove();
    rmSync(own, { recursive: true, force: true });
    say("Removed the background task and " + own + ". Two steps are left to you:\n");
    say("  1. In T3 Code choose View → Restore Bundled Frontend.");
    say("  2. Then delete the folder " + (out ?? "that install printed") + ".");
  },
};

/** Runs the command line; returns the exit status. */
export async function main(args, system = {}) {
  const complete = { platform: process.platform, env: process.env, home: homedir(), uid: process.getuid?.(), limit: 60_000, pause: 1_000, say: console.log, warn: console.error, ...system };
  try {
    const { command, options } = parseArguments(args);
    await commands[command](complete, options);
    return 0;
  } catch (error) {
    complete.warn("t3-widgets: " + error.message);
    return 1;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) process.exitCode = await main(process.argv.slice(2));
